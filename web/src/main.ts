/**
 * PaperGo Web — app entry.
 *
 * Two hash routes:
 *   #/              home: upload a PDF, watch jobs, browse the paper library
 *   #/read/<id>     reader: download the MinerU archive, assemble it, and mount
 *                   the web-native reader in ./reader/viewer — desktop split,
 *                   tablet halves, phone single column with a pane switch.
 *                   It is no longer the component the plugin/userscript uses.
 *
 * Everything stateful (MinerU token, AI key, caches) lives on the server; this
 * file is pure UI. Visual tokens live in app.css.
 */

import { Viewer } from "./reader/viewer";
import { assemblePaper, type PaperData } from "../../userscript/src/paper-data";
import type { TranslatedBlock } from "../../userscript/src/translate";
import * as api from "./api";
import type { ServerSettings } from "./api";
import { icon } from "./icons";
import { applyTranslation, runTranslation } from "./translate";
import { escapeHtml, fmtBytes, fmtDate, notify, showProgress } from "./ui";

/* ---------------- shell ---------------- */

const app = document.getElementById("app") as HTMLElement;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let homeTimer = 0;

function cleanup(): void {
  if (homeTimer) {
    clearInterval(homeTimer);
    homeTimer = 0;
  }
  document.getElementById("pg-root")?.remove();
  document.querySelectorAll("dialog.settings").forEach((dlg) => dlg.remove());
}

/* ---------------- router ---------------- */

function route(): void {
  cleanup();
  const m = (location.hash || "").match(/^#\/read\/([a-f0-9]{64})/);
  if (m) void renderReader(m[1]);
  else void renderHome();
}

/* ---------------- shared chrome ---------------- */

function barTemplate(right: string): string {
  return `
    <header class="app-bar">
      <div class="app-bar-inner">
        <a class="brand" href="#/" aria-label="PaperGo 首页">
          <span class="brand-mark" aria-hidden="true">P</span>
          <span class="brand-name">PaperGo</span>
          <span class="brand-rule" aria-hidden="true"></span>
          <span class="brand-kicker">MINERU 解析</span>
        </a>
        ${right}
      </div>
    </header>`;
}

/* ---------------- home ---------------- */

function homeTemplate(): string {
  return `
    ${barTemplate(`<button class="btn btn-quiet" id="btnSettings" type="button">${icon("settings", "sm")}设置</button>`)}
    <main class="app-main">
      <header class="page-head">
        <h1 class="page-title">文献阅读台</h1>
        <p class="page-sub">上传 PDF，MinerU 解析后左原文、右结构化正文，点击互相定位；需要时再开 AI 翻译。</p>
      </header>

      <button class="plate" id="dropzone" type="button" aria-label="上传 PDF：拖入文件或点击选择">
        <span class="plate-icon" aria-hidden="true">${icon("upload", "lg")}</span>
        <span class="plate-title">把 PDF 放进这里</span>
        <span class="plate-hint">拖拽文件到这块区域，或点击后从本机选择。同一份文件会命中内容缓存，不会重复消耗 MinerU 额度。</span>
        <span class="plate-cta">选择 PDF 文件</span>
      </button>
      <input type="file" id="fileInput" accept="application/pdf,.pdf" hidden />

      <section class="section" id="jobsSection"></section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">论文库</h2>
          <span class="count" id="paperCount"></span>
        </div>
        <ul class="lib" id="paperGrid"></ul>
        <div class="lib-empty" id="emptyLib" hidden>
          <p class="lib-empty-title">还没有解析过的论文</p>
          <p class="lib-empty-hint">把第一篇 PDF 拖到上方的上传区，解析完成后就会出现在这里，带页数、大小和解析时间。</p>
        </div>
      </section>
    </main>`;
}

async function renderHome(): Promise<void> {
  document.title = "PaperGo · 文献阅读台";
  app.innerHTML = homeTemplate();
  document
    .getElementById("btnSettings")!
    .addEventListener("click", openSettings);

  const dz = document.getElementById("dropzone")!;
  const input = document.getElementById("fileInput") as HTMLInputElement;
  dz.addEventListener("click", () => input.click());
  input.addEventListener("change", () => {
    if (input.files?.[0]) void handleUpload(input.files[0]);
    input.value = "";
  });
  dz.addEventListener("dragover", (e) => {
    e.preventDefault();
    dz.classList.add("dragover");
  });
  dz.addEventListener("dragleave", (e) => {
    if (!dz.contains(e.relatedTarget as Node | null))
      dz.classList.remove("dragover");
  });
  dz.addEventListener("drop", (e) => {
    e.preventDefault();
    dz.classList.remove("dragover");
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length > 1) notify("一次只处理一篇，已选择第一个文件", "info");
    if (files[0]) void handleUpload(files[0]);
  });

  await refreshHome();
}

