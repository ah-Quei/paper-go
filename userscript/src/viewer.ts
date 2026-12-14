/**
 * PDF ↔ content viewer for the userscript build.
 *
 * This is the "standalone dual-pane" layout that the Zotero plugin deliberately
 * dropped in favour of the native reader — but in a browser tab there is no
 * native reader to piggyback on, so the pane has to be built here.
 *
 * Ported from the pre-refactor `addon/content/viewer.js` (removed in 1b92a28),
 * with the following changes:
 *   - no Zotero/IOUtils code paths (images arrive as blob: URLs from the zip)
 *   - pdf.js is loaded from a bundled/global `window.pdfjsLib`
 *   - merge-partner painting is kept, scroll sync is not (it fought the user)
 */

import type { PaperData, PaperBlock } from "./paper-data";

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

export class Viewer {
  private data: PaperData;
  private pages: PageState[] = [];
  private pdfDoc: any = null;
  private scale = 1.3;
  private byId = new Map<
    number,
    { block: PaperBlock; el: HTMLElement | null; box: HTMLElement | null }
  >();
  private blocksByPage = new Map<number, PaperBlock[]>();
  private mergeByBlock = new Map<number, number[]>();
  private pinnedId: number | null = null;
  private activeId: number | null = null;
  private observer: IntersectionObserver | null = null;

