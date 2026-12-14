/**
 * paper-go userscript entry point.
 *
 * Flow (browser tab, no Zotero):
 *
 *   PDF URL ──► MinerU (GM_xmlhttpRequest, token auth)
 *                 POST /extract/task  (url mode)   or
 *                 POST /file-urls/batch + PUT (file mode, for bytes we hold)
 *              ──► poll → full_zip_url ──► download ZIP
 *              ──► unzip (DecompressionStream) → content_list + layout
 *              ──► build-data.ts (unchanged from the plugin) → PAPER_DATA
 *              ──► full-page overlay: pdf.js on the left, blocks on the right,
 *                  bbox overlay + merge-partner highlight, KaTeX, AI translate
 */

import { Viewer } from "./viewer";
import { assemblePaper, type PaperData } from "./paper-data";
import {
  downloadZip,
  pollBatchTask,
  pollUrlTask,
  submitFileTask,
  submitUrlTask,
} from "./mineru";
import {
  getSettings,
  loadTranslationCache,
  saveSettings,
  saveTranslationCache,
} from "./settings";
import {
  buildPrompts,
  contentHashOf,
  extractTranslatableBlocks,
  filterEmptyBlocks,
  hashString,
  mergeTranslation,
  type TranslatableBlock,
  type TranslatedBlock,
} from "./translate";
import { translateStreaming } from "./translate-gm";
import { menuCommand, storeGet, storeSet } from "./env";
import { STYLES } from "./styles";

const PDF_CDN =
  "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js";
const WORKER_CDN =
  "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";

/* ---------------- shared state ---------------- */

interface Session {
  root: HTMLElement;
  viewer: Viewer;
  data: PaperData;
  paperId: string;
  translated: TranslatedBlock[] | null;
  showTranslation: boolean;
  pdfBytes: ArrayBuffer | null;
}

let session: Session | null = null;

/* ---------------- bootstrap ---------------- */

/**
 * True when this document *is* a PDF.
 *
 * Important browser constraint: Chrome and Firefox render PDFs in an internal
 * viewer page (`chrome-extension://…`, `resource://pdf.js/…`), and content
 * scripts — userscripts included — are not injected there. So on stock browsers
 * this path rarely fires; the reliable entry point is the landing page. It is
 * kept for managers/browsers that do inject (PDF.js web viewers, embedded
 * same-origin PDF pages) and for the local demo harness.
 */