async function refreshHome(): Promise<void> {
  try {
    const { papers, jobs } = await api.listPapers();
    renderJobs(jobs);
    renderPapers(papers);
    if (jobs.some((j) => j.status === "queued" || j.status === "running"))
      startHomePolling();
  } catch (e) {
    notify(`加载失败：${(e as Error).message}`, "error");
  }
}

function startHomePolling(): void {
  if (homeTimer) return;
  homeTimer = window.setInterval(async () => {
    try {
      const { papers, jobs } = await api.listPapers();
      renderJobs(jobs);
      const active = jobs.some(
        (j) => j.status === "queued" || j.status === "running",
      );
      if (!active) {
        clearInterval(homeTimer);
        homeTimer = 0;
        renderPapers(papers);
      }
    } catch {
      /* transient — next tick retries */
    }
  }, 1500);
}

function renderJobs(jobs: api.PapersResponse["jobs"]): void {
  const host = document.getElementById("jobsSection")!;
  if (!jobs.length) {
    host.innerHTML = "";
    return;
  }
  const rows = jobs
    .map((j) => {
      const failed = j.status === "error";
      const pct =
        failed || j.status === "queued"
          ? null
          : j.status === "done"
            ? 100
            : typeof j.pct === "number"
              ? j.pct
              : null;
      const label = failed
        ? "解析失败"
        : j.status === "queued"
          ? "排队中"
          : j.status === "done"
            ? "解析完成"
            : j.phase || "处理中";
      return `
        <li class="job${failed ? " error" : ""}">
          <span class="job-state" aria-hidden="true">${failed ? icon("alert", "sm") : `<span class="spin"></span>`}</span>
          <div class="job-body">
            <div class="job-line">
              <span class="job-name">${escapeHtml(j.fileName || j.id.slice(0, 8))}</span>
              <span class="job-pct">${pct != null ? `${Math.max(0, Math.min(100, Math.round(pct)))}%` : "—"}</span>
            </div>
            <div class="job-phase">${escapeHtml(label)}</div>
            ${failed && j.error ? `<p class="job-error">${escapeHtml(j.error)}</p>` : ""}
            ${failed ? "" : `<div class="job-track"><span class="job-fill" style="width: ${pct ?? 4}%"></span></div>`}
          </div>
        </li>`;
    })
    .join("");
  host.innerHTML = `
    <div class="section-head">
      <h2 class="section-title">进行中</h2>
      <span class="count">${String(jobs.length).padStart(2, "0")}</span>
    </div>
    <ul class="job-list">${rows}</ul>`;
}

function renderPapers(papers: api.PapersResponse["papers"]): void {
  const grid = document.getElementById("paperGrid");
  const empty = document.getElementById("emptyLib");
  const count = document.getElementById("paperCount");
  if (!grid || !empty || !count) return;
  count.textContent = papers.length
    ? `${String(papers.length).padStart(2, "0")} 篇`
    : "";
  empty.hidden = papers.length > 0;
  grid.hidden = papers.length === 0;
  grid.innerHTML = papers
    .map((p, i) => {
      const title = escapeHtml(p.title || p.fileName);
      return `
      <li class="lib-item">
        <a class="lib-link" href="#/read/${p.id}">
          <span class="lib-index">${String(i + 1).padStart(2, "0")}</span>
          <span class="lib-main">
            <span class="lib-title">${title}</span>
            <span class="lib-meta">
              ${p.numPages ? `<span>${p.numPages} 页</span>` : ""}
              <span>${fmtBytes(p.fileSize)}</span>
              <span>${fmtDate(p.createdAt)}</span>
              <span class="lib-file" title="${escapeHtml(p.fileName)}">${escapeHtml(p.fileName)}</span>
            </span>
          </span>
        </a>
        <button class="lib-del" type="button" data-del="${p.id}" aria-label="删除 ${title}" title="删除">${icon("trash", "sm")}</button>
      </li>`;
    })
    .join("");
  grid.querySelectorAll<HTMLButtonElement>("[data-del]").forEach((btn) => {
    btn.addEventListener("click", () => {
      void deletePaper(btn.dataset.del!);
    });
  });
}

