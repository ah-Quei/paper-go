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
import type { TranslationJobState } from "../server/translation";
import { icon } from "./icons";
import { applyTranslation, buildTranslationPayload } from "./translate";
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
  if (readerState?.translationPoll) {
    clearInterval(readerState.translationPoll);
    readerState.translationPoll = 0;
  }
  readerState?.viewer.destroy();
  readerState = null;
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
  translating: boolean;
  translationJob: TranslationJobState | null;
  translationPoll: number;
  repairing: boolean;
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
    translating: false,
    translationJob: null,
    translationPoll: 0,
    repairing: false,
  };
  document.title = data.title || "PaperGo";

  if (pdfBytes && pdfBytes.byteLength > 0) {
    void viewer
      .loadPdf(pdfBytes)
      .then(() => prepareReaderExtras(paperId, data, viewer, true))
      .catch((e: Error) => {
        notify(`PDF 加载失败：${e.message}`, "error");
        void prepareReaderExtras(paperId, data, viewer, false);
      });
  } else {
    viewer.showPdfError("解析结果里没有 PDF 文件");
    void prepareReaderExtras(paperId, data, viewer, false);
  }
}

/* ---------------- automatic vision proofreading ---------------- */

async function prepareReaderExtras(
  paperId: string,
  data: PaperData,
  viewer: Viewer,
  hasPdf: boolean,
): Promise<void> {
  const st = readerState;
  if (!st || st.paperId !== paperId) return;
  try {
    const repairs = await api.getRepairs(paperId);
    for (const repair of repairs) viewer.applyRepair(repair);
  } catch {
    /* cached repairs are optional */
  }
  if (hasPdf) await autoRepair(paperId, viewer);
  await resumeTranslation(paperId);
}

async function autoRepair(paperId: string, viewer: Viewer): Promise<void> {
  const st = readerState;
  if (!st || st.paperId !== paperId) return;
  let settings: ServerSettings;
  try {
    settings = await api.getSettings();
  } catch {
    return;
  }
  if (!settings.aiApiKeySet) return;
  const problems = viewer.findProblemBlocks().slice(0, 20);
  if (!problems.length) return;

  st.repairing = true;
  let fixed = 0;
  let lastError = "";
  for (const problem of problems) {
    if (readerState !== st) break;
    try {
      const image = await viewer.captureBlockImage(problem.id);
      const repair = await api.repairBlock(paperId, {
        blockId: problem.id,
        kind: problem.kind,
        original: problem.original,
        image,
      });
      if (viewer.applyRepair(repair)) fixed++;
    } catch (e) {
      lastError = (e as Error).message || String(e);
    }
  }
  if (readerState !== st) return;
  st.repairing = false;
  if (fixed) notify(`AI 校对完成：修复了 ${fixed} 个问题块`, "success");
  else if (lastError) notify(`AI 校对未完成：${lastError}`, "error");
}

/* ---------------- translation ---------------- */

async function handleTranslate(): Promise<void> {
  const st = readerState;
  if (!st || st.translating) return;
  if (st.repairing) {
    notify("AI 正在后台校对解析结果，请稍候再翻译", "info");
    return;
  }

  if (st.translated?.length) {
    st.showTranslation = !st.showTranslation;
    applyTranslation(
      st.viewer,
      st.data,
      st.showTranslation ? st.translated : null,
    );
    st.viewer.setTranslationView(st.showTranslation);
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
    void openSettings();
    return;
  }

  try {
    const payload = buildTranslationPayload(st.paperId, st.data, settings);
    const job = await api.startTranslation(st.paperId, payload);
    if (readerState !== st) return;
    st.translationJob = job;
    st.translating = true;
    st.viewer.setTranslating(true, "翻译已在后台开始", {
      done: job.completedBlocks,
      total: job.totalBlocks,
    });
    notify("翻译已在后台开始，离开页面或刷新都不会中断", "info");
    startTranslationPolling(st);
  } catch (e) {
    notify(`翻译启动失败：${(e as Error).message}`, "error");
  }
}

