/**
 * PaperGo 阅读台 —— Web 端自己的实现。
 *
 * 这一份不再与油猴脚本 / Zotero 面板共用，所以可以按浏览器自己的习惯做布局：
 *
 *   ≥1024  双栏，中缝可拖，默认原文 58% / 正文 42%
 *   640–1023  双栏固定各半（平板竖屏放得下，不必拖）
 *   <640   单栏，顶部「译文 / 原文 PDF」分段切换
 *
 * PDF 始终按当前栏宽自适应：窗口缩放、拖动分栏、切回原文页之后都会重排，
 * 不会像固定缩放那样在两侧留下空白。
 *
 * 数据仍然是 MinerU 的 PAPER_DATA（块 + bbox + merge 对），只是呈现方式归 Web。
 */

import type { PaperData, PaperBlock } from "../../../userscript/src/paper-data";
import { icon } from "../icons";

interface PageState {
  el: HTMLDivElement;
  canvas: HTMLCanvasElement;
  overlay: HTMLDivElement;
  rect: { width: number; height: number };
  viewport: any;
  pdfPage: any;
  rendered: boolean;
  task: any;
}

const TYPE_LABELS: Record<string, string> = {
  title: "标题",
  text: "正文",
  image: "图片",
  chart: "图表",
  table: "表格",
  code: "代码",
  header: "页眉",
  page_footnote: "脚注",
  ref_text: "参考文献",
};

export interface ViewerHooks {
  /** 返回论文库（手机上就是顶栏那个箭头）。 */
  onBack?: () => void;
  onSettings?: () => void;
  onTranslate?: () => void;
}

type Pane = "text" | "pdf";

interface SearchResult {
  id: number;
  page: number;
  text: string;
  snippet: string;
  matchStart: number;
  matchLength: number;
}

interface ProblemBlock {
  id: number;
  kind: "text" | "equation";
  original: string;
}

export class Viewer {
  private root: HTMLElement;
  private data: PaperData;
  private pages: PageState[] = [];
  private pdfDoc: any = null;
  private scale = 1.3;
  private fitMode = true;
  private fitRaf = 0;
  private byId = new Map<
    number,
    { block: PaperBlock; el: HTMLElement | null; box: HTMLElement | null }
  >();
  private blocksByPage = new Map<number, PaperBlock[]>();
  private mergeByBlock = new Map<number, number[]>();
  private pinnedId: number | null = null;
  private activeId: number | null = null;
  private observer: IntersectionObserver | null = null;
  private translating = false;
  private translationMode: "original" | "translated" = "original";
  private pdfReady = false;
  private lastPdfSource: ArrayBuffer | string | null = null;
  private focusMode = false;
  private searchOpen = false;
  private searchQuery = "";
  private searchResults: SearchResult[] = [];
  private searchIndex = -1;
  private keydownHandler: ((e: KeyboardEvent) => void) | null = null;
  private sourcePageCanvases = new Map<number, HTMLCanvasElement>();