async function deletePaper(id: string): Promise<void> {
  if (!confirm("删除这篇论文及其解析结果？")) return;
  try {
    await api.deletePaper(id);
    notify("已删除", "success");
    await refreshHome();
  } catch (e) {
    notify(`删除失败：${(e as Error).message}`, "error");
  }
}

/* ---------------- upload ---------------- */

async function handleUpload(file: File): Promise<void> {
  const isPdf =
    file.type === "application/pdf" || /\.pdf$/i.test(file.name || "");
  if (!isPdf) {
    notify("只支持 PDF 文件", "error");
    return;
  }
  const progress = showProgress(`上传 ${file.name}`);
  try {
    progress.set("上传中 0%", 0);
    const { id } = await api.uploadPdf(file, (pct) =>
      progress.set(`上传中 ${pct}%`, pct),
    );
    await pollJob(id, progress);
    progress.close();
    location.hash = `#/read/${id}`;
  } catch (e) {
    progress.close();
    notify(`失败：${(e as Error).message}`, "error");
    await refreshHome();
  }
}

async function pollJob(
  id: string,
  progress?: ReturnType<typeof showProgress>,
): Promise<void> {
  for (;;) {
    const job = await api.getJob(id);
    const pct = job.status === "done" ? 100 : job.pct;
    progress?.set(
      `${job.phase || "处理中"}${pct != null ? ` ${pct}%` : ""}`,
      pct,
    );
    if (job.status === "done") return;
    if (job.status === "error") throw new Error(job.error || "解析失败");
    await sleep(1500);
  }
}

/* ---------------- reader ---------------- */

interface ReaderState {
  paperId: string;
  data: PaperData;
  viewer: Viewer;
  translated: TranslatedBlock[] | null;
  showTranslation: boolean;
}

let readerState: ReaderState | null = null;

/** Safari only shipped Compression Streams in 16.4, and older engines also
 *  miss the deflate-raw format — test both so the reader can explain the
 *  failure instead of surfacing a raw TypeError. */
function canUnzipInBrowser(): boolean {
  if (typeof DecompressionStream === "undefined") return false;
  try {
    // Constructing validates both the API and the format; nothing to read.
    void new DecompressionStream("deflate-raw");
    return true;
  } catch {
    return false;
  }
}

async function renderReader(id: string): Promise<void> {
  document.title = "打开中…";
  app.innerHTML = "";
  const progress = showProgress("准备阅读");
  try {
    let job = await api.getJob(id);
    while (job.status === "queued" || job.status === "running") {
      progress.set(
        `${job.phase || "解析中"}${job.pct != null ? ` ${job.pct}%` : ""}`,
        job.pct,
      );
      await sleep(1500);
      job = await api.getJob(id);
    }
    if (job.status === "error") throw new Error(job.error || "解析失败");

    progress.set("下载解析结果", 30);
    const zip = await api.downloadResultZip(id);
    if (!canUnzipInBrowser())
      throw new Error(
        "这个浏览器不支持 deflate-raw 解压，打不开解析结果：请升级 Safari（16.4 及以上）或使用最新版 Chrome",
      );
    progress.set("构建阅读视图", 80);
    const { data, pdfBytes } = await assemblePaper(zip, {});
    progress.close();
    mountReader(id, data, pdfBytes);
  } catch (e) {
    progress.close();
    app.innerHTML = `
      ${barTemplate(`<button class="btn btn-quiet" id="btnBackHome" type="button">${icon("arrow-left", "sm")}论文库</button>`)}
      <main class="app-main">
        <div class="lib-empty">
          <p class="lib-empty-title">这篇论文没能打开</p>
          <p class="lib-empty-hint">${escapeHtml((e as Error).message)}</p>
        </div>
      </main>`;
    document.getElementById("btnBackHome")?.addEventListener("click", () => {
      location.hash = "#/";
    });
  }
}

function mountReader(
  paperId: string,
  data: PaperData,
  pdfBytes: ArrayBuffer,
): void {
  app.innerHTML = "";
  const root = document.createElement("div");
  root.id = "pg-root";
  root.className = "pg-root";
  app.append(root);

  const viewer = new Viewer(root, data, {
    onBack: () => {
      location.hash = "#/";
    },
    onSettings: () => {
      void openSettings();
    },
    onTranslate: () => {
      void handleTranslate();
    },
  });
  readerState = {
    paperId,
    data,
    viewer,
    translated: null,
    showTranslation: false,
  };
  document.title = data.title || "PaperGo";

  if (pdfBytes && pdfBytes.byteLength > 0) {
    void viewer.loadPdf(pdfBytes).catch((e: Error) => {
      notify(`PDF 加载失败：${e.message}`, "error");
    });
  } else {
    notify("解析结果里没有 PDF 文件", "error");
  }
}