function isPdfDocument(): boolean {
  if (document.contentType === "application/pdf") return true;
  return /\.pdf($|[?#])/i.test(location.pathname + location.search);
}

async function boot() {
  installStyles();
  // A PDF opened directly is the one case where the reader can start on its own.
  // Everything else waits for an explicit click, so browsing arxiv never fires a
  // paid MinerU job by accident.
  if (isPdfDocument() && getSettings().autoOpen) {
    void startFromCurrentDocument();
    return;
  }
  addPageButton();
  menuCommand("PaperGo: 打开设置", () => openSettings());
  menuCommand("PaperGo: 输入 PDF 链接阅读", () => promptUrl());
}

/** KaTeX stylesheet URL — its fonts resolve relative to this file. */
const KATEX_CSS =
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/katex.min.css";

let stylesInstalled = false;

/**
 * Inject the shell CSS.
 *
 * Publisher pages (IEEE, Elsevier, Springer) send a strict `style-src 'self'`
 * CSP, which blocks a plain <style> element — the page then renders unstyled
 * because the CSP only exempts extensions' *own* documents, not injected nodes.
 * A constructed stylesheet (`adoptedStyleSheets`) is not subject to style-src,
 * so it is tried first and the <style> element is the fallback for older engines.
 */
function installStyles() {
  if (stylesInstalled) return;
  stylesInstalled = true;
  let adopted: boolean;
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(STYLES);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    adopted = true;
  } catch {
    adopted = false;
  }
  if (!adopted) {
    const style = document.createElement("style");
    style.id = "papergo-styles";
    style.textContent = STYLES;
    (document.head || document.documentElement).append(style);
  }
  katexStylesheet();
}

/**
 * KaTeX ships ~60 font files and its CSS carries the font-face rules; a
 * userscript cannot bundle them into one file sanely, so the stylesheet is
 * linked from the CDN once per page load.
 */
function katexStylesheet() {
  if (document.getElementById("papergo-katex-css")) return;
  const link = document.createElement("link");
  link.id = "papergo-katex-css";
  link.rel = "stylesheet";
  link.href = KATEX_CSS;
  link.crossOrigin = "anonymous";
  (document.head || document.documentElement).append(link);
}

/** Inject a small floating action button on any page that links to a PDF. */
function addPageButton() {
  if (document.getElementById("papergo-fab")) return;
  const pdfLink = findPdfLink();
  if (!pdfLink) return;
  const btn = document.createElement("button");
  btn.id = "papergo-fab";
  btn.type = "button";
  btn.title = "用 PaperGo 阅读（MinerU 结构化 + AI 翻译）";
  btn.innerHTML = `<span>P</span> PaperGo 阅读`;
  btn.addEventListener("click", () => {
    void runPipeline({ pdfUrl: new URL(pdfLink, location.href).toString() });
  });
  document.documentElement.append(btn);
}

function findPdfLink(): string | null {
  // Highwire meta tags are the most reliable signal on publisher pages.
  const meta = document.querySelector(
    'meta[name="citation_pdf_url"], link[type="application/pdf"]',
  );
  const metaUrl = meta?.getAttribute("content") || meta?.getAttribute("href");
  if (metaUrl) return metaUrl;

  const anchors = [...document.querySelectorAll<HTMLAnchorElement>("a[href]")];
  // arXiv/IEEE style: the PDF lives at /pdf/<id> with no .pdf suffix.
  const preferred = anchors.find((a) => /\/pdf\/[^/?#]+/i.test(a.pathname));
  if (preferred) return preferred.href;
  const suffixed = anchors.find((a) => /\.pdf($|[?#])/i.test(a.href));
  return suffixed ? suffixed.href : null;
}

/**
 * A userscript does not get injected into Chrome's built-in PDF viewer, but it
 * does run on Firefox's pdf.js-based viewer page and on same-origin PDFs served
 * inline. In every case the document itself is the PDF, so fetch the bytes and
 * replace the viewport with the PaperGo shell.
 */
/**
 * Parse the PDF this tab shows. Only reachable when the script was actually
 * injected into a PDF document (see isPdfDocument).
 */
async function startFromCurrentDocument() {
  const settings = getSettings();
  if (!settings.mineruToken) {
    // Nothing can be parsed without a token; land the user on the settings card
    // instead of silently doing nothing.
    notify("首次使用请先填写 MinerU API Token", "info");
    openSettings();
    return;
  }
  try {
    // Same-origin PDFs (local files, inline responses) can be read as bytes and
    // uploaded; cross-origin hosts usually block fetch, so fall back to the URL
    // task and let MinerU download it server-side.
    const bytes = await fetch(location.href).then((r) => r.arrayBuffer());
    await runPipeline({ pdfBytes: bytes, pdfUrl: location.href });
  } catch {
    await runPipeline({ pdfUrl: location.href });
  }
}

/* ---------------- pipeline ---------------- */

async function runPipeline(input: { pdfUrl?: string; pdfBytes?: ArrayBuffer }) {
  const settings = getSettings();
  if (!settings.mineruToken) {
    notify("请先在设置里填写 MinerU API Token", "error");
    openSettings();
    return;
  }
  const pdfUrl = input.pdfUrl || location.href;
  const paperId = hashString(pdfUrl);
  const progress = showProgress("准备解析");

  try {
    // Reuse a previously downloaded result for this exact URL (MinerU free tier
    // is page-metered; re-opening the same paper must not cost anything).
    let zipBytes = await cachedZip(paperId);
    if (!zipBytes) {
      const opts = {
        token: settings.mineruToken,
        modelVersion: settings.modelVersion,
        language: settings.language,
        isOcr: settings.isOcr,
        enableTable: settings.enableTable,
        enableFormula: settings.enableFormula,
        pageRanges: settings.pageRanges || undefined,
      };
      progress.set("提交 MinerU 任务", 8);
      let zipUrl: string;
      if (input.pdfBytes) {
        const blob = new Blob([input.pdfBytes], { type: "application/pdf" });
        const name = guessFileName(pdfUrl);
        const batchId = await submitFileTask(blob, name, opts, (phase, d) =>
          progress.set(phase, d?.pct),
        );
        zipUrl = await pollBatchTask(batchId, opts, (phase, d) =>
          progress.set(phase, d?.pct),
        );
      } else {
        const taskId = await submitUrlTask(pdfUrl, opts);
        zipUrl = await pollUrlTask(taskId, opts, (phase, d) =>
          progress.set(phase, d?.pct),
        );
      }
      progress.set("下载结果", 85);
      zipBytes = await downloadZip(zipUrl, (phase, d) =>
        progress.set(phase, d?.pct),
      );
      await cacheZip(paperId, zipBytes);
    }

    progress.set("构建阅读视图", 92);
    const { data, pdfBytes } = await assemblePaper(zipBytes, {
      pdfWorkerUrl: await workerUrl(),
    });

    progress.close();
    await mount(data, { pdfBytes, pdfUrl, paperId });
  } catch (e) {
    progress.close();
    notify(`解析失败：${(e as Error).message}`, "error");
    console.error("[PaperGo]", e);
  }
}

function guessFileName(url: string): string {
  try {
    const base = new URL(url, location.href).pathname
      .split("/")
      .filter(Boolean)
      .pop();
    if (base && /\.pdf$/i.test(base)) return base;
  } catch {
    /* fall through */
  }
  return "paper.pdf";
}

/**
 * pdf.js worker URL.
 *
 * Order matters: a Tampermonkey @resource blob URL avoids re-downloading and is
 * pinned to the version the script was built against. If the page CSP forbids
 * blob: workers, pdf.js falls back to its fake worker on its own; the CDN URL is
 * the last resort for managers that do not expose @resource.
 */
async function workerUrl(): Promise<string | undefined> {
  try {
    if (typeof GM_getResourceURL === "function") {
      const url = GM_getResourceURL("pdfWorker");
      if (url) return url;
    }
  } catch {
    /* not available in this manager */
  }
  return WORKER_CDN;
}

/* ---------------- cached results ---------------- */

const CACHE_PREFIX = "paper:";
const CACHE_MAX = 12;

async function cacheZip(paperId: string, bytes: ArrayBuffer): Promise<void> {
  // GM storage is string/object based; keep small results only and evict oldest.
  if (bytes.byteLength > 6 * 1024 * 1024) return;
  try {
    await storeSet(`${CACHE_PREFIX}${paperId}`, {
      ts: Date.now(),
      b64: arrayBufferToBase64(bytes),
    });
    pruneCache();
  } catch {
    /* storage full — caching is best effort */
  }
}

async function cachedZip(paperId: string): Promise<ArrayBuffer | null> {
  try {
    const hit = await storeGet<any>(`${CACHE_PREFIX}${paperId}`, null);
    if (!hit?.b64) return null;
    return base64ToArrayBuffer(hit.b64);
  } catch {
    return null;
  }
}

function pruneCache() {
  try {
    if (typeof GM_listValues !== "function") return;
    const keys = (GM_listValues() as string[]).filter((k) =>
      k.startsWith(CACHE_PREFIX),
    );
    if (keys.length <= CACHE_MAX) return;
    const entries = keys
      .map((k) => ({ k, ts: Number(GM_getValue(k)?.ts || 0) }))
      .sort((a, b) => a.ts - b.ts);
    for (const e of entries.slice(0, entries.length - CACHE_MAX))
      GM_deleteValue(e.k);
  } catch {
    /* optional */
  }
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/* ---------------- mount ---------------- */

export async function mount(
  data: PaperData,
  opts: {
    pdfBytes?: ArrayBuffer | null;
    pdfUrl?: string;
    paperId?: string;
  } = {},
) {
  await ensurePdfJs();
  document.getElementById("papergo-root")?.remove();

  const root = document.createElement("div");
  root.id = "papergo-root";
  document.documentElement.append(root);

  const viewer = new Viewer(root, data);
  session = {
    root,
    viewer,
    data,
    paperId: opts.paperId || hashString(opts.pdfUrl || data.title || "paper"),
    translated: null,
    showTranslation: false,
    pdfBytes: opts.pdfBytes || null,
  };

  wireToolbar(root);

  const src =
    opts.pdfBytes && opts.pdfBytes.byteLength > 0
      ? opts.pdfBytes
      : opts.pdfUrl || data.pdfPath;
  try {
    await viewer.loadPdf(src);
  } catch (e) {
    notify(`PDF 加载失败：${(e as Error).message}`, "error");
    console.error("[PaperGo] pdf.js", e);
  }
  // A manuscript fetched directly shows its own page; hide it behind our shell.
  document.documentElement.classList.add("papergo-active");

  loadCachedTranslation();
  return session;
}

async function ensurePdfJs(): Promise<void> {
  if ((window as any).pdfjsLib) return;
  await new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = PDF_CDN;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("pdf.js 加载失败"));
    document.head.append(s);
  });
  const lib = (window as any).pdfjsLib;
  if (lib && !lib.GlobalWorkerOptions.workerSrc) {
    lib.GlobalWorkerOptions.workerSrc = (await workerUrl()) || WORKER_CDN;
  }
}

function wireToolbar(root: HTMLElement) {
  (root.querySelector("#pgTranslate") as HTMLElement | null)?.addEventListener(
    "click",
    () => {
      void handleTranslate();
    },
  );
  (root.querySelector("#pgSettings") as HTMLElement | null)?.addEventListener(
    "click",
    () => openSettings(),
  );
}

/* ---------------- translation ---------------- */

function cachedTranslationKey(): string | null {
  if (!session) return null;
  const s = getSettings();
  const blocks = filterEmptyBlocks(
    extractTranslatableBlocks(session.data.blocks),
  );
  // `t2` retires caches written before blocks were committed only once closed.
  return `t2:${session.paperId}:${hashString(blocks.map((b) => b.content).join(""))}:${s.aiModelId}:${hashString(s.aiTranslationPrompt || "")}`;
}

function loadCachedTranslation() {
  const key = cachedTranslationKey();
  if (!key) return;
  const cached = loadTranslationCache(key);
  if (!cached?.blocks?.length) return;
  session!.translated = cached.blocks;
  notify(
    `已找到本地译文（${cached.modelId || "unknown"}），点「文」切换原文/译文`,
    "info",
  );
}

async function handleTranslate() {
  if (!session) return;
  const settings = getSettings();
  if (!settings.aiApiKey) {
    notify("请先在设置里填写 AI API Key", "error");
    openSettings();
    return;
  }
  // Toggle between original and translation when a translation already exists.
  if (session.translated?.length) {
    session.showTranslation = !session.showTranslation;
    applyTranslationView();
    notify(session.showTranslation ? "已切换到译文" : "已切换到原文", "info");
    return;
  }

  const all = extractTranslatableBlocks(session.data.blocks);
  const blocks = filterEmptyBlocks(all);
  if (!blocks.length) {
    notify("没有可翻译的块", "info");
    return;
  }
  const progress = showProgress(`翻译 0/${blocks.length}`);
  const { system, user } = buildPrompts(blocks, session.data, settings);

  try {
    const map = await translateStreaming({
      settings,
      system,
      user,
      totalBlocks: blocks.length,
      onBlock: (id, text) => {
        const block = blocks.find((b) => b.id === id);
        if (block) applyOneBlock(block, text);
        progress.set(
          `翻译 ${map2size(id, blocks)}/${blocks.length}`,
          undefined,
          true,
        );
      },
    });
    const translated: TranslatedBlock[] = blocks.map((b) => {
      const text = (map.get(b.id) || "").trim();
      return {
        blockId: b.id,
        originalId: b.originalId,
        type: b.type,
        paperType: b.paperType,
        translatedText: b.skipTranslation ? "" : text,
        skipTranslation: !!b.skipTranslation,
        hasTranslation: !!b.skipTranslation || (!!text && text !== b.content),
      };
    });
    session.translated = translated;
    session.showTranslation = true;
    const key = cachedTranslationKey();
    if (key) {
      saveTranslationCache(key, {
        modelId: settings.aiModelId,
        promptHash: hashString(settings.aiTranslationPrompt || ""),
        contentHash: contentHashOf(blocks),
        timestamp: Date.now(),
        blocks: translated,
      });
    }
    progress.close();
    notify("翻译完成", "success");
  } catch (e) {
    progress.close();
    notify(`翻译失败：${(e as Error).message}`, "error");
  }
}

function map2size(id: number, blocks: TranslatableBlock[]): number {
  const idx = blocks.findIndex((b) => b.id === id);
  return idx < 0 ? 0 : idx + 1;
}

/** Keep the original block structure (headings, figures, lists) and swap text. */
function applyOneBlock(block: TranslatableBlock, text: string) {
  if (!session) return;
  const original = session.viewer.getBlockHtml(block.originalId);
  session.viewer.replaceBlockHtml(
    block.originalId,
    mergeTranslation(original, block, text),
  );
}

function applyTranslationView() {
  if (!session) return;
  const map = new Map((session.translated || []).map((t) => [t.originalId, t]));
  for (const b of session.data.blocks) {
    const t = map.get(b.id);
    if (!t || t.skipTranslation || !t.hasTranslation) {
      session.viewer.replaceBlockHtml(b.id, b.html);
      continue;
    }
    session.viewer.replaceBlockHtml(
      b.id,
      mergeTranslation(
        b.html,
        { type: b.type as any, paperType: b.type } as any,
        t.translatedText,
      ),
    );
  }
}

/* ---------------- UI chrome ---------------- */

function showProgress(label: string) {
  const el = document.createElement("div");
  el.id = "papergo-progress";
  el.innerHTML = `
    <div class="pg-progress-card">
      <div class="pg-progress-title">PaperGo</div>
      <div class="pg-progress-text"></div>
      <div class="pg-progress-track"><div class="pg-progress-fill"></div></div>
    </div>`;
  document.documentElement.append(el);
  const text = el.querySelector(".pg-progress-text") as HTMLElement;
  const fill = el.querySelector(".pg-progress-fill") as HTMLElement;
  let stopped = false;
  const set = (msg: string, pct?: number, quiet = false) => {
    if (stopped) return;
    if (!quiet) text.textContent = msg;
    if (typeof pct === "number" && Number.isFinite(pct)) {
      fill.style.width = `${Math.max(4, Math.min(100, pct))}%`;
    }
  };
  set(label, 4);
  return {
    set,
    close: () => {
      stopped = true;
      el.remove();
    },
  };
}

function notify(message: string, type: "info" | "error" | "success") {
  document.querySelector(".papergo-toast")?.remove();
  const el = document.createElement("div");
  el.className = `papergo-toast papergo-toast-${type}`;
  el.textContent = message;
  document.documentElement.append(el);
  setTimeout(() => el.remove(), 4200);
}

/* ---------------- settings ---------------- */

function openSettings() {
  document.getElementById("papergo-settings")?.remove();
  const s = getSettings();
  const wrap = document.createElement("div");
  wrap.id = "papergo-settings";
  wrap.innerHTML = `
    <div class="pg-settings-card">
      <h3>PaperGo 设置</h3>
      <label>MinerU API Token<input name="mineruToken" type="password" /></label>
      <label>模型版本
        <select name="modelVersion">
          <option value="vlm">vlm（推荐）</option>
          <option value="pipeline">pipeline</option>
        </select>
      </label>
      <div class="pg-row">
        <label class="pg-check"><input name="isOcr" type="checkbox" /> OCR</label>
        <label class="pg-check"><input name="enableTable" type="checkbox" /> 表格</label>
        <label class="pg-check"><input name="enableFormula" type="checkbox" /> 公式</label>
      </div>
      <label>页码范围（可空，如 1-10）<input name="pageRanges" type="text" /></label>
      <hr />
      <label>AI Base URL<input name="aiBaseUrl" type="text" /></label>
      <label>AI API Key<input name="aiApiKey" type="password" /></label>
      <label>AI Model<input name="aiModelId" type="text" /></label>
      <label>Max Output Tokens<input name="aiMaxTokens" type="number" /></label>
      <label>翻译要求<textarea name="aiTranslationPrompt" rows="5"></textarea></label>
      <div class="pg-settings-actions">
        <button class="pg-btn" data-act="cancel">取消</button>
        <button class="pg-btn pg-primary" data-act="save">保存</button>
      </div>
    </div>`;
  document.documentElement.append(wrap);

  const get = <T extends HTMLElement>(name: string) =>
    wrap.querySelector(`[name="${name}"]`) as unknown as T;
  get<HTMLInputElement>("mineruToken").value = s.mineruToken;
  get<HTMLSelectElement>("modelVersion").value = s.modelVersion;
  get<HTMLInputElement>("isOcr").checked = s.isOcr;
  get<HTMLInputElement>("enableTable").checked = s.enableTable;
  get<HTMLInputElement>("enableFormula").checked = s.enableFormula;
  get<HTMLInputElement>("pageRanges").value = s.pageRanges;
  get<HTMLInputElement>("aiBaseUrl").value = s.aiBaseUrl;
  get<HTMLInputElement>("aiApiKey").value = s.aiApiKey;
  get<HTMLInputElement>("aiModelId").value = s.aiModelId;
  get<HTMLInputElement>("aiMaxTokens").value = String(s.aiMaxTokens);
  get<HTMLTextAreaElement>("aiTranslationPrompt").value = s.aiTranslationPrompt;

  wrap
    .querySelector('[data-act="cancel"]')
    ?.addEventListener("click", () => wrap.remove());
  wrap.querySelector('[data-act="save"]')?.addEventListener("click", () => {
    saveSettings({
      mineruToken: get<HTMLInputElement>("mineruToken").value.trim(),
      modelVersion: get<HTMLSelectElement>("modelVersion").value as
        "vlm" | "pipeline",
      isOcr: get<HTMLInputElement>("isOcr").checked,
      enableTable: get<HTMLInputElement>("enableTable").checked,
      enableFormula: get<HTMLInputElement>("enableFormula").checked,
      pageRanges: get<HTMLInputElement>("pageRanges").value.trim(),
      aiBaseUrl: get<HTMLInputElement>("aiBaseUrl").value.trim(),
      aiApiKey: get<HTMLInputElement>("aiApiKey").value.trim(),
      aiModelId: get<HTMLInputElement>("aiModelId").value.trim(),
      aiMaxTokens: Number(get<HTMLInputElement>("aiMaxTokens").value) || 16384,
      aiTranslationPrompt: get<HTMLTextAreaElement>("aiTranslationPrompt")
        .value,
    });
    wrap.remove();
    notify("设置已保存", "success");
  });
}

function promptUrl() {
  const url = window.prompt("PDF 链接", findPdfLink() || "");
  if (url) void runPipeline({ pdfUrl: url });
}

/* ---------------- test/demo surface ----------------
 * Exposed so the local demo harness (and future automation) can mount the
 * viewer with a pre-parsed result without burning MinerU quota.
 */
(window as any).__PAPERGO__ = {
  mount,
  assemblePaper,
  installStyles,
  mergeTranslation,
  handleTranslate,
  get session() {
    return session;
  },
};

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => void boot());
} else {
  void boot();
}