/** Reattach to a translation that survived navigation, refresh or a restart. */
async function resumeTranslation(paperId: string): Promise<void> {
  const st = readerState;
  if (!st || st.paperId !== paperId) return;
  try {
    const job = await api.getTranslationJob(paperId);
    if (!job) return;
    const settings = await api.getSettings();
    const payload = buildTranslationPayload(st.paperId, st.data, settings);
    // Ignore translations produced by an older protocol/model/prompt.
    if (job.key !== payload.cache.key) return;
    st.translationJob = job;
    if (job.status === "queued" || job.status === "running") {
      st.translating = true;
      startTranslationPolling(st);
      return;
    }
    if (job.status === "done") {
      const record = await api.getTranslation(paperId);
      if (Array.isArray(record?.blocks) && record.blocks.length) {
        st.translated = record.blocks as TranslatedBlock[];
        st.showTranslation = true;
        applyTranslation(st.viewer, st.data, st.translated);
        st.viewer.setTranslationView(true);
        notify("已接续服务器上的后台翻译结果", "success");
      }
    }
  } catch {
    /* A transient status error should not block reading. */
  }
}

function startTranslationPolling(st: ReaderState): void {
  if (st.translationPoll) clearInterval(st.translationPoll);
  const tick = async () => {
    if (readerState !== st) return;
    try {
      const job = await api.getTranslationJob(st.paperId);
      if (!job || readerState !== st) return;
      st.translationJob = job;
      if (job.status === "queued" || job.status === "running") {
        st.translating = true;
        const seconds = Math.max(
          1,
          Math.round((Date.now() - job.createdAt) / 1000),
        );
        st.viewer.setTranslating(
          true,
          `后台翻译 ${job.completedBlocks}/${job.totalBlocks} · 已用 ${seconds}s`,
          { done: job.completedBlocks, total: job.totalBlocks },
        );
        return;
      }
      if (st.translationPoll) {
        clearInterval(st.translationPoll);
        st.translationPoll = 0;
      }
      st.translating = false;
      if (job.status === "done") {
        const record = await api.getTranslation(st.paperId);
        if (Array.isArray(record?.blocks) && record.blocks.length) {
          st.translated = record.blocks as TranslatedBlock[];
          st.showTranslation = true;
          applyTranslation(st.viewer, st.data, st.translated);
          st.viewer.setTranslationView(true);
          notify("后台翻译完成，已切换到译文", "success");
        }
      } else {
        st.viewer.setTranslationView(false);
        notify(`后台翻译失败：${job.error || "未知错误"}`, "error");
      }
    } catch {
      /* Keep polling; the server may just be between writes. */
    }
  };
  st.translationPoll = window.setInterval(() => void tick(), 1000);
  void tick();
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
            placeholder="${s.mineruTokenSet ? "留空表示不修改" : "粘贴 MinerU 的 API Token"}" />
          <div class="field-links">
            <a class="field-link" href="https://mineru.net/apiManage/token" target="_blank" rel="noopener noreferrer">打开 MinerU 获取 Token ↗</a>
            <a class="field-link field-link-muted" href="https://mineru.net/apiManage/docs" target="_blank" rel="noopener noreferrer">API 文档</a>
          </div>
          <p class="field-hint">登录后创建并复制 Token；保存在服务器，浏览器不接触密钥。</p>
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
          <label for="set-ai-provider">服务商</label>
          <select id="set-ai-provider" name="aiProvider">
            <option value="deepseek">DeepSeek</option>
            <option value="openai">OpenAI</option>
            <option value="siliconflow">SiliconFlow</option>
            <option value="openrouter">OpenRouter</option>
            <option value="custom">自定义 OpenAI 兼容服务</option>
          </select>
        </div>
        <div class="field">
          <label for="set-ai-base">Base URL</label>
          <input id="set-ai-base" type="text" name="aiBaseUrl" autocomplete="off" spellcheck="false" />
          <p class="field-hint" id="ai-base-hint">OpenAI 兼容端点，例如 https://api.deepseek.com/v1</p>
        </div>

        <div class="field">
          <label for="set-ai-key">API Key${s.aiApiKeySet ? secretTag(s.aiApiKey) : ""}</label>
          <input id="set-ai-key" type="password" name="aiApiKey" autocomplete="off" spellcheck="false"
            placeholder="${s.aiApiKeySet ? "留空表示不修改" : "sk-…"}" />
          <div class="field-links">
            <a class="field-link" id="ai-key-link" href="https://platform.deepseek.com/api_keys" target="_blank" rel="noopener noreferrer">打开服务商获取 API Key ↗</a>
          </div>
          <p class="field-hint">留空则阅读页的翻译按钮不可用。</p>
        </div>

        <div class="field">
          <div class="field-label-row">
            <label for="set-ai-model">模型</label>
            <button class="btn btn-quiet btn-small" id="btnFetchModels" type="button">获取模型</button>
          </div>
          <select id="set-ai-model" name="aiModelId"></select>
          <input id="set-ai-model-custom" type="text" name="aiModelCustom" autocomplete="off" spellcheck="false" placeholder="输入模型 ID，例如 deepseek-chat" hidden />
          <p class="field-hint" id="model-hint">点击「获取模型」读取服务商可用模型；也可以选择「自定义模型」手动输入。</p>
        </div>

        <div class="field-row">
          <div class="field">
            <label for="set-ai-tokens">Max Tokens</label>
            <input id="set-ai-tokens" type="number" name="aiMaxTokens" min="1024" step="1024" />
          </div>
          <div class="field">
            <label for="set-ai-temp">Temperature</label>
            <input id="set-ai-temp" type="number" name="aiTemperature" min="0" max="2" step="0.1" />
          </div>
        </div>

        <div class="field-row">
          <div class="field">
            <label for="set-ai-effort">思考程度</label>
            <select id="set-ai-effort" name="aiReasoningEffort">
              <option value="default">默认（不传参数）</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
              <option value="xhigh">xhigh</option>
              <option value="max">max</option>
            </select>
          </div>
          <div class="field">
            <label for="set-ai-context">上下文窗口（Token）</label>
            <input id="set-ai-context" type="number" name="aiContextWindow" min="0" step="1024" placeholder="0 = 不限制" />
            <p class="field-hint">设置后会在翻译时自动分批，避免超过模型上下文。</p>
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

const AI_PROVIDERS: Record<
  string,
  { baseUrl: string; keyUrl: string; hint: string }
> = {
  deepseek: {
    baseUrl: "https://api.deepseek.com/v1",
    keyUrl: "https://platform.deepseek.com/api_keys",
    hint: "DeepSeek 的 OpenAI 兼容端点；模型通常为 deepseek-chat / deepseek-reasoner。",
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    keyUrl: "https://platform.openai.com/api-keys",
    hint: "OpenAI 官方端点；也可以填写其他 OpenAI 兼容服务地址。",
  },
  siliconflow: {
    baseUrl: "https://api.siliconflow.cn/v1",
    keyUrl: "https://cloud.siliconflow.cn/account/ak",
    hint: "SiliconFlow 的 OpenAI 兼容端点，可用模型较多。",
  },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    keyUrl: "https://openrouter.ai/settings/keys",
    hint: "OpenRouter 聚合端点；模型 ID 通常带服务商前缀。",
  },
  custom: {
    baseUrl: "",
    keyUrl: "",
    hint: "自定义 OpenAI 兼容端点；Base URL 通常以 /v1 结尾。",
  },
};