/* ---------------- translation ---------------- */

async function handleTranslate(): Promise<void> {
  const st = readerState;
  if (!st) return;

  if (st.translated?.length) {
    st.showTranslation = !st.showTranslation;
    applyTranslation(
      st.viewer,
      st.data,
      st.showTranslation ? st.translated : null,
    );
    notify(st.showTranslation ? "已切换到译文" : "已切换到原文", "info");
    return;
  }

  let settings: ServerSettings;
  try {
    settings = await api.getSettings();
  } catch {
    notify("无法读取服务器设置", "error");
    return;
  }
  if (!settings.aiApiKeySet) {
    notify("请先在设置里填写 AI API Key", "error");
    openSettings();
    return;
  }

  const progress = showProgress("翻译准备");
  try {
    const result = await runTranslation({
      paperId: st.paperId,
      data: st.data,
      settings,
      onBlock: (done, total) => progress.set(`翻译 ${done}/${total}`),
    });
    st.translated = result.blocks;
    st.showTranslation = true;
    applyTranslation(st.viewer, st.data, result.blocks);
    progress.close();
    notify(
      result.fromCache
        ? "已载入服务器缓存的译文"
        : "翻译完成（已缓存到服务器）",
      "success",
    );
  } catch (e) {
    progress.close();
    notify(`翻译失败：${(e as Error).message}`, "error");
  }
}

/* ---------------- settings dialog ---------------- */

function secretTag(value: string): string {
  return `<span class="secret-tag">${icon("check", "xs")}${escapeHtml(value)}</span>`;
}

function settingsTemplate(s: ServerSettings): string {
  return `
    <header class="settings-head">
      <h3 class="settings-title">设置</h3>
      <p class="settings-sub">保存在服务器 config.json，浏览器不接触密钥</p>
      <button class="icon-btn settings-close" type="button" data-act="close" aria-label="关闭设置">${icon("close", "sm")}</button>
    </header>

    <div class="settings-body">
      <section class="settings-group">
        <h4 class="group-label">解析 · MINERU</h4>
        <div class="field">
          <label for="set-mineru-token">API Token${s.mineruTokenSet ? secretTag(s.mineruToken) : ""}</label>
          <input id="set-mineru-token" type="password" name="mineruToken" autocomplete="off" spellcheck="false"
            placeholder="${s.mineruTokenSet ? "留空表示不修改" : "粘贴 mineru.net 的 API Token"}" />
          <p class="field-hint">在 mineru.net → User Center → API Token 获取；已保存的值不会回显。</p>
        </div>

        <div class="field">
          <label for="set-model">模型版本</label>
          <select id="set-model" name="mineruModelVersion">
            <option value="vlm">vlm（推荐）</option>
            <option value="pipeline">pipeline</option>
          </select>
        </div>

        <div class="checks" role="group" aria-label="识别开关">
          <label class="check"><input type="checkbox" name="mineruOcr" /> <span>OCR（扫描版必开）</span></label>
          <label class="check"><input type="checkbox" name="mineruTable" /> <span>表格</span></label>
          <label class="check"><input type="checkbox" name="mineruFormula" /> <span>公式</span></label>
        </div>
      </section>

      <section class="settings-group">
        <h4 class="group-label">翻译 · AI</h4>
        <div class="field">
          <label for="set-ai-base">Base URL</label>
          <input id="set-ai-base" type="text" name="aiBaseUrl" autocomplete="off" spellcheck="false" />
          <p class="field-hint">OpenAI 兼容端点，例如 https://api.deepseek.com/v1</p>
        </div>

        <div class="field">
          <label for="set-ai-key">API Key${s.aiApiKeySet ? secretTag(s.aiApiKey) : ""}</label>
          <input id="set-ai-key" type="password" name="aiApiKey" autocomplete="off" spellcheck="false"
            placeholder="${s.aiApiKeySet ? "留空表示不修改" : "sk-…"}" />
          <p class="field-hint">留空则阅读页的翻译按钮不可用。</p>
        </div>

        <div class="field-row">
          <div class="field">
            <label for="set-ai-model">模型</label>
            <input id="set-ai-model" type="text" name="aiModelId" autocomplete="off" spellcheck="false" />
          </div>
          <div class="field">
            <label for="set-ai-tokens">Max Tokens</label>
            <input id="set-ai-tokens" type="number" name="aiMaxTokens" min="1024" step="1024" />
          </div>
          <div class="field">
            <label for="set-ai-temp">Temperature</label>
            <input id="set-ai-temp" type="number" name="aiTemperature" min="0" max="2" step="0.1" />
          </div>
        </div>

        <div class="field">
          <label for="set-ai-prompt">翻译要求</label>
          <textarea id="set-ai-prompt" name="aiTranslationPrompt" rows="6" spellcheck="false"></textarea>
          <p class="field-hint">留空使用内置默认提示词；提示词参与译文缓存键，改动后翻译会按新要求重新生成。</p>
        </div>
      </section>
    </div>

    <footer class="settings-actions">
      <button class="btn btn-quiet" type="button" data-act="cancel">取消</button>
      <button class="btn btn-primary" type="button" data-act="save">保存</button>
    </footer>`;
}