  constructor(root: HTMLElement, data: PaperData, hooks: ViewerHooks = {}) {
    this.root = root;
    this.data = data;
    this.indexBlocks();
    this.buildSkeleton(hooks);

    // The pane width changes on window resize, splitter drags and pane
    // switches — refit from one place instead of re-measuring per case.
    const pane = this.root.querySelector("#pgPdfPane") as HTMLElement | null;
    if (pane && typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => this.scheduleFit()).observe(pane);
    }
    window.addEventListener("resize", () => this.scheduleFit());
  }

  /* ---------------- setup ---------------- */

  private indexBlocks() {
    for (const b of this.data.blocks) {
      this.byId.set(Number(b.id), { block: b, el: null, box: null });
      const list = this.blocksByPage.get(b.page) || [];
      list.push(b);
      this.blocksByPage.set(b.page, list);
    }
    for (const [a, b] of this.data.mergePairs || []) {
      this.link(a, b);
      this.link(b, a);
    }
  }

  private link(a: number, b: number) {
    const list = this.mergeByBlock.get(a) || [];
    if (!list.includes(b)) list.push(b);
    this.mergeByBlock.set(a, list);
  }

  private buildSkeleton(hooks: ViewerHooks) {
    const back = hooks.onBack
      ? `<button class="pg-btn pg-back" id="pgBack" type="button" title="返回论文库" aria-label="返回论文库">${icon("arrow-left", "sm")}</button>`
      : "";
    this.root.innerHTML = `
      <div class="pg-shell">
        <header class="pg-topbar">
          ${back}
          <div class="pg-brand">
            <span class="pg-logo" aria-hidden="true">P</span>
            <span class="pg-title" id="pgTitle"></span>
          </div>
          <div class="pg-tools">
            <button class="pg-btn pg-zoombtn" id="pgZoomOut" type="button" title="缩小" aria-label="缩小">−</button>
            <span class="pg-zoom" id="pgZoomLabel">100%</span>
            <button class="pg-btn pg-zoombtn" id="pgZoomIn" type="button" title="放大" aria-label="放大">+</button>
            <button class="pg-btn pg-zoombtn" id="pgFitWidth" type="button" title="适应宽度" aria-label="适应宽度">${icon("fit", "sm")}</button>
            <button class="pg-btn pg-zoombtn" id="pgToggleBoxes" type="button" title="显示 PDF 高亮框" aria-label="显示 PDF 高亮框" aria-pressed="false">${icon("boxes", "sm")}</button>
            <button class="pg-btn" id="pgSearch" type="button" title="搜索论文（/）" aria-label="搜索论文">${icon("search", "sm")}</button>
            <button class="pg-btn" id="pgFocus" type="button" title="专注模式（F）" aria-label="专注模式" aria-pressed="false">${icon("focus", "sm")}</button>
            <button class="pg-btn pg-translate-btn" id="pgTranslate" type="button" title="AI 翻译" aria-label="AI 翻译"><span id="pgTranslateLabel">译</span></button>
            <button class="pg-btn" id="pgSettings" type="button" title="设置" aria-label="设置">${icon("settings", "sm")}</button>
          </div>
        </header>

        <div class="pg-search" id="pgSearchPanel" hidden>
          <div class="pg-search-bar">
            <span class="pg-search-icon" aria-hidden="true">${icon("search", "sm")}</span>
            <input id="pgSearchInput" type="search" autocomplete="off" spellcheck="false" placeholder="搜索正文、标题、图注…" aria-label="搜索论文内容" />
            <span class="pg-search-count" id="pgSearchCount">0/0</span>
            <button class="pg-search-nav" id="pgSearchPrev" type="button" title="上一个结果" aria-label="上一个结果">${icon("chevron-up", "sm")}</button>
            <button class="pg-search-nav" id="pgSearchNext" type="button" title="下一个结果" aria-label="下一个结果">${icon("chevron-down", "sm")}</button>
            <button class="pg-search-nav" id="pgSearchClose" type="button" title="关闭搜索" aria-label="关闭搜索">${icon("close", "sm")}</button>
          </div>
          <div class="pg-search-results" id="pgSearchResults"></div>
        </div>

        <div class="pg-switch" role="group" aria-label="阅读视图">
          <button type="button" data-pane-btn="text" aria-pressed="true">正文</button>
          <button type="button" data-pane-btn="pdf" aria-pressed="false">原文 PDF</button>
        </div>

        <main class="pg-workspace">
          <section class="pg-pane pg-pdf-pane" id="pgPdfPane">
            <div class="pg-pdf-scroll" id="pgPdfScroll"></div>
            <div class="pg-pdf-status" id="pgPdfStatus" role="status" aria-live="polite">
              <span class="pg-pdf-spinner" aria-hidden="true"></span>
              <span class="pg-pdf-status-text">正在加载 PDF…</span>
              <button class="pg-pdf-retry" id="pgPdfRetry" type="button" hidden>重试</button>
            </div>
          </section>
          <div class="pg-splitter" id="pgSplitter" role="separator" tabindex="0" aria-orientation="vertical" aria-label="调整原文与正文的宽度"></div>
          <section class="pg-pane pg-content-pane">
            <div class="pg-content-scroll" id="pgContentScroll">
              <div class="pg-content-body" id="pgContentBody"></div>
            </div>
          </section>
        </main>
        <div class="pg-focus-bar" id="pgFocusBar" hidden>
          <button type="button" id="pgFocusSearch">${icon("search", "sm")}搜索</button>
          <button type="button" id="pgExitFocus">退出专注 <kbd>Esc</kbd></button>
        </div>
      </div>`;

    this.root.dataset.pane = "text";
    this.root.dataset.pdfState = "loading";

    const titleEl = this.root.querySelector("#pgTitle") as HTMLElement;
    titleEl.textContent = this.data.title || "未命名论文";

    this.bindControls(hooks);
    this.buildPages();
    this.renderBlocks();
  }

  private bindControls(hooks: ViewerHooks) {
    this.root.querySelector("#pgBack")?.addEventListener("click", () => {
      hooks.onBack?.();
    });
    this.root
      .querySelector("#pgZoomIn")
      ?.addEventListener("click", () => this.zoom(1.15));
    this.root
      .querySelector("#pgZoomOut")
      ?.addEventListener("click", () => this.zoom(1 / 1.15));
    this.root
      .querySelector("#pgFitWidth")
      ?.addEventListener("click", () => this.fitWidth());
    const toggleBoxes =
      this.root.querySelector<HTMLButtonElement>("#pgToggleBoxes");
    toggleBoxes?.addEventListener("click", () => {
      const pane = this.root.querySelector(".pg-pdf-pane");
      const visible = pane?.classList.toggle("show-boxes") || false;
      toggleBoxes.classList.toggle("is-active", visible);
      toggleBoxes.setAttribute("aria-pressed", String(visible));
      toggleBoxes.title = visible ? "隐藏 PDF 高亮框" : "显示 PDF 高亮框";
      toggleBoxes.setAttribute(
        "aria-label",
        visible ? "隐藏 PDF 高亮框" : "显示 PDF 高亮框",
      );
    });
    this.root.querySelector("#pgSearch")?.addEventListener("click", () => {
      this.openSearch();
    });
    this.root.querySelector("#pgFocusSearch")?.addEventListener("click", () => {
      this.openSearch();
    });
    this.root.querySelector("#pgFocus")?.addEventListener("click", () => {
      this.toggleFocus();
    });
    this.root.querySelector("#pgExitFocus")?.addEventListener("click", () => {
      this.toggleFocus(false);
    });
    this.root.querySelector("#pgSearchClose")?.addEventListener("click", () => {
      this.closeSearch();
    });
    this.root.querySelector("#pgSearchPrev")?.addEventListener("click", () => {
      this.stepSearch(-1);
    });
    this.root.querySelector("#pgSearchNext")?.addEventListener("click", () => {
      this.stepSearch(1);
    });
    this.root
      .querySelector("#pgSearchInput")
      ?.addEventListener("input", () => this.runSearch());
    this.root
      .querySelector<HTMLInputElement>("#pgSearchInput")
      ?.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          this.stepSearch(e.shiftKey ? -1 : 1);
        } else if (e.key === "Escape") {
          e.preventDefault();
          this.closeSearch();
        }
      });
    this.keydownHandler = (e) => this.onGlobalKeydown(e);
    window.addEventListener("keydown", this.keydownHandler);

    this.root.querySelector("#pgTranslate")?.addEventListener("click", () => {
      hooks.onTranslate?.();
    });
    this.root.querySelector("#pgSettings")?.addEventListener("click", () => {
      hooks.onSettings?.();
    });
    this.root.querySelector("#pgPdfRetry")?.addEventListener("click", () => {
      if (this.lastPdfSource)
        void this.loadPdf(this.lastPdfSource).catch(() => {});
    });

    for (const btn of this.root.querySelectorAll<HTMLButtonElement>(
      "[data-pane-btn]",
    )) {
      btn.addEventListener("click", () => {
        this.setPane(btn.dataset.paneBtn === "pdf" ? "pdf" : "text");
      });
    }

    const splitter = this.root.querySelector("#pgSplitter") as HTMLElement;
    const pdfPane = this.root.querySelector("#pgPdfPane") as HTMLElement;
    this.bindSplitter(splitter, pdfPane);
  }

  /* ---------------- focus mode ---------------- */

  private toggleFocus(force?: boolean): void {
    const next = force ?? !this.focusMode;
    if (next === this.focusMode) return;
    this.focusMode = next;
    this.root.classList.toggle("is-focus", next);
    const button = this.root.querySelector<HTMLButtonElement>("#pgFocus");
    const bar = this.root.querySelector<HTMLElement>("#pgFocusBar");
    button?.classList.toggle("is-active", next);
    button?.setAttribute("aria-pressed", String(next));
    button?.setAttribute("aria-label", next ? "退出专注模式" : "专注模式");
    if (bar) bar.hidden = !next;
    if (next) this.closeSearch();
    else requestAnimationFrame(() => this.scheduleFit());
  }

  private onGlobalKeydown(e: KeyboardEvent): void {
    const target = e.target;
    const typing =
      target instanceof HTMLElement &&
      (target.matches("input, textarea, select") || target.isContentEditable);
    if (e.key === "Escape") {
      if (this.searchOpen) this.closeSearch();
      else if (this.focusMode) this.toggleFocus(false);
      return;
    }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "/") {
      e.preventDefault();
      this.openSearch();
    } else if (e.key.toLowerCase() === "f") {
      e.preventDefault();
      this.toggleFocus();
    }
  }

  /* ---------------- in-paper search ---------------- */

  private openSearch(): void {
    this.searchOpen = true;
    const panel = this.root.querySelector<HTMLElement>("#pgSearchPanel");
    const input = this.root.querySelector<HTMLInputElement>("#pgSearchInput");
    if (panel) panel.hidden = false;
    this.root.classList.add("search-open");
    input?.focus();
    input?.select();
    if (this.searchQuery) this.runSearch();
  }

  private closeSearch(): void {
    this.searchOpen = false;
    const panel = this.root.querySelector<HTMLElement>("#pgSearchPanel");
    if (panel) panel.hidden = true;
    this.root.classList.remove("search-open");
  }

  private runSearch(): void {
    const input = this.root.querySelector<HTMLInputElement>("#pgSearchInput");
    const query = (input?.value || "").trim();
    this.searchQuery = query;
    this.searchResults = [];
    this.searchIndex = -1;
    if (query) {
      const needle = query.toLocaleLowerCase();
      for (const [id, rec] of this.byId) {
        const text = (rec.el?.textContent || plainText(rec.block.html))
          .replace(/\s+/g, " ")
          .trim();
        if (!text) continue;
        const index = text.toLocaleLowerCase().indexOf(needle);
        if (index < 0) continue;
        const start = Math.max(0, index - 42);
        const end = Math.min(text.length, index + query.length + 72);
        this.searchResults.push({
          id,
          page: rec.block.page,
          text,
          snippet: text.slice(start, end),
          matchStart: index - start,
          matchLength: query.length,
        });
      }
      if (this.searchResults.length) this.searchIndex = 0;
    }
    this.renderSearchResults();
    if (this.searchIndex >= 0) this.gotoSearchResult(this.searchIndex, false);
  }

  private renderSearchResults(): void {
    const count = this.root.querySelector<HTMLElement>("#pgSearchCount");
    const list = this.root.querySelector<HTMLElement>("#pgSearchResults");
    if (count)
      count.textContent = this.searchResults.length
        ? `${this.searchIndex + 1}/${this.searchResults.length}`
        : "0/0";
    if (!list) return;
    list.replaceChildren();
    if (!this.searchQuery) return;
    if (!this.searchResults.length) {
      const empty = document.createElement("div");
      empty.className = "pg-search-empty";
      empty.textContent = "没有匹配结果";
      list.append(empty);
      return;
    }
    this.searchResults.forEach((result, index) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = `pg-search-result${index === this.searchIndex ? " current" : ""}`;
      const page = document.createElement("span");
      page.className = "pg-search-page";
      page.textContent = `P${result.page + 1}`;
      const snippet = document.createElement("span");
      snippet.className = "pg-search-snippet";
      snippet.append(
        document.createTextNode(result.snippet.slice(0, result.matchStart)),
      );
      const mark = document.createElement("mark");
      mark.textContent = result.snippet.slice(
        result.matchStart,
        result.matchStart + result.matchLength,
      );
      snippet.append(mark);
      snippet.append(
        document.createTextNode(
          result.snippet.slice(result.matchStart + result.matchLength),
        ),
      );
      item.append(page, snippet);
      item.addEventListener("click", () => {
        this.searchIndex = index;
        this.renderSearchResults();
        this.gotoSearchResult(index, true);
      });
      list.append(item);
    });
  }

  private stepSearch(direction: number): void {
    if (!this.searchResults.length) return;
    this.searchIndex =
      (this.searchIndex + direction + this.searchResults.length) %
      this.searchResults.length;
    this.renderSearchResults();
    this.gotoSearchResult(this.searchIndex, true);
  }

  private gotoSearchResult(index: number, scroll: boolean): void {
    const result = this.searchResults[index];
    if (!result) return;
    this.pinnedId = result.id;
    this.activeId = result.id;
    this.paint();
    if (!scroll) return;
    this.scrollPanelToBlock(result.id);
    if (!this.focusMode) this.scrollPdfToBlock(result.id);
  }

  /** Single-column phones switch panes from the segment above the workspace. */
  private setPane(pane: Pane) {
    if (this.root.dataset.pane !== pane) {
      // display:none resets a pane's scroll offset in Chrome and Safari, so
      // read both offsets first and put them back after the switch.
      const content = this.root.querySelector(
        "#pgContentScroll",
      ) as HTMLElement | null;
      const pdf = this.root.querySelector("#pgPdfScroll") as HTMLElement | null;
      const textOffset = content?.scrollTop ?? 0;
      const pdfOffset = pdf?.scrollTop ?? 0;

      this.root.dataset.pane = pane;
      for (const btn of this.root.querySelectorAll<HTMLButtonElement>(
        "[data-pane-btn]",
      )) {
        btn.setAttribute("aria-pressed", String(btn.dataset.paneBtn === pane));
      }

      requestAnimationFrame(() => {
        if (pane === "pdf" && this.fitMode) this.fitWidth();
        if (content && textOffset) content.scrollTop = textOffset;
        if (pdf && pdfOffset) pdf.scrollTop = pdfOffset;
      });
      return;
    }

    for (const btn of this.root.querySelectorAll<HTMLButtonElement>(
      "[data-pane-btn]",
    )) {
      btn.setAttribute("aria-pressed", String(btn.dataset.paneBtn === pane));
    }
  }

  private bindSplitter(splitter: HTMLElement, pdfPane: HTMLElement) {
    let dragging = false;
    splitter.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      dragging = true;
      e.preventDefault();
      splitter.classList.add("dragging");
      document.body.style.cursor = "col-resize";
    });
    window.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const shell = splitter.parentElement;
      if (!shell) return;
      const rect = shell.getBoundingClientRect();
      const pct = ((e.clientX - rect.left) / rect.width) * 100;
      pdfPane.style.flexBasis = `${Math.min(80, Math.max(26, pct))}%`;
      // Dragging the divider is a layout operation, not a zoom operation.
      // Always refit so a previously zoomed-in PDF cannot leave a large blank
      // strip beside the page.
      this.fitMode = true;
      this.scheduleFit();
    });
    window.addEventListener("pointerup", () => {
      if (!dragging) return;
      dragging = false;
      splitter.classList.remove("dragging");
      document.body.style.cursor = "";
      this.scheduleFit();
    });

    // Keyboard: the separator is focusable, ← → nudge the split by 24px.
    splitter.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const shell = splitter.parentElement;
      if (!shell) return;
      e.preventDefault();
      const total = shell.getBoundingClientRect().width || 1;
      const current = pdfPane.getBoundingClientRect().width;
      const step = e.key === "ArrowRight" ? 24 : -24;
      const pct = ((current + step) / total) * 100;
      pdfPane.style.flexBasis = `${Math.min(80, Math.max(26, pct))}%`;
      this.fitMode = true;
      this.scheduleFit();
    });

    // Below 1024 the splitter is hidden and the panes are fixed halves, so a
    // remembered inline basis from a desktop drag must not win over the media rule.
    const compact = window.matchMedia("(max-width: 1023px)");
    compact.addEventListener("change", () => {
      if (compact.matches) pdfPane.style.flexBasis = "";
    });
  }

  /* ---------------- PDF ---------------- */

  async loadPdf(source: ArrayBuffer | string) {
    this.lastPdfSource =
      source instanceof ArrayBuffer ? source.slice(0) : source;
    this.pdfReady = false;
    this.root.dataset.pdfState = "loading";
    this.setPdfStatus("loading", "正在加载 PDF…");
    const pdfjsLib = (window as any).pdfjsLib;
    if (!pdfjsLib) {
      const error = new Error("pdf.js 未加载");
      this.showPdfError(error.message);
      throw error;
    }
    const workerUrl =
      this.data.pdfWorkerUrl || (window as any).__PAPERGO_PDF_WORKER__;
    if (workerUrl) pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
    try {
      const task = pdfjsLib.getDocument(
        source instanceof ArrayBuffer
          ? // pdf.js transfers the buffer to its worker. Keep our own copy so
            // the retry button can reuse it after a failed render.
            { data: new Uint8Array(source.slice(0)) }
          : { url: source },
      );
      this.pdfDoc = await task.promise;
      this.setPdfStatus("loading", "正在渲染 PDF…");
      // Page geometry comes from MinerU's layout.json; it is authoritative for
      // the bbox overlay even before a pdf.js page object is attached.
      await Promise.all(
        this.pages.map(async (p, i) => {
          try {
            p.pdfPage = await this.pdfDoc.getPage(i + 1);
          } catch {
            p.pdfPage = null;
          }
        }),
      );
      this.fitMode = true;
      this.fitWidth();
      // Paint the first visible page immediately instead of waiting for the
      // observer; this avoids an apparently blank pane on slow devices.
      await this.renderPage(0);
    } catch (e) {
      this.showPdfError((e as Error).message || "PDF 加载失败");
      throw e;
    }
  }

  private setPdfStatus(
    state: "loading" | "ready" | "error",
    message: string,
  ): void {
    this.root.dataset.pdfState = state;
    const status = this.root.querySelector(
      "#pgPdfStatus",
    ) as HTMLElement | null;
    if (!status) return;
    status.hidden = state === "ready";
    const text = status.querySelector(
      ".pg-pdf-status-text",
    ) as HTMLElement | null;
    const spinner = status.querySelector(
      ".pg-pdf-spinner",
    ) as HTMLElement | null;
    const retry = status.querySelector("#pgPdfRetry") as HTMLElement | null;
    if (text) text.textContent = message;
    if (spinner) spinner.hidden = state !== "loading";
    if (retry) retry.hidden = state !== "error";
  }

  public showPdfError(message: string): void {
    this.setPdfStatus("error", `PDF 加载失败：${message}`);
  }

  private markPdfReady(): void {
    if (this.pdfReady) return;
    this.pdfReady = true;
    this.setPdfStatus("ready", "");
  }

  private buildPages() {
    const scroll = this.root.querySelector("#pgPdfScroll") as HTMLElement;
    scroll.replaceChildren();
    this.pages = [];
    for (let i = 0; i < this.data.numPages; i++) {
      const [pw, ph] = this.data.pageSizes[i] || [612, 792];
      const page = document.createElement("div");
      page.className = "pg-page is-loading";
      page.dataset.page = String(i);

      const badge = document.createElement("div");
      badge.className = "pg-page-badge";
      badge.textContent = `第 ${i + 1} 页`;
      page.append(badge);

      const canvas = document.createElement("canvas");
      page.append(canvas);

      const overlay = document.createElement("div");
      overlay.className = "pg-overlay";
      page.append(overlay);

      scroll.append(page);
      this.pages.push({
        el: page,
        canvas,
        overlay,
        rect: { width: pw, height: ph },
        viewport: null,
        pdfPage: null,
        rendered: false,
        task: null,
      });
    }
    this.layoutPages();
  }

  /** Refit only while the reader is in "fit width" mode. */
  private scheduleFit() {
    if (!this.fitMode) return;
    cancelAnimationFrame(this.fitRaf);
    this.fitRaf = requestAnimationFrame(() => {
      if (this.fitMode) this.fitWidth();
    });
  }

  private fitWidth() {
    const scroll = this.root.querySelector("#pgPdfScroll") as HTMLElement;
    const pane = this.root.querySelector("#pgPdfPane") as HTMLElement;
    // Hidden panes (phones showing the text view) report 0 — wait for a switch.
    if (!pane.clientWidth) return;
    const cs = getComputedStyle(scroll);
    const pad =
      (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const avail = Math.max(200, scroll.clientWidth - pad);
    const first = this.data.pageSizes[0] || [612, 792];
    this.fitMode = true;
    this.applyScale(avail / first[0]);
  }

  private zoom(factor: number) {
    this.fitMode = false;
    this.applyScale(this.scale * factor);
  }

  private applyScale(scale: number) {
    this.scale = Math.min(6, Math.max(0.2, scale));
    const label = this.root.querySelector("#pgZoomLabel");
    if (label) label.textContent = `${Math.round(this.scale * 100)}%`;
    this.layoutPages();
  }

  private layoutPages() {
    for (const p of this.pages) {
      const vp = p.pdfPage
        ? p.pdfPage.getViewport({ scale: this.scale })
        : syntheticViewport(p.rect.width, p.rect.height, this.scale);
      p.viewport = vp;
      const w = Math.floor(vp.width);
      const h = Math.floor(vp.height);
      p.el.style.width = `${w}px`;
      p.el.style.height = `${h}px`;
      p.canvas.style.width = `${w}px`;
      p.canvas.style.height = `${h}px`;
      p.rendered = false;
      this.positionOverlays(p);
    }
    this.observePages();
    if (this.pdfDoc) void this.renderPage(0);
  }

  private observePages() {
    this.observer?.disconnect();
    const root = this.root.querySelector("#pgPdfPane") as HTMLElement;
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          if (!en.isIntersecting) continue;
          const i = Number((en.target as HTMLElement).dataset.page);
          void this.renderPage(i);
        }
      },
      { root, rootMargin: "800px 0px", threshold: 0 },
    );
    for (const p of this.pages) this.observer.observe(p.el);
  }

  private async renderPage(index: number) {
    const p = this.pages[index];
    if (!p || !p.pdfPage || p.rendered) return;
    p.rendered = true;
    const vp = p.pdfPage.getViewport({ scale: this.scale });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    p.canvas.width = Math.floor(vp.width * dpr);
    p.canvas.height = Math.floor(vp.height * dpr);
    const ctx = p.canvas.getContext("2d");
    if (!ctx) return;
    try {
      p.task?.cancel();
      p.task = p.pdfPage.render({
        canvasContext: ctx,
        viewport: vp,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      });
      await p.task.promise;
      p.el.classList.remove("is-loading");
      this.markPdfReady();
    } catch {
      p.rendered = false;
    }
  }

  /* ---------------- overlays ---------------- */

  private positionOverlays(p: PageState) {
    p.overlay.replaceChildren();
    const blocks = this.blocksByPage.get(Number(p.el.dataset.page)) || [];
    const vp = p.viewport;
    if (!vp) return;
    for (const b of blocks) {
      const r = this.bboxToCss(b.bbox, p.rect.width, p.rect.height, vp);
      if (!r || r.width <= 0 || r.height <= 0) continue;
      const box = document.createElement("div");
      box.className = "pg-box";
      box.dataset.id = String(b.id);
      box.dataset.type = b.type;
      box.style.left = `${r.left}px`;
      box.style.top = `${r.top}px`;
      box.style.width = `${r.width}px`;
      box.style.height = `${r.height}px`;
      box.addEventListener("mouseenter", () => this.setActive(b.id));
      box.addEventListener("mouseleave", () => this.setActive(null));
      box.addEventListener("click", (e) => {
        e.stopPropagation();
        this.pin(b.id, { scrollPdf: false });
      });
      p.overlay.append(box);
      const rec = this.byId.get(b.id);
      if (rec) rec.box = box;
    }
    this.paint();
  }

  private bboxToCss(
    bbox: number[],
    pageW: number,
    pageH: number,
    viewport: any,
  ) {
    if (!bbox || bbox.length !== 4) return null;
    const [x0, y0, x1, y1] = bbox;
    const left = (x0 / 1000) * pageW;
    const right = (x1 / 1000) * pageW;
    const top = (y0 / 1000) * pageH;
    const bottom = (y1 / 1000) * pageH;
    // pdf.js viewport space is y-down; MinerU bbox is y-down over a page-sized
    // box, so convert through the page's own height first.
    let r: number[];
    try {
      r = viewport.convertToViewportRectangle([
        left,
        pageH - bottom,
        right,
        pageH - top,
      ]);
    } catch {
      return null;
    }
    const vx0 = Math.min(r[0], r[2]);
    const vy0 = Math.min(r[1], r[3]);
    return {
      left: vx0,
      top: vy0,
      width: Math.abs(r[2] - r[0]),
      height: Math.abs(r[3] - r[1]),
    };
  }

  /* ---------------- content ---------------- */

  private renderBlocks() {
    const body = this.root.querySelector("#pgContentBody") as HTMLElement;
    body.replaceChildren();
    for (const b of this.data.blocks) {
      const textOnly = (b.html || "").replace(/<[^>]+>/g, "").trim();
      const isMedia = ["image", "chart", "table", "code"].includes(b.type);
      // MinerU emits empty text fragments for merged paragraphs; those have a
      // bbox and must stay in the index (as merge partners) but need no element.
      if (!isMedia && b.type === "text" && !textOnly) {
        const rec = this.byId.get(b.id);
        if (rec) rec.el = null;
        continue;
      }
      const el = document.createElement("div");
      el.className = `pg-block pg-block-${b.type}`;
      el.dataset.id = String(b.id);
      el.dataset.page = String(b.page);
      el.dataset.type = b.type;
      el.setAttribute("aria-label", TYPE_LABELS[b.type] || b.type);
      el.innerHTML = sanitize(b.html);
      el.addEventListener("mouseenter", () => this.setActive(b.id));
      el.addEventListener("mouseleave", () => this.setActive(null));
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        this.pin(b.id, { scrollPdf: true });
      });
      body.append(el);
      const rec = this.byId.get(b.id);
      if (rec) rec.el = el;
    }
    this.renderMath(body);
    this.paint();
  }

  private renderMath(root: HTMLElement) {
    const fn = (window as any).renderMathInElement;
    if (typeof fn !== "function") return;
    try {
      fn(root, {
        delimiters: [
          { left: "$$", right: "$$", display: true },
          { left: "$", right: "$", display: false },
        ],
        throwOnError: false,
      });
    } catch {
      /* malformed math must not break the reader */
    }
  }

  /* ---------------- interaction ---------------- */

  private setActive(id: number | null) {
    this.activeId = id;
    this.paint();
  }

  /** Click = pin; clicking the pinned block again unpins. */
  pin(id: number | null, opts: { scrollPdf: boolean }) {
    if (id !== null && this.pinnedId === id) {
      this.pinnedId = null;
      this.activeId = null;
      this.paint();
      return;
    }
    this.pinnedId = id;
    this.activeId = id;
    this.paint();
    if (id !== null) {
      if (opts.scrollPdf) this.scrollPdfToBlock(id);
      else this.scrollPanelToBlock(id);
    }
  }

  private paint() {
    const primary = this.activeId ?? this.pinnedId;
    const partners = new Set<number>(
      primary !== null ? this.mergeByBlock.get(primary) || [] : [],
    );
    for (const [id, rec] of this.byId) {
      const isPrimary = id === primary;
      const isPartner = partners.has(id);
      for (const node of [rec.el, rec.box]) {
        if (!node) continue;
        node.classList.toggle("active", isPrimary);
        node.classList.toggle("pinned", isPrimary && id === this.pinnedId);
        node.classList.toggle("merge-partner", !isPrimary && isPartner);
      }
    }
  }

  private scrollPdfToBlock(id: number) {
    const rec = this.byId.get(id);
    const box =
      rec?.box ||
      (this.mergeByBlock.get(id) || [])
        .map((x) => this.byId.get(x)?.box)
        .find(Boolean);
    if (!box) {
      const page = rec?.block.page;
      if (page != null)
        this.pages[page]?.el.scrollIntoView({
          block: "start",
          behavior: "auto",
        });
      return;
    }
    box.scrollIntoView({ block: "center", behavior: "auto" });
  }

  private scrollPanelToBlock(id: number) {
    const rec = this.byId.get(id);
    const el =
      rec?.el ||
      (this.mergeByBlock.get(id) || [])
        .map((x) => this.byId.get(x)?.el)
        .find(Boolean);
    el?.scrollIntoView({
      block: "center",
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  }

  /* ---------------- automatic vision repair ---------------- */

  findProblemBlocks(): ProblemBlock[] {
    const problems: ProblemBlock[] = [];
    for (const [id, rec] of this.byId) {
      const text = plainText(rec.block.html);
      if (!text) continue;
      if (rec.block.type.includes("equation")) {
        const hasKatex = !!rec.el?.querySelector(".katex");
        const looksLikeLatex = /\\[a-zA-Z]+/.test(text);
        if (!hasKatex && looksLikeLatex)
          problems.push({ id, kind: "equation", original: text });
      } else if (text.includes("\uFFFD")) {
        problems.push({ id, kind: "text", original: text });
      }
    }
    return problems;
  }

  async captureBlockImage(id: number): Promise<string> {
    const rec = this.byId.get(id);
    const pageIndex = rec?.block.page;
    const page = pageIndex == null ? null : this.pages[pageIndex];
    if (!rec || !page?.pdfPage || !rec.block.bbox)
      throw new Error("无法定位问题块");
    const source = await this.getSourcePageCanvas(pageIndex!);
    const viewport = page.pdfPage.getViewport({ scale: 2 });
    const [x0, y0, x1, y1] = rec.block.bbox;
    const pageW = page.rect.width;
    const pageH = page.rect.height;
    const rect = viewport.convertToViewportRectangle([
      (x0 / 1000) * pageW,
      pageH - (y1 / 1000) * pageH,
      (x1 / 1000) * pageW,
      pageH - (y0 / 1000) * pageH,
    ]);
    const left = Math.min(rect[0], rect[2]);
    const top = Math.min(rect[1], rect[3]);
    const width = Math.abs(rect[2] - rect[0]);
    const height = Math.abs(rect[3] - rect[1]);
    const pad = 14;
    const sx = Math.max(0, left - pad);
    const sy = Math.max(0, top - pad);
    const sw = Math.min(source.width - sx, width + pad * 2);
    const sh = Math.min(source.height - sy, height + pad * 2);
    if (sw <= 0 || sh <= 0) throw new Error("问题块截图区域为空");
    const crop = document.createElement("canvas");
    crop.width = Math.max(1, Math.floor(sw));
    crop.height = Math.max(1, Math.floor(sh));
    const ctx = crop.getContext("2d");
    if (!ctx) throw new Error("无法创建截图");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, crop.width, crop.height);
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, crop.width, crop.height);
    return crop.toDataURL("image/png");
  }

  applyRepair(record: {
    blockId: number;
    kind: "text" | "equation";
    content: string;
    originalHash?: string;
  }): boolean {
    const rec = this.byId.get(record.blockId);
    if (!rec?.el) return false;
    const original = plainText(rec.block.html);
    if (
      record.originalHash &&
      record.originalHash !== repairOriginalHash(original)
    )
      return false;
    const content = String(record.content || "").trim();
    if (!content || content.includes("\uFFFD")) return false;

    let html: string;
    if (record.kind === "equation") {
      const math = content
        .trim()
        .replace(/^\$\$?/, "")
        .replace(/\$\$?$/, "")
        .trim();
      try {
        (window as any).katex.renderToString(math, {
          displayMode: true,
          throwOnError: true,
        });
      } catch {
        return false;
      }
      html = `<div class="equation">$$${escapeHtml(math)}$$</div>`;
    } else {
      const doc = new DOMParser().parseFromString(rec.block.html, "text/html");
      const first = doc.body.firstElementChild as HTMLElement | null;
      if (first) {
        first.textContent = content;
        html = first.outerHTML;
      } else {
        html = `<p>${escapeHtml(content)}</p>`;
      }
    }

    rec.block.html = html;
    rec.el.innerHTML = sanitize(html);
    this.renderMath(rec.el);
    if (this.searchOpen && this.searchQuery) this.runSearch();
    return true;
  }

  private async getSourcePageCanvas(
    pageIndex: number,
  ): Promise<HTMLCanvasElement> {
    const cached = this.sourcePageCanvases.get(pageIndex);
    if (cached) return cached;
    const page = this.pages[pageIndex];
    if (!page?.pdfPage) throw new Error("PDF 页面尚未加载");
    const viewport = page.pdfPage.getViewport({ scale: 2 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法渲染 PDF 截图");
    await page.pdfPage.render({ canvasContext: ctx, viewport }).promise;
    this.sourcePageCanvases.set(pageIndex, canvas);
    return canvas;
  }

  /** Translation progress lives only in the toolbar; it never shifts content. */
  setTranslating(
    active: boolean,
    detail = "正在准备翻译…",
    progress?: { done: number; total: number },
  ): void {
    this.translating = active;
    const button = this.root.querySelector(
      "#pgTranslate",
    ) as HTMLButtonElement | null;
    const label = this.root.querySelector(
      "#pgTranslateLabel",
    ) as HTMLElement | null;
    if (button) {
      button.disabled = active;
      button.classList.toggle("is-busy", active);
      button.setAttribute("aria-busy", String(active));
      button.title = active
        ? detail
        : this.translationMode === "translated"
          ? "切回原文"
          : "AI 翻译";
    }
    if (label) {
      label.textContent = active
        ? progress?.total
          ? `译 ${progress.done}/${progress.total}`
          : "译…"
        : this.translationMode === "translated"
          ? "原"
          : "译";
    }
    const paneButton = this.root.querySelector<HTMLButtonElement>(
      '[data-pane-btn="text"]',
    );
    if (paneButton)
      paneButton.textContent =
        this.translationMode === "translated" ? "译文" : "正文";
  }

  setTranslationView(translated: boolean): void {
    this.translationMode = translated ? "translated" : "original";
    this.setTranslating(false);
  }

  /** Exposed for the translation layer: replace one block's HTML in place. */
  replaceBlockHtml(id: number, html: string) {
    const rec = this.byId.get(id);
    if (!rec?.el) return;
    rec.el.innerHTML = sanitize(html);
    this.renderMath(rec.el);
    if (this.searchOpen && this.searchQuery) this.runSearch();
  }

  destroy(): void {
    if (this.keydownHandler)
      window.removeEventListener("keydown", this.keydownHandler);
    this.keydownHandler = null;
    this.observer?.disconnect();
  }

  getBlockHtml(id: number): string {
    return this.byId.get(id)?.block.html || "";
  }
}

function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function repairOriginalHash(original: string): string {
  let hash = 2166136261;
  const text = String(original || "");
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function plainText(html: string): string {
  return String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function syntheticViewport(pageW: number, pageH: number, scale: number) {
  const transform = [scale, 0, 0, -scale, 0, pageH * scale];
  return {
    width: pageW * scale,
    height: pageH * scale,
    transform,
    convertToViewportRectangle(rect: number[]) {
      const [a, b, c, d, e, f] = transform;
      const [x1, y1, x2, y2] = rect;
      const vx1 = a * x1 + c * y1 + e;
      const vy1 = b * x1 + d * y1 + f;
      const vx2 = a * x2 + c * y2 + e;
      const vy2 = b * x2 + d * y2 + f;
      return [vx1, vy1, vx2, vy2];
    },
  };
}

/** Sanitize with the page's DOMPurify when available (KaTeX SVG included). */
function sanitize(html: string): string {
  const purify = (window as any).DOMPurify;
  if (!purify) return html;
  return purify.sanitize(html, {
    ADD_TAGS: [
      "math",
      "mi",
      "mo",
      "mn",
      "msup",
      "msub",
      "mfrac",
      "mrow",
      "mover",
      "munder",
      "msqrt",
      "mtable",
      "mtr",
      "mtd",
      "mtext",
      "semantics",
      "annotation",
    ],
    ADD_ATTR: ["xmlns", "display", "src", "loading", "alt", "class", "style"],
    ALLOW_UNKNOWN_PROTOCOLS: true,
  });
}