  constructor(root: HTMLElement, data: PaperData) {
    this.data = data;
    this.indexBlocks();
    this.buildSkeleton(root);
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

  private buildSkeleton(root: HTMLElement) {
    root.innerHTML = `
      <div class="pg-shell">
        <header class="pg-topbar">
          <div class="pg-brand">
            <span class="pg-logo">P</span>
            <span class="pg-title" id="pgTitle"></span>
          </div>
          <div class="pg-tools">
            <button class="pg-btn" id="pgZoomOut" title="缩小">−</button>
            <span class="pg-zoom" id="pgZoomLabel">130%</span>
            <button class="pg-btn" id="pgZoomIn" title="放大">+</button>
            <button class="pg-btn" id="pgFitWidth" title="适应宽度">⤢</button>
            <button class="pg-btn" id="pgToggleBoxes" title="显示/隐藏 PDF 高亮框">▣</button>
            <button class="pg-btn" id="pgTranslate" title="AI 翻译">文</button>
            <button class="pg-btn" id="pgSettings" title="设置">⚙</button>
          </div>
        </header>
        <main class="pg-workspace">
          <section class="pg-pane pg-pdf-pane" id="pgPdfPane">
            <div class="pg-pdf-scroll" id="pgPdfScroll"></div>
            <div class="pg-pdf-status" id="pgPdfStatus">正在加载 PDF…</div>
          </section>
          <div class="pg-splitter" id="pgSplitter"></div>
          <section class="pg-pane pg-content-pane">
            <div class="pg-content-scroll" id="pgContentScroll">
              <div class="pg-content-body" id="pgContentBody"></div>
            </div>
          </section>
        </main>
      </div>`;

    const titleEl = root.querySelector("#pgTitle") as HTMLElement;
    titleEl.textContent = this.data.title || "未命名论文";

    this.bindControls(root);
    this.buildPages();
    this.renderBlocks(root);
  }

  private bindControls(root: HTMLElement) {
    root
      .querySelector("#pgZoomIn")
      ?.addEventListener("click", () => this.setScale(this.scale * 1.15));
    root
      .querySelector("#pgZoomOut")
      ?.addEventListener("click", () => this.setScale(this.scale / 1.15));
    root
      .querySelector("#pgFitWidth")
      ?.addEventListener("click", () => this.fitWidth());
    root.querySelector("#pgToggleBoxes")?.addEventListener("click", () => {
      root.querySelector(".pg-pdf-pane")?.classList.toggle("show-boxes");
    });
    const splitter = root.querySelector("#pgSplitter") as HTMLElement;
    const pdfPane = root.querySelector("#pgPdfPane") as HTMLElement;
    this.bindSplitter(splitter, pdfPane);
  }

  private bindSplitter(splitter: HTMLElement, pdfPane: HTMLElement) {
    let dragging = false;
    splitter.addEventListener("mousedown", (e) => {
      dragging = true;
      e.preventDefault();
      splitter.classList.add("dragging");
      document.body.style.cursor = "col-resize";
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const shell = splitter.parentElement!;
      const rect = shell.getBoundingClientRect();
      const pct = ((e.clientX - rect.left) / rect.width) * 100;
      pdfPane.style.flexBasis = `${Math.min(85, Math.max(20, pct))}%`;
    });
    window.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      splitter.classList.remove("dragging");
      document.body.style.cursor = "";
      this.relayout();
    });
  }

  /* ---------------- PDF ---------------- */

  async loadPdf(source: ArrayBuffer | string) {
    const pdfjsLib = (window as any).pdfjsLib;
    if (!pdfjsLib) throw new Error("pdf.js 未加载");
    // Never clobber a worker URL the host page already set (the demo page does,
    // and in the userscript it comes from @resource → blob URL).
    const workerUrl =
      this.data.pdfWorkerUrl || (window as any).__PAPERGO_PDF_WORKER__;
    if (workerUrl) pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
    const task = pdfjsLib.getDocument(
      source instanceof ArrayBuffer
        ? { data: new Uint8Array(source) }
        : { url: source },
    );
    this.pdfDoc = await task.promise;
    // Page geometry comes from MinerU's layout.json; it is authoritative for the
    // bbox overlay even before a pdf.js page object is attached.
    await Promise.all(
      this.pages.map(async (p, i) => {
        try {
          p.pdfPage = await this.pdfDoc.getPage(i + 1);
        } catch {
          p.pdfPage = null;
        }
      }),
    );
    this.fitWidth();
    const status = document.querySelector("#pgPdfStatus") as HTMLElement | null;
    if (status) status.style.display = "none";
  }

  private buildPages() {
    const scroll = document.querySelector("#pgPdfScroll") as HTMLElement;
    scroll.replaceChildren();
    this.pages = [];
    for (let i = 0; i < this.data.numPages; i++) {
      const [pw, ph] = this.data.pageSizes[i] || [612, 792];
      const page = document.createElement("div");
      page.className = "pg-page";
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

  private fitWidth() {
    const pane = document.querySelector("#pgPdfPane") as HTMLElement;
    const first = this.data.pageSizes[0] || [612, 792];
    const avail = Math.max(240, pane.clientWidth - 48);
    this.setScale(avail / first[0]);
  }

  private setScale(scale: number) {
    this.scale = Math.min(6, Math.max(0.2, scale));
    const label = document.querySelector("#pgZoomLabel");
    if (label) label.textContent = `${Math.round(this.scale * 100)}%`;
    this.layoutPages();
  }

  private relayout() {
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
  }

  private observePages() {
    this.observer?.disconnect();
    const root = document.querySelector("#pgPdfPane") as HTMLElement;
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
      box.addEventListener("mouseenter", () => this.setActive(b.id, "hover"));
      box.addEventListener("mouseleave", () => this.setActive(null, "hover"));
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

  private renderBlocks(root: HTMLElement) {
    const body = root.querySelector("#pgContentBody") as HTMLElement;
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
      el.title = TYPE_LABELS[b.type] || b.type;
      el.innerHTML = sanitize(b.html);
      el.addEventListener("mouseenter", () => this.setActive(b.id, "hover"));
      el.addEventListener("mouseleave", () => this.setActive(null, "hover"));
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
      /* malformed math must not break the panel */
    }
  }

  /* ---------------- interaction ---------------- */

  private setActive(id: number | null, source: "hover" | "content" | "pdf") {
    void source;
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
          behavior: "instant" as any,
        });
      return;
    }
    box.scrollIntoView({ block: "center", behavior: "instant" as any });
  }

  private scrollPanelToBlock(id: number) {
    const rec = this.byId.get(id);
    const el =
      rec?.el ||
      (this.mergeByBlock.get(id) || [])
        .map((x) => this.byId.get(x)?.el)
        .find(Boolean);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  /** Exposed for the translation layer: replace one block's HTML in place. */
  replaceBlockHtml(id: number, html: string) {
    const rec = this.byId.get(id);
    if (!rec?.el) return;
    rec.el.innerHTML = sanitize(html);
    this.renderMath(rec.el);
  }

  getBlockHtml(id: number): string {
    return this.byId.get(id)?.block.html || "";
  }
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