async function openSettings(): Promise<void> {
  document.querySelectorAll("dialog.settings").forEach((dlg) => dlg.remove());
  let s: ServerSettings;
  try {
    s = await api.getSettings();
  } catch (e) {
    notify(`读取设置失败：${(e as Error).message}`, "error");
    return;
  }

  const dlg = document.createElement("dialog");
  dlg.className = "settings";
  dlg.setAttribute("aria-label", "设置");
  dlg.innerHTML = settingsTemplate(s);
  document.body.append(dlg);
  dlg.addEventListener("close", () => dlg.remove());
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg) dlg.close();
  });
  dlg.showModal();

  const get = <T extends HTMLElement>(name: string) =>
    dlg.querySelector(`[name="${name}"]`) as unknown as T;
  get<HTMLSelectElement>("mineruModelVersion").value = s.mineruModelVersion;
  get<HTMLInputElement>("mineruOcr").checked = s.mineruOcr;
  get<HTMLInputElement>("mineruTable").checked = s.mineruTable;
  get<HTMLInputElement>("mineruFormula").checked = s.mineruFormula;
  get<HTMLInputElement>("aiBaseUrl").value = s.aiBaseUrl;
  get<HTMLInputElement>("aiModelId").value = s.aiModelId;
  get<HTMLInputElement>("aiMaxTokens").value = String(s.aiMaxTokens);
  get<HTMLInputElement>("aiTemperature").value = String(s.aiTemperature);
  get<HTMLTextAreaElement>("aiTranslationPrompt").value = s.aiTranslationPrompt;
  get<HTMLInputElement>("mineruToken").focus();

  dlg
    .querySelector('[data-act="cancel"]')
    ?.addEventListener("click", () => dlg.close());
  dlg
    .querySelector('[data-act="close"]')
    ?.addEventListener("click", () => dlg.close());
  const saveBtn = dlg.querySelector<HTMLButtonElement>('[data-act="save"]');
  saveBtn?.addEventListener("click", () => {
    if (!saveBtn) return;
    void (async () => {
      saveBtn.disabled = true;
      try {
        await api.saveSettings({
          mineruToken: get<HTMLInputElement>("mineruToken").value.trim(),
          mineruModelVersion: get<HTMLSelectElement>("mineruModelVersion")
            .value as ServerSettings["mineruModelVersion"],
          mineruOcr: get<HTMLInputElement>("mineruOcr").checked,
          mineruTable: get<HTMLInputElement>("mineruTable").checked,
          mineruFormula: get<HTMLInputElement>("mineruFormula").checked,
          aiBaseUrl: get<HTMLInputElement>("aiBaseUrl").value.trim(),
          aiApiKey: get<HTMLInputElement>("aiApiKey").value.trim(),
          aiModelId: get<HTMLInputElement>("aiModelId").value.trim(),
          aiMaxTokens:
            Number(get<HTMLInputElement>("aiMaxTokens").value) || 16384,
          aiTemperature: Number(get<HTMLInputElement>("aiTemperature").value),
          aiTranslationPrompt: get<HTMLTextAreaElement>("aiTranslationPrompt")
            .value,
        });
        dlg.close();
        notify("设置已保存", "success");
      } catch (e) {
        saveBtn.disabled = false;
        notify(`保存失败：${(e as Error).message}`, "error");
      }
    })();
  });
}

/* ---------------- boot ---------------- */

function boot(): void {
  window.addEventListener("hashchange", route);
  route();
}

if (document.readyState === "loading")
  document.addEventListener("DOMContentLoaded", boot);
else boot();

// Debug/test handle (headless checks read block counts off this).
(window as any).__PAPERGO_WEB__ = {
  get readerState() {
    return readerState;
  },
  get session() {
    return readerState;
  },
};