function providerForBase(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/$/, "").toLowerCase();
  return (
    Object.entries(AI_PROVIDERS).find(
      ([key, value]) =>
        key !== "custom" && value.baseUrl.toLowerCase() === normalized,
    )?.[0] || "custom"
  );
}

function populateModelSelect(
  select: HTMLSelectElement,
  customInput: HTMLInputElement,
  models: string[],
  current: string,
): void {
  const values = [...new Set([current, ...models].filter(Boolean))].sort(
    (a, b) => a.localeCompare(b),
  );
  select.innerHTML =
    values
      .map(
        (model) =>
          `<option value="${escapeHtml(model)}">${escapeHtml(model)}</option>`,
      )
      .join("") + `<option value="__custom__">自定义模型…</option>`;
  select.value = values.includes(current) ? current : "__custom__";
  customInput.hidden = select.value !== "__custom__";
  if (select.value === "__custom__") customInput.value = current;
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
  get<HTMLSelectElement>("aiProvider").value = providerForBase(s.aiBaseUrl);
  populateModelSelect(
    get<HTMLSelectElement>("aiModelId"),
    get<HTMLInputElement>("aiModelCustom"),
    [],
    s.aiModelId,
  );
  get<HTMLInputElement>("aiMaxTokens").value = String(s.aiMaxTokens);
  get<HTMLInputElement>("aiTemperature").value = String(s.aiTemperature);
  get<HTMLSelectElement>("aiReasoningEffort").value =
    s.aiReasoningEffort || "default";
  get<HTMLInputElement>("aiContextWindow").value = String(
    s.aiContextWindow || 0,
  );
  get<HTMLTextAreaElement>("aiTranslationPrompt").value = s.aiTranslationPrompt;
  get<HTMLInputElement>("mineruToken").focus();

  const providerSelect = get<HTMLSelectElement>("aiProvider");
  const baseInput = get<HTMLInputElement>("aiBaseUrl");
  const keyLink = dlg.querySelector<HTMLAnchorElement>("#ai-key-link");
  const baseHint = dlg.querySelector<HTMLElement>("#ai-base-hint");
  const modelSelect = get<HTMLSelectElement>("aiModelId");
  const modelCustom = get<HTMLInputElement>("aiModelCustom");
  const modelHint = dlg.querySelector<HTMLElement>("#model-hint");
  const fetchModelsBtn =
    dlg.querySelector<HTMLButtonElement>("#btnFetchModels");

  const syncProvider = (updateBase: boolean) => {
    const preset = AI_PROVIDERS[providerSelect.value] || AI_PROVIDERS.custom;
    if (updateBase) baseInput.value = preset.baseUrl;
    if (baseHint) baseHint.textContent = preset.hint;
    if (keyLink) {
      keyLink.hidden = !preset.keyUrl;
      if (preset.keyUrl) keyLink.href = preset.keyUrl;
    }
  };
  syncProvider(false);
  providerSelect.addEventListener("change", () => syncProvider(true));
  modelSelect.addEventListener("change", () => {
    modelCustom.hidden = modelSelect.value !== "__custom__";
    if (!modelCustom.hidden) modelCustom.focus();
  });

  fetchModelsBtn?.addEventListener("click", () => {
    void (async () => {
      const original = fetchModelsBtn.textContent || "获取模型";
      fetchModelsBtn.disabled = true;
      fetchModelsBtn.textContent = "获取中…";
      if (modelHint) {
        modelHint.classList.remove("field-hint-error");
        modelHint.textContent = "正在向服务商读取可用模型…";
      }
      try {
        const models = await api.fetchModels(
          baseInput.value.trim(),
          get<HTMLInputElement>("aiApiKey").value.trim() || undefined,
        );
        if (!models.length) throw new Error("服务商没有返回可用模型");
        const currentModel =
          modelSelect.value === "__custom__"
            ? modelCustom.value.trim()
            : modelSelect.value;
        populateModelSelect(modelSelect, modelCustom, models, currentModel);
        if (modelHint)
          modelHint.textContent = `已获取 ${models.length} 个模型，请选择要使用的模型。`;
      } catch (e) {
        if (modelHint) {
          modelHint.classList.add("field-hint-error");
          modelHint.textContent = `获取模型失败：${(e as Error).message}。仍可手动输入模型 ID。`;
        }
      } finally {
        fetchModelsBtn.disabled = false;
        fetchModelsBtn.textContent = original;
      }
    })();
  });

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
        const selectedModel =
          modelSelect.value === "__custom__"
            ? modelCustom.value.trim()
            : modelSelect.value;
        if (!selectedModel) throw new Error("请选择或输入模型 ID");
        await api.saveSettings({
          mineruToken: get<HTMLInputElement>("mineruToken").value.trim(),
          mineruModelVersion: get<HTMLSelectElement>("mineruModelVersion")
            .value as ServerSettings["mineruModelVersion"],
          mineruOcr: get<HTMLInputElement>("mineruOcr").checked,
          mineruTable: get<HTMLInputElement>("mineruTable").checked,
          mineruFormula: get<HTMLInputElement>("mineruFormula").checked,
          aiBaseUrl: get<HTMLInputElement>("aiBaseUrl").value.trim(),
          aiApiKey: get<HTMLInputElement>("aiApiKey").value.trim(),
          aiModelId: selectedModel,
          aiMaxTokens:
            Number(get<HTMLInputElement>("aiMaxTokens").value) || 16384,
          aiTemperature: Number(get<HTMLInputElement>("aiTemperature").value),
          aiReasoningEffort: get<HTMLSelectElement>("aiReasoningEffort")
            .value as ServerSettings["aiReasoningEffort"],
          aiContextWindow:
            Number(get<HTMLInputElement>("aiContextWindow").value) || 0,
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
