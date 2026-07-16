/* ============================================================
   MinerU-style PDF <-> Content viewer
   Left:  original PDF rendered with pdf.js, with bbox overlays
   Right: extracted content blocks (reading order)
   Hover/click either side to highlight & sync the other.
   ============================================================ */

/* pdf.js worker — bundled locally. Resolve relative to this document so
   it works both in Zotero (chrome://) and a plain http server. */
const PDF_WORKER = new URL("lib/pdf.worker.min.js", document.baseURI).href;

const TYPE_LABELS = {
  title: "Title",
  text: "Text",
  image: "Image",
  chart: "Chart",
  table: "Table",
  code: "Code",
  header: "Header",
  page_footnote: "Footnote",
  ref_text: "Reference",
};

const state = {
  data: null,
  pdfDoc: null,
  scale: 1.3,
  pages: [], // {el, canvas, overlay, pageW, pageH, viewport, rendered, task}
  blocks: [], // {el, box, ...block}
  byId: new Map(), // id -> {block, el, box}
  blocksByPage: new Map(),
  activeId: null,
  pinnedId: null,
  currentThumb: -1,
  mergeByBlock: new Map(), // blockId -> list of partner blockIds it merges with
};

/* ---------- helpers ---------- */
const $ = (s) => document.querySelector(s);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* Set HTML content safely: sanitize with DOMPurify, then attach via DOMParser
   (avoids assigning innerHTML directly). */
function setHTML(el, html) {
  const clean = window.DOMPurify.sanitize(html);
  const doc = new DOMParser().parseFromString(clean, "text/html");
  el.replaceChildren();
  el.append(...doc.body.childNodes);
}

/* Instantly scroll an element into view (no smooth animation, so no "jump up
   then settle" artifact). `block: 'nearest'` only scrolls if it is out of view. */
function scrollInstant(el, block) {
  el.scrollIntoView({ behavior: "instant", block });
}

function onReady(cb) {
  const check = () => {
    if (
      document.readyState !== "loading" &&
      window.pdfjsLib &&
      window.renderMathInElement &&
      window.DOMPurify
    )
      cb();
    else setTimeout(check, 40);
  };
  check();
}

/* bbox (1000-space, top-left y-down) -> css px rect on the rendered viewport */
function bboxToCss(bbox, pageW, pageH, viewport) {
  const [x0, y0, x1, y1] = bbox;
  const left = (x0 / 1000) * pageW;
  const right = (x1 / 1000) * pageW;
  const top = (y0 / 1000) * pageH;
  const bottom = (y1 / 1000) * pageH;
  // pdf.js viewport expects PDF user space (bottom-left, y-up)
  const r = viewport.convertToViewportRectangle([
    left,
    pageH - bottom,
    right,
    pageH - top,
  ]);
  const vx0 = Math.min(r[0], r[2]),
    vy0 = Math.min(r[1], r[3]);
  return {
    left: vx0,
    top: vy0,
    width: Math.abs(r[2] - r[0]),
    height: Math.abs(r[3] - r[1]),
  };
}

/* ---------- init ---------- */
onReady(init);

function init() {
  console.log("[MinerU] init() called");
  state.data = window.PAPER_DATA;
  console.log("[MinerU] PAPER_DATA:", state.data);

  if (!state.data) {
    $("#contentBody").textContent = "data.js not found.";
    console.error("[MinerU] PAPER_DATA is missing!");
    return;
  }
  pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_WORKER;

  $("#paperTitle").textContent = state.data.title || "Untitled";
  $("#contentTitle").textContent = state.data.title || "Untitled";
  $("#contentMeta").textContent =
    `${state.data.numPages} pages · ${state.data.blocks.length} blocks · extracted by MinerU`;
  $("#totalPages").textContent = state.data.numPages;

  buildLegend();
  buildMergeIndex();
  renderContentPreview();
  loadPdf();
  bindControls();
  bindSplitter();
  bindTranslationControls();
  // Check if cached translation exists and auto-load it
  checkAndLoadCachedTranslation();
}

// Check for cached translation on init and auto-load if available
async function checkAndLoadCachedTranslation() {
  try {
    const config = getAIConfig();
    if (!config.apiKey) return; // No API key, skip

    const contentList = state.data.blocks || [];
    const translatableBlocks = extractTranslatableBlocks(contentList);
    const filteredBlocks = filterEmptyBlocks(translatableBlocks);
    if (filteredBlocks.length === 0) return;

    const contentHash = filteredBlocks.map((b) => b.content).join("");
    const cached = await getTranslationCache(
      contentHash,
      config.modelId,
      config.translationPrompt,
    );

    if (cached && cached.blocks && cached.blocks.length > 0) {
      console.log("[MinerU] Found cached translation on init, loading...");

      // Build mapping for replaceBlockContent
      window._filteredBlocksMap = new Map();
      window._filteredBlocksInfo = new Map();
      for (let i = 0; i < filteredBlocks.length; i++) {
        window._filteredBlocksMap.set(i, filteredBlocks[i].originalId);
        window._filteredBlocksInfo.set(i, filteredBlocks[i]);
      }

      // Store cached blocks in state
      translationState.translatedBlocks = cached.blocks;
      translationState.translatedMarkdown = cached.translatedMarkdown;
      translationState.showOriginal = true; // Start showing original

      // Show toggle button so user can switch to translation
      showToggleButton();
      showToast("已找到翻译缓存，点击切换按钮查看译文", "info");
    }
  } catch (e) {
    console.log("[MinerU] Failed to check cached translation:", e);
  }
}

/* ---------- legend ---------- */
function buildLegend() {
  const items = ["title", "text", "image", "table", "code"];
  const el = $("#legend");
  setHTML(
    el,
    items
      .map(
        (t) =>
          `<span class="legend-item"><span class="dot" style="background:var(--c-${t})"></span>${TYPE_LABELS[t]}</span>`,
      )
      .join(""),
  );
}

/* ---------- merge connections index ---------- */
function buildMergeIndex() {
  state.mergeByBlock = new Map();
  const pairs = state.data.mergePairs || [];
  for (const [a, b] of pairs) {
    if (!state.mergeByBlock.has(a)) state.mergeByBlock.set(a, []);
    if (!state.mergeByBlock.has(b)) state.mergeByBlock.set(b, []);
    state.mergeByBlock.get(a).push(b);
    state.mergeByBlock.get(b).push(a);
  }
}

/* ---------- content panel: preview mode ---------- */
function renderContentPreview() {
  const body = $("#contentBody");
  body.className = "content-body";
  body.replaceChildren();
  state.blocks = [];
  state.byId.clear();
  state.blocksByPage.clear();

  for (const b of state.data.blocks) {
    // Skip empty text blocks in the content panel (these are lines_deleted
    // continuation fragments — their text was merged into the owner block).
    // They have no visible content here, but their PDF highlight box is still
    // built (in positionOverlays) so merge partners can be tinted on the PDF.
    const isEmpty = b.type === "text" && !b.html.replace(/<[^>]+>/g, "").trim();
    let div = null;
    if (!isEmpty) {
      div = document.createElement("div");
      div.className = `block block-${b.type}`;
      div.dataset.id = b.id;
      div.dataset.page = b.page;
      div.dataset.type = b.type;
      div.dataset.blockId = b.id; // For streaming translation
      setHTML(div, b.html);
      body.append(div);
    }
    const rec = { block: b, el: div, box: null };
    state.blocks.push(rec);
    state.byId.set(b.id, rec);
    if (!state.blocksByPage.has(b.page)) state.blocksByPage.set(b.page, []);
    state.blocksByPage.get(b.page).push(rec);
  }
  renderMath(body);
  bindBlockEvents();
  void resolveImages(body);
}

/* ---------- image loading ----------
   In Zotero, the viewer runs in a chrome:// iframe. file:// images are
   blocked by security policy, so we read each image with IOUtils (available
   in the chrome-privileged context) and create a blob URL. In standalone
   browser mode (no IOUtils), fall back to URL-based src. */
const _imgBlobCache = new Map();

async function resolveImages(container) {
  const imgs = container.querySelectorAll("img");
  for (const img of imgs) {
    const rawSrc = img.getAttribute("src") || "";
    if (!rawSrc || rawSrc.startsWith("blob:") || rawSrc.startsWith("data:"))
      continue;

    // Resolve to a full file:// path.
    let fileUri;
    if (rawSrc.startsWith("file:")) {
      fileUri = rawSrc;
    } else if (rawSrc.startsWith("images/")) {
      // Markdown mode: relative images/ path → prepend dataDir
      const base = state.data.dataDir.includes("://")
        ? state.data.dataDir
        : "file://" + state.data.dataDir;
      fileUri = base + "/" + rawSrc;
    } else if (rawSrc.includes("/images/")) {
      // Preview mode: dataDir/images/xxx.jpg (dataDir is already file:// URI)
      const base = state.data.dataDir.includes("://")
        ? state.data.dataDir
        : "file://" + state.data.dataDir;
      // rawSrc already starts with dataDir name; replace it with the base
      fileUri = base + "/" + rawSrc.split("/").slice(1).join("/");
    } else {
      continue;
    }

    // Cache blob URLs to avoid re-reading the same file.
    if (_imgBlobCache.has(fileUri)) {
      img.src = _imgBlobCache.get(fileUri);
      continue;
    }

    if (typeof IOUtils !== "undefined") {
      try {
        const filePath = fileUri.replace(/^file:\/\//, "");
        const bytes = await IOUtils.read(filePath);
        const blob = new Blob([bytes], { type: "image/jpeg" });
        const url = URL.createObjectURL(blob);
        _imgBlobCache.set(fileUri, url);
        img.src = url;
      } catch (e) {
        console.warn("Failed to load image:", fileUri, e);
      }
    } else {
      // Standalone browser mode: use the URL directly.
      img.src = fileUri;
    }
  }
}

function renderMath(el) {
  if (window.renderMathInElement) {
    try {
      renderMathInElement(el, {
        delimiters: [
          { left: "$$", right: "$$", display: true },
          { left: "$", right: "$", display: false },
        ],
        throwOnError: false,
      });
    } catch (e) {
      /* ignore */
    }
  }
}

/* ---------- PDF loading & rendering ---------- */
async function loadPdf() {
  try {
    let docInit;
    if (state.data.pdfData) {
      // PDF bytes passed from Zotero chrome code — bypasses XHR which fails
      // with withCredentials errors in chrome windows/tabs.
      // Re-wrap in a Uint8Array local to this context (avoids Xray issues).
      docInit = { data: new Uint8Array(state.data.pdfData) };
    } else {
      // Standalone mode: load from URL string.
      docInit = state.data.pdfPath;
    }
    const task = pdfjsLib.getDocument(docInit);
    state.pdfDoc = await task.promise;
    buildPages();
    observePages(); // register lazy-render observer for main pages
    // attach real pdfPage objects in parallel, then fit-to-width (which sets the
    // final scale and renders the visible pages). Thumbnails are built lazily
    // afterwards so they never contend with main-page rendering for the worker.
    await attachPdfPages();
    renderThumbnails();
  } catch (e) {
    const box = $("#pdfLoading");
    box.replaceChildren();
    const d1 = document.createElement("div");
    d1.textContent = "Failed to load PDF:";
    const d2 = document.createElement("div");
    d2.style.color = "var(--text-muted)";
    d2.textContent = e.message;
    box.append(d1);
    box.append(d2);
  }
}

function buildPages() {
  const scroll = $("#pdfScroll");
  scroll.replaceChildren();
  state.pages = [];
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  for (let i = 0; i < state.data.numPages; i++) {
    const [pw, ph] = state.data.pageSizes[i];
    const page = document.createElement("div");
    page.className = "pdf-page";
    page.dataset.page = i;

    const badge = document.createElement("div");
    badge.className = "page-no-badge";
    badge.textContent = `Page ${i + 1}`;
    page.append(badge);

    const canvas = document.createElement("canvas");
    page.append(canvas);

    const overlay = document.createElement("div");
    overlay.className = "overlay-layer";
    page.append(overlay);

    scroll.append(page);

    state.pages.push({
      el: page,
      canvas,
      overlay,
      pageW: pw,
      pageH: ph,
      viewport: null,
      rendered: false,
      task: null,
      dpr,
    });
  }
  layoutPages(); // size canvases + position overlays
}

function layoutPages() {
  for (let i = 0; i < state.pages.length; i++) {
    const p = state.pages[i];
    const vp = p.pdfPage
      ? p.pdfPage.getViewport({ scale: state.scale })
      : synthViewport(p.pageW, p.pageH, state.scale);
    p.viewport = vp;
    const w = Math.floor(vp.width),
      h = Math.floor(vp.height);
    p.canvas.style.width = w + "px";
    p.canvas.style.height = h + "px";
    p.el.style.width = w + "px";
    p.el.style.height = h + "px";
    positionOverlays(i);
  }
}

/* Build a viewport-like object without the pdfPage (for early layout/sizing).
   convertToViewportRectangle needs the viewport transform; we replicate it. */
function synthViewport(pageW, pageH, scale) {
  // pdf.js default user space: origin bottom-left, y-up. Device space: top-left.
  // transform = [scale, 0, 0, -scale, 0, pageH*scale]
  const transform = [scale, 0, 0, -scale, 0, pageH * scale];
  return {
    width: pageW * scale,
    height: pageH * scale,
    transform,
    convertToViewportRectangle(rect) {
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

function positionOverlays(i) {
  const p = state.pages[i];
  const vp = p.viewport;
  // (re)build overlay boxes for this page
  p.overlay.replaceChildren();
  const recs = state.blocksByPage.get(i) || [];
  for (const rec of recs) {
    const b = rec.block;
    const r = bboxToCss(b.bbox, p.pageW, p.pageH, vp);
    const box = document.createElement("div");
    box.className = "hl-box";
    box.dataset.id = b.id;
    box.dataset.type = b.type;
    box.style.left = r.left + "px";
    box.style.top = r.top + "px";
    box.style.width = r.width + "px";
    box.style.height = r.height + "px";

    p.overlay.append(box);
    rec.box = box;
    bindBoxEvents(box, b.id);
  }
  // re-apply active/pinned/partner state: positionOverlays rebuilds the boxes
  // (e.g. on zoom or lazy render), so the freshly created boxes start without classes.
  const activePartners = new Set(
    (state.mergeByBlock.get(state.activeId) || []).concat(
      state.mergeByBlock.get(state.pinnedId) || [],
    ),
  );
  for (const rec of recs) {
    if (!rec.box) continue;
    const bid = rec.block.id;
    if (bid === state.activeId || bid === state.pinnedId) {
      rec.box.classList.add("active");
      if (bid === state.pinnedId) rec.box.classList.add("pinned");
    }
    if (activePartners.has(bid)) rec.box.classList.add("merge-partner");
  }
}

/* lazy render of page canvases */
let pageObserver = null;
function observePages() {
  if (pageObserver) pageObserver.disconnect();
  const panel = $("#pdfPanel");
  pageObserver = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        if (en.isIntersecting) {
          const i = +en.target.dataset.page;
          renderPageCanvas(i);
        }
      }
    },
    { root: panel, rootMargin: "600px 0px", threshold: 0 },
  );
  state.pages.forEach((p) => pageObserver.observe(p.el));
}

/* Fetch all pdfPage objects in parallel (fast — just metadata, no raster),
   then fit-to-width. zoomToFit -> setScale -> layoutPages + render visible,
   so the first visible pages paint at the correct scale in a single pass
   (no render-then-cancel-then-rerender). */
async function attachPdfPages() {
  await Promise.all(
    state.pages.map(async (p, i) => {
      p.pdfPage = await state.pdfDoc.getPage(i + 1);
    }),
  );
  zoomToFit();
}

function isVisible(el, root) {
  const r = el.getBoundingClientRect(),
    rr = root.getBoundingClientRect();
  return r.bottom > rr.top - 600 && r.top < rr.bottom + 600;
}

async function renderPageCanvas(i) {
  const p = state.pages[i];
  if (!p || !p.pdfPage) return;
  // Already rendered or rendering at the current scale: skip. This guard must
  // come BEFORE the task-cancel below, otherwise an IntersectionObserver
  // callback (fired by layoutPages resizing the page) would cancel an
  // in-flight render and then bail out on `p.rendered`, leaving a blank canvas.
  if (p.rendered) {
    if (p.task) return; // still rendering — don't cancel it
    return; // already painted
  }
  if (p.task) {
    try {
      p.task.cancel();
      await p.task.promise;
    } catch (e) {}
    p.task = null;
  }
  p.rendered = true; // guard re-entry
  const vp = p.pdfPage.getViewport({ scale: state.scale });
  p.viewport = vp;
  const dpr = p.dpr;
  const canvas = p.canvas;
  const ctx = canvas.getContext("2d");
  canvas.width = Math.floor(vp.width * dpr);
  canvas.height = Math.floor(vp.height * dpr);
  canvas.style.width = Math.floor(vp.width) + "px";
  canvas.style.height = Math.floor(vp.height) + "px";
  p.el.style.width = Math.floor(vp.width) + "px";
  p.el.style.height = Math.floor(vp.height) + "px";
  positionOverlays(i);
  try {
    p.task = p.pdfPage.render({
      canvasContext: ctx,
      viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
    });
    await p.task.promise;
    p.task = null; // render finished — clear so future setScale won't cancel a dead task
    paintThumbFromPage(i); // mirror the freshly rendered page into its thumbnail
  } catch (e) {
    p.task = null;
    if (e && e.name !== "RenderingCancelledException") p.rendered = false;
  }
  $("#pdfLoading").classList.add("hidden");
}

/* ---------- thumbnails ----------
   Thumbnails are copied (via drawImage) from the main page canvas once it has
   rendered — never rendered independently. This avoids concurrent page.render()
   on the same PDFPageProxy (which pdf.js does not allow and would cancel the
   main render, leaving the page blank) and costs no extra worker time. */
function renderThumbnails() {
  const strip = $("#thumbStrip");
  strip.replaceChildren();
  const thumbW = 116;
  for (let i = 0; i < state.data.numPages; i++) {
    const [pw, ph] = state.data.pageSizes[i];
    const scale = thumbW / pw;
    const t = document.createElement("div");
    t.className = "thumb";
    t.dataset.page = i;
    t.style.height = Math.floor(ph * scale) + "px";
    const canvas = document.createElement("canvas");
    canvas.style.width = thumbW + "px";
    canvas.style.height = Math.floor(ph * scale) + "px";
    const no = document.createElement("div");
    no.className = "thumb-no";
    no.textContent = i + 1;
    t.append(canvas);
    t.append(no);
    t.addEventListener("click", () => jumpToPdfPage(i));
    strip.append(t);
  }
}

/* Copy a rendered main page into its thumbnail canvas. */
function paintThumbFromPage(i) {
  const thumb = document.querySelectorAll(".thumb")[i];
  if (!thumb) return;
  const canvas = thumb.querySelector("canvas");
  const src = state.pages[i].canvas;
  if (!src || src.width === 0) return;
  const [pw, ph] = state.data.pageSizes[i];
  const thumbW = 116;
  const scale = thumbW / pw;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(thumbW * dpr);
  canvas.height = Math.floor(ph * scale * dpr);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
}

/* ---------- interaction: highlight sync ----------
   Hover highlights both sides without scrolling. Click pins the selection and
   scrolls the other panel to bring it into view (convenient for reading). */
function bindBlockEvents() {
  state.blocks.forEach((rec) => {
    if (!rec.el) return; // empty fragment blocks have no content element
    rec.el.addEventListener("mouseenter", () => hoverHighlight(rec.block.id));
    rec.el.addEventListener("mouseleave", () => onLeave());
    rec.el.addEventListener("click", (e) => {
      e.stopPropagation();
      onClickFromContent(rec.block.id);
    });
  });
}

function bindBoxEvents(box, id) {
  box.addEventListener("mouseenter", () => hoverHighlight(id));
  box.addEventListener("mouseleave", () => onLeave());
  box.addEventListener("click", (e) => {
    e.stopPropagation();
    onClickFromPdf(id);
  });
}

function setActiveClasses(id) {
  state.blocks.forEach((r) =>
    r.el?.classList.remove("active", "pinned", "merge-partner"),
  );
  document
    .querySelectorAll(".hl-box")
    .forEach((b) => b.classList.remove("active", "pinned", "merge-partner"));
  const rec = state.byId.get(id);
  if (!rec) return;
  rec.el?.classList.add("active");
  if (rec.box) rec.box.classList.add("active");
  if (id === state.pinnedId) {
    rec.el?.classList.add("pinned");
    if (rec.box) rec.box.classList.add("pinned");
  }
  // highlight merge partners with a shared background tint
  for (const pid of state.mergeByBlock.get(id) || []) {
    const pr = state.byId.get(pid);
    if (pr && pr.box) pr.box.classList.add("merge-partner");
    if (pr) pr.el?.classList.add("merge-partner");
  }
}

/* Jump (on click) from a content block: render the target PDF page(s) and scroll
   the PDF so the box (+ merge partners) is in view. */
async function fromContent(id) {
  state.activeId = id;
  const rec = state.byId.get(id);
  if (!rec) return;
  // Always render the owner page + ALL partner pages, regardless of whether
  // the owner's box already exists.  Without this, partner boxes on un-rendered
  // pages never get created and merge-partner can't be applied.
  const partners = state.mergeByBlock.get(id) || [];
  const pages = new Set([rec.block.page]);
  for (const pid of partners) {
    const pr = state.byId.get(pid);
    if (pr) pages.add(pr.block.page);
  }
  await Promise.all([...pages].map((p) => renderPageCanvas(p)));
  setActiveClasses(id);
  if (rec.box) {
    scrollToSeeAll(id, partners);
  } else {
    jumpToPdfPage(rec.block.page);
  }
  setPageIndicator(rec.block.page);
}

/* Instantly scroll the PDF panel so the active box and all its merge partners
   are visible. If they already fit in the viewport, don't move. */
function scrollToSeeAll(id, partnerIds) {
  const panel = $("#pdfPanel");
  const pr = panel.getBoundingClientRect();
  const rec = state.byId.get(id);
  if (!rec || !rec.box) return;
  let top = Infinity,
    bottom = -Infinity;
  for (const r of [
    rec.box,
    ...partnerIds.map((pid) => state.byId.get(pid)?.box).filter(Boolean),
  ]) {
    const br = r.getBoundingClientRect();
    top = Math.min(top, br.top);
    bottom = Math.max(bottom, br.bottom);
  }
  if (top >= pr.top + 8 && bottom <= pr.bottom - 8) return;
  const unionH = bottom - top;
  const panelH = pr.height;
  let delta;
  if (unionH <= panelH) {
    const mid = (top + bottom) / 2;
    const targetMid = pr.top + panelH / 2;
    delta = mid - targetMid;
  } else {
    delta = top - (pr.top + 8);
  }
  panel.scrollTop += delta;
}

/* Jump (on click) from a PDF box: scroll the content panel to the matching
   block (or its owner, for empty merge-fragment blocks). */
function fromPdf(id) {
  state.activeId = id;
  setActiveClasses(id);
  const rec = state.byId.get(id);
  if (rec && rec.el) {
    scrollInstant(rec.el, "center");
  } else if (rec) {
    // fragment block with no content element: scroll to its owner instead
    const owner = (state.mergeByBlock.get(id) || []).find(
      (pid) => state.byId.get(pid)?.el,
    );
    if (owner !== undefined) {
      scrollInstant(state.byId.get(owner).el, "center");
    }
  }
  setPageIndicator(rec ? rec.block.page : null);
}

function onLeave() {
  if (state.pinnedId !== null) {
    setActiveClasses(state.pinnedId);
    return;
  }
  state.activeId = null;
  state.blocks.forEach((r) =>
    r.el?.classList.remove("active", "merge-partner"),
  );
  document
    .querySelectorAll(".hl-box")
    .forEach((b) => b.classList.remove("active", "merge-partner"));
}

/* Hover: highlight both sides without scrolling. The corresponding box on the
   other panel is tinted if it is already rendered; if its page is off-screen it
   will pick up the active state when scrolled into view (positionOverlays
   restores active/pinned classes on render). */
let _hoverToken = 0;
async function hoverHighlight(id) {
  const token = ++_hoverToken;
  state.activeId = id;
  setActiveClasses(id); // sync: highlight everything that exists now
  // Async: render the owner page + partner pages so their PDF boxes exist
  // and get the merge-partner tint.
  const partners = state.mergeByBlock.get(id) || [];
  const pages = new Set();
  const rec = state.byId.get(id);
  if (rec) pages.add(rec.block.page);
  for (const pid of partners) {
    const pr = state.byId.get(pid);
    if (pr) pages.add(pr.block.page);
  }
  if (pages.size) {
    await Promise.all([...pages].map((p) => renderPageCanvas(p)));
  }
  if (token === _hoverToken) setActiveClasses(id);
}

/* Click: pin the selection so the highlight persists, then scroll the other
   panel to bring it into view. Clicking the already-pinned item unpins it. */
function onClickFromContent(id) {
  if (state.pinnedId === id) {
    state.pinnedId = null;
    setActiveClasses(id);
    return;
  }
  state.pinnedId = id;
  state.activeId = id;
  fromContent(id); // render + scroll the PDF to the box
}

function onClickFromPdf(id) {
  if (state.pinnedId === id) {
    state.pinnedId = null;
    setActiveClasses(id);
    return;
  }
  state.pinnedId = id;
  state.activeId = id;
  fromPdf(id); // scroll the content panel to the block
}

/* ---------- navigation ---------- */
function jumpToPdfPage(i) {
  const p = state.pages[i];
  if (!p) return;
  scrollInstant(p.el, "start");
  setPageIndicator(i);
  // ensure it renders
  renderPageCanvas(i);
}

function setPageIndicator(i) {
  if (i === null || i === undefined) return;
  $("#curPage").textContent = i + 1;
  document
    .querySelectorAll(".thumb")
    .forEach((t) => t.classList.toggle("current", +t.dataset.page === i));
  state.currentThumb = i;
}

/* ---------- zoom ---------- */
function setScale(s) {
  state.scale = clamp(parseFloat(s.toFixed(2)), 0.4, 3.5);
  updateZoomLabel();
  // invalidate rendered pages, relayout, re-render visible
  state.pages.forEach((p) => {
    p.rendered = false;
    if (p.task) {
      try {
        p.task.cancel();
      } catch (e) {}
      p.task = null; // clear the cancelled task so re-render starts clean
    }
  });
  layoutPages();
  state.pages.forEach((p) => {
    if (isVisible(p.el, $("#pdfPanel"))) renderPageCanvas(+p.el.dataset.page);
  });
}

function updateZoomLabel() {
  const txt = Math.round(state.scale * 100) + "%";
  $("#zoomLabel").textContent = txt;
  $("#floatZoomLabel").textContent = txt;
}

async function zoomToFit() {
  if (!state.pages[0] || !state.pages[0].pdfPage) {
    setTimeout(zoomToFit, 120);
    return;
  }
  const panel = $("#pdfPanel");
  const avail = panel.clientWidth - 56;
  const pw = state.pages[0].pageW;
  setScale(avail / pw);
}

/* ---------- controls ---------- */
function bindControls() {
  const zin = () => setScale(state.scale * 1.15);
  const zout = () => setScale(state.scale / 1.15);
  $("#zoomIn").addEventListener("click", zin);
  $("#zoomOut").addEventListener("click", zout);
  $("#zoomFit").addEventListener("click", zoomToFit);
  $("#floatZoomIn").addEventListener("click", zin);
  $("#floatZoomOut").addEventListener("click", zout);
  updateZoomLabel();

  $("#thumbToggle").addEventListener("click", () =>
    $("#thumbStrip").classList.toggle("collapsed"),
  );

  // keyboard
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
    if (e.key === "+" || e.key === "=") {
      zin();
      e.preventDefault();
    } else if (e.key === "-") {
      zout();
      e.preventDefault();
    } else if (e.key === "0") {
      zoomToFit();
      e.preventDefault();
    }
  });

  // ctrl+wheel zoom on pdf
  $("#pdfPanel").addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        setScale(state.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
      }
    },
    { passive: false },
  );
}

/* ---------- AI Translation Helpers ---------- */

// AI Configuration (injected from main window via PAPER_DATA)
function getAIConfig() {
  // Get config from PAPER_DATA (injected by viewer-window.ts)
  const config = state.data?.aiConfig || {};

  const result = {
    baseUrl: config.baseUrl || "https://api.openai.com/v1",
    apiKey: config.apiKey || "",
    modelId: config.modelId || "gpt-4o",
    maxTokens: parseInt(config.maxTokens) || 16384,
    contextTokens: parseInt(config.contextTokens) || 128000,
    translationPrompt:
      config.translationPrompt || getDefaultTranslationPrompt(),
    retryCount: parseInt(config.retryCount) || 3,
    temperature: parseFloat(config.temperature) || 0.3,
  };

  return result;
}

function getDefaultTranslationPrompt() {
  return `你是一位资深的学术论文翻译专家，精通中英文学术翻译，尤其擅长计算机科学、人工智能、软件工程等领域的论文翻译。

## 翻译要求

1. **准确性**：忠实于原文含义，不遗漏、不添加
2. **学术性**：使用标准的中文学术表达，避免口语化
3. **专业性**：专业术语首次出现时加英文注释，如：MBG（修改行为图）
4. **流畅性**：翻译后语句通顺，符合中文表达习惯
5. **一致性**：全文术语翻译保持一致

## 术语处理

- 首次出现的专业术语：中文（English）
- 后续出现：直接使用中文
- 常见缩写保持原文：API、CPU、GPU、LLM、NLP、ML等
- 模型/算法名称保持原文：BERT、GPT、Transformer、ResNet等
- 数据集名称保持原文：ImageNet、COCO、MNIST等
- 框架/工具名称保持原文：PyTorch、TensorFlow、Docker等

## 数学公式

- LaTeX公式保持原样，绝对不修改任何公式内容
- 行内公式：$...$
- 块级公式：$$...$$
- 数学符号保持原样：∑、∏、∫、∈、∀、∃等
- 下标必须保留花括号：$q_{0}$ 不能改成 $q_0$
- 上标必须保留花括号：$x^{2}$ 不能改成 $x^2$
- 公式中的变量名、符号、格式必须完全保持原样

## 代码

- 代码块保持原样，不翻译
- 代码注释可以翻译
- 变量名、函数名、类名保持原样

## 句式规范

- 被动语态可转换为主动语态，使表达更自然
- 长句可适当拆分，提高可读性
- 保持学术严谨性，避免过度意译
- 图表引用保持原格式：如"Figure 1"译为"图1"，"Table 2"译为"表2"

## 特殊处理

- 论文标题：翻译并保留原标题
- 作者姓名：保持原样
- 脚注：保持原样，不翻译

## 参考文献

- 参考文献需要翻译，但只翻译论文标题部分
- 作者姓名、期刊名、会议名、出版商、页码、URL、DOI等保持原样
- 只翻译能体现论文主题的标题文字
- 示例：[2] X. Wang and L. Zhao, "APICAD: augmenting API misuse detection through specifications from code and documents," in ICSE 2023...
  译文：[2] X. Wang and L. Zhao, "APICAD：通过代码和文档的规范增强API误用检测," in ICSE 2023...
- 如果标题是纯缩写或专有名词（如"Bugram"），可以保持原样或加简短中文注释`;
}

// Built-in system rules for block preservation
const BUILTIN_SYSTEM_RULES = `
## 块结构保持规则（核心要求）

### 核心原则
输入由多个 <block id="N"> 标签组成，你必须为每个块返回翻译，
保持相同的 <block> 结构。块的数量和顺序必须完全一致！

### 块类型说明
- type="text": 文本内容，需要翻译
- type="caption": 图片/表格/代码的标题，需要翻译
- type="image": 图片块，保持原样，不翻译
- type="skip": 跳过翻译的块（如表格体、代码体），保持原样返回

### 不完整句子处理

当遇到不完整的句子时（如被图片分割的段落）：

1. **识别特征**：
   - 以小写字母开头
   - 以介词、连词开头
   - 句子结构不完整

2. **处理策略**：
   - 将完整句子放在上一个块，当前块放补全后的翻译
   - 或当前块放不完整翻译，末尾加"..."
   - 绝对不能返回空内容！

### 返回格式
必须严格按照以下格式返回，每个块都要有：

<block id="0">
翻译内容...
</block>

<block id="1" skip="true">
[图片: xxx.png]
</block>

<block id="2">
翻译内容...
</block>

### 绝对禁止
- 返回空内容！
- 跳过某个块！
- 合并多个块！
- 改变块的顺序！
- 对skip="true"的块进行翻译！
`;

// Extract translatable blocks from rendered blocks
// Each block has: { id, type, page, bbox, html }
// type can be: "text", "title", "image", "chart", "table", "code", "header", "page_footnote", "ref_text"
function extractTranslatableBlocks(contentList) {
  const result = [];

  for (let i = 0; i < contentList.length; i++) {
    const b = contentList[i];
    const blockType = b.type || "text";
    const html = b.html || "";

    // Skip empty blocks
    if (!html.trim()) continue;

    switch (blockType) {
      case "text":
      case "title": {
        // Extract text content from HTML
        const text = extractTextFromHtml(html);
        if (text.trim()) {
          result.push({
            id: result.length,
            originalId: b.id,
            type: "text",
            content: text.trim(),
            context: blockType === "title" ? "这是标题" : undefined,
          });
        }
        break;
      }

      case "header":
      case "page_footnote":
        // Skip headers, footnotes (user requirement)
        break;

      case "ref_text": {
        // Translate references - but only translate the paper title
        const text = extractTextFromHtml(html);
        if (text.trim()) {
          result.push({
            id: result.length,
            originalId: b.id,
            type: "text",
            content: text.trim(),
            context: "这是参考文献，只需翻译论文标题部分，其他保持原样",
          });
        }
        break;
      }

      case "image":
      case "chart": {
        // Only translate caption, keep image block as-is (don't create separate skip block)
        const captionText = extractCaptionFromHtml(html);
        if (captionText.trim()) {
          result.push({
            id: result.length,
            originalId: b.id,
            type: "caption",
            content: captionText.trim(),
            context: `这是${blockType === "image" ? "图片" : "图表"}的标题`,
          });
        } else {
          // No caption - mark as skip so block count stays consistent
          result.push({
            id: result.length,
            originalId: b.id,
            type: "image",
            content: `[图片]`,
            skipTranslation: true,
          });
        }
        break;
      }

      case "table": {
        // Only translate caption, keep table body as-is
        const captionText = extractCaptionFromHtml(html);
        if (captionText.trim()) {
          result.push({
            id: result.length,
            originalId: b.id,
            type: "caption",
            content: captionText.trim(),
            context: "这是表格的标题",
          });
        } else {
          // No caption - mark as skip
          result.push({
            id: result.length,
            originalId: b.id,
            type: "skip",
            content: html,
            skipTranslation: true,
          });
        }
        break;
      }

      case "code": {
        // Only translate caption, keep code body as-is
        const captionText = extractCaptionFromHtml(html);
        if (captionText.trim()) {
          result.push({
            id: result.length,
            originalId: b.id,
            type: "caption",
            content: captionText.trim(),
            context: "这是代码块的标题",
          });
        } else {
          // No caption - mark as skip
          result.push({
            id: result.length,
            originalId: b.id,
            type: "skip",
            content: html,
            skipTranslation: true,
          });
        }
        break;
      }

      default:
        // Unknown block type - try to extract text
        const text = extractTextFromHtml(html);
        if (text.trim()) {
          result.push({
            id: result.length,
            originalId: b.id,
            type: "text",
            content: text.trim(),
          });
        }
        break;
    }
  }

  return result;
}

// Helper: Extract plain text from HTML string
function extractTextFromHtml(html) {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div.textContent || div.innerText || "";
}

// Helper: Extract caption text from figure HTML
function extractCaptionFromHtml(html) {
  const div = document.createElement("div");
  div.innerHTML = html;
  const figcaption = div.querySelector("figcaption");
  if (figcaption) {
    return figcaption.textContent || figcaption.innerText || "";
  }
  return "";
}

// Filter out empty blocks
function filterEmptyBlocks(blocks) {
  return blocks.filter((block) => {
    if (block.skipTranslation) return true;
    if (!block.content || block.content.trim() === "") return false;
    if (/^\s*$/.test(block.content)) return false;
    return true;
  });
}

// Format blocks for AI input
function formatBlocksForAI(blocks) {
  return blocks
    .map((block) => {
      if (block.skipTranslation) {
        return `<block id="${block.id}" type="${block.type}" skip="true">\n${block.content}\n</block>`;
      }
      const contextStr = block.context ? `\n<!-- ${block.context} -->` : "";
      return `<block id="${block.id}" type="${block.type}">${contextStr}\n${block.content}\n</block>`;
    })
    .join("\n\n");
}

// Parse translated blocks from AI response
function parseTranslatedBlocks(response, _expectedCount) {
  const result = new Map();
  const regex = /<block id="(\d+)"[^>]*>([\s\S]*?)<\/block>/g;
  let match;

  while ((match = regex.exec(response)) !== null) {
    const id = parseInt(match[1]);
    const content = match[2].trim();
    result.set(id, content);
  }

  return result;
}

// Validate translation result
function validateTranslation(original, translated) {
  const errors = [];

  if (translated.size !== original.length) {
    errors.push(
      `块数量不匹配: 期望 ${original.length}, 实际 ${translated.size}`,
    );
  }

  for (let i = 0; i < original.length; i++) {
    const block = original[i];
    const translation = translated.get(i);

    if (block.skipTranslation) {
      if (!translation || translation.trim() === "") {
        errors.push(`跳过翻译的块 ${i} 内容丢失`);
      }
      continue;
    }

    if (!translation || translation.trim() === "") {
      errors.push(`块 ${i} 翻译为空`);
    }
  }

  return { valid: errors.length === 0, errors };
}

// Call AI API
async function callAIAPI(systemPrompt, userPrompt, config) {
  const url = `${config.baseUrl}/chat/completions`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.modelId,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      max_tokens: config.maxTokens,
      temperature: config.temperature,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `API调用失败: ${response.status} ${response.statusText}\n${errorText}`,
    );
  }

  const data = await response.json();

  if (!data.choices || !data.choices[0] || !data.choices[0].message) {
    throw new Error("API返回格式错误");
  }

  return data.choices[0].message.content;
}

// Reconstruct content from translated blocks
function reconstructContent(originalBlocks, translatedBlocks) {
  const parts = [];

  for (const block of originalBlocks) {
    const translation = translatedBlocks.get(block.id);
    if (translation) {
      parts.push(translation);
    } else {
      parts.push(block.content);
    }
  }

  return parts.join("\n\n");
}

// Build system prompt
function buildSystemPrompt(config) {
  return `${BUILTIN_SYSTEM_RULES}

${config.translationPrompt}`;
}

// Build user prompt
function buildUserPrompt(blocks, paperInfo) {
  const formattedBlocks = formatBlocksForAI(blocks);

  return `请翻译以下学术论文内容。

## 论文信息
标题：${paperInfo.title || "未知"}
摘要：${paperInfo.abstract || "未知"}

## 待翻译内容（共 ${blocks.length} 个块）
${formattedBlocks}

请严格按照 <block id="N">...</block> 格式返回，必须包含全部 ${blocks.length} 个块。
跳过翻译的块（skip="true"）保持原样返回。
`;
}

// Cache functions - use postMessage to communicate with parent window
// (chrome-privileged) for file I/O, since IOUtils is not available in iframe
const _translationCache = new Map(); // in-memory fallback

async function getTranslationCache(contentHash, modelId, prompt) {
  try {
    // Check in-memory cache first
    const memKey = `${contentHash}_${modelId}_${hashString(prompt)}`;
    if (_translationCache.has(memKey)) {
      return _translationCache.get(memKey);
    }
    // Check persistent cache from PAPER_DATA (loaded by viewer-window.ts)
    if (state.data?.translationCache?.blocks) {
      return state.data.translationCache;
    }
  } catch (e) {
    console.log("Cache read error:", e);
  }
  return null;
}

async function saveTranslationCache(contentHash, modelId, prompt, cacheData) {
  try {
    // Save to in-memory cache
    const memKey = `${contentHash}_${modelId}_${hashString(prompt)}`;
    _translationCache.set(memKey, cacheData);
    // Save to disk via postMessage to parent window
    // Use parent.postMessage to ensure message reaches the chrome-privileged parent
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(
        { type: "saveTranslationCache", data: cacheData },
        "*",
      );
    } else {
      window.postMessage(
        { type: "saveTranslationCache", data: cacheData },
        "*",
      );
    }
    console.log("[MinerU] Translation cache sent to parent for saving");
  } catch (e) {
    console.log("Cache write error:", e);
  }
}

async function clearTranslationCache(contentHash, modelId, prompt) {
  try {
    const memKey = `${contentHash}_${modelId}_${hashString(prompt)}`;
    _translationCache.delete(memKey);
    // Clear disk cache via postMessage to parent
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(
        {
          type: "clearTranslationCache",
          data: { modelId, promptHash: hashString(prompt) },
        },
        "*",
      );
    }
  } catch (e) {
    console.log("Cache clear error:", e);
  }
}

function hashString(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

/* ---------- AI Translation ---------- */
const translationState = {
  isTranslating: false,
  translatedMarkdown: null,
  showOriginal: true,
  customRequirements: "",
  originalContent: null,
};

// Initialize translation controls
function bindTranslationControls() {
  const translateBtn = $("#translateBtn");
  const toggleBtn = $("#toggleBtn");

  if (translateBtn) {
    translateBtn.addEventListener("click", () => handleTranslate());
  }
  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => handleToggle());
  }
}

async function handleTranslate() {
  if (translationState.isTranslating) return;

  // Get API config from preferences
  const config = getAIConfig();
  if (!config.apiKey) {
    showToast("请先在设置中配置AI翻译的API Key", "error");
    return;
  }

  // Check if there's cached translation
  const contentList = state.data.blocks || [];
  const translatableBlocks = extractTranslatableBlocks(contentList);
  const filteredBlocks = filterEmptyBlocks(translatableBlocks);
  const contentHash = filteredBlocks.map((b) => b.content).join("");
  const cached = await getTranslationCache(
    contentHash,
    config.modelId,
    config.translationPrompt,
  );

  // If cached exists, ask user whether to retranslate with custom requirements
  let userRequirements = "";
  if (cached && cached.blocks && cached.blocks.length > 0) {
    // Show requirements dialog for retranslation
    const requirements = await showRequirementsDialog("");
    if (requirements === null) return; // User cancelled
    userRequirements = requirements;
    // Clear old cache
    await clearTranslationCache(
      contentHash,
      config.modelId,
      config.translationPrompt,
    );
    translationState.translatedBlocks = null;
    translationState.translatedMarkdown = null;
  }

  translationState.isTranslating = true;

  // Add loading state to button
  const translateBtn = $("#translateBtn");
  translateBtn.classList.add("loading");
  translateBtn.disabled = true;

  // Switch to translation view immediately
  translationState.showOriginal = false;
  translationState.customRequirements = userRequirements;
  renderContentPreview();
  reassociateBoxes();

  // Show progress bar
  updateTranslationUI("准备翻译...", 0);
  showToggleButton();

  // Reset streaming state
  _appliedBlockIds = new Set();

  try {
    // Extract translatable blocks
    const contentList = state.data.blocks || [];
    const translatableBlocks = extractTranslatableBlocks(contentList);
    const filteredBlocks = filterEmptyBlocks(translatableBlocks);

    console.log("[MinerU] Total blocks:", contentList.length);
    console.log("[MinerU] Translatable blocks:", translatableBlocks.length);
    console.log("[MinerU] Filtered blocks:", filteredBlocks.length);
    console.log("[MinerU] First 3 blocks:", filteredBlocks.slice(0, 3));

    if (filteredBlocks.length === 0) {
      showToast("没有找到需要翻译的内容", "error");
      return;
    }

    // Build mapping from filteredBlocks index to original block id
    window._filteredBlocksMap = new Map();
    window._filteredBlocksInfo = new Map();
    for (let i = 0; i < filteredBlocks.length; i++) {
      window._filteredBlocksMap.set(i, filteredBlocks[i].originalId);
      window._filteredBlocksInfo.set(i, filteredBlocks[i]);
    }
    console.log(
      "[MinerU] Blocks mapping:",
      [...window._filteredBlocksMap.entries()].slice(0, 5),
    );

    // Prepare paper info
    const paperInfo = {
      title: state.data.title || "",
      abstract: "",
      terminology: new Map(),
    };

    // Build system prompt
    const systemPrompt = buildSystemPrompt(config);
    const userPrompt = buildUserPrompt(filteredBlocks, paperInfo);

    console.log("[MinerU] System prompt length:", systemPrompt.length);
    console.log("[MinerU] User prompt length:", userPrompt.length);
    console.log("[MinerU] API URL:", `${config.baseUrl}/chat/completions`);

    // Translate with streaming
    let lastError = null;
    for (let attempt = 1; attempt <= config.retryCount; attempt++) {
      try {
        updateTranslationUI(`翻译中 (尝试 ${attempt}/${config.retryCount})`, 0);

        console.log(
          `[MinerU] Starting streaming translation attempt ${attempt}...`,
        );

        // Use streaming API
        await translateWithStreaming(
          systemPrompt,
          userPrompt,
          config,
          filteredBlocks,
          (blockId, translatedText, progress) => {
            console.log(
              `[MinerU] Block ${blockId} translated (${Math.round(progress)}%):`,
              translatedText.substring(0, 50),
            );
            // Replace block content in real-time
            replaceBlockContent(blockId, translatedText);
            updateTranslationUI(`翻译中... ${Math.round(progress)}%`, progress);
          },
        );

        console.log("[MinerU] Streaming translation completed!");

        // Save to cache after successful translation
        // Build block-level cache data for persistence + block association
        const cacheBlocks = [];
        for (const block of filteredBlocks) {
          let el = null;
          if (window._filteredBlocksMap) {
            const originalId = window._filteredBlocksMap.get(block.id);
            if (originalId !== undefined) {
              el = document.querySelector(`[data-block-id="${originalId}"]`);
            }
          }
          if (!el) {
            el = document.querySelector(`[data-block-id="${block.id}"]`);
          }
          if (!el) {
            el = document.querySelector(`[data-id="${block.id}"]`);
          }
          cacheBlocks.push({
            blockId: block.id,
            originalId: block.originalId,
            type: block.type,
            translatedHtml: el ? el.innerHTML : block.content,
            translatedText: el ? el.textContent : block.content,
            skipTranslation: block.skipTranslation || false,
          });
        }

        const translatedMarkdown = reconstructTranslatedContent(filteredBlocks);
        const cacheData = {
          modelId: config.modelId,
          promptHash: hashString(config.translationPrompt),
          timestamp: Date.now(),
          translatedMarkdown,
          blocks: cacheBlocks,
        };

        await saveTranslationCache(
          filteredBlocks.map((b) => b.content).join(""),
          config.modelId,
          config.translationPrompt,
          cacheData,
        );

        translationState.translatedMarkdown = translatedMarkdown;
        translationState.translatedBlocks = cacheBlocks;

        // Final re-render of math and images for the entire content body
        try {
          if (window.renderMathInElement) {
            renderMathInElement($("#contentBody"), {
              delimiters: [
                { left: "$$", right: "$$", display: true },
                { left: "$", right: "$", display: false },
              ],
            });
          }
        } catch (e) {}
        try {
          void resolveImages($("#contentBody"));
        } catch (e) {}

        showTranslationSuccess();
        return;
      } catch (error) {
        console.error(`[MinerU] 翻译失败 (尝试 ${attempt}):`, error);
        lastError = error;
      }
    }

    showToast(`翻译失败: ${lastError?.message}`, "error");
    // Revert to original view on failure
    translationState.showOriginal = true;
    renderContentPreview();
  } catch (error) {
    showToast(`翻译出错: ${error.message}`, "error");
    translationState.showOriginal = true;
    renderContentPreview();
  } finally {
    translationState.isTranslating = false;
    hideTranslationProgress();
  }
}

// Streaming translation with real-time block replacement
async function translateWithStreaming(
  systemPrompt,
  userPrompt,
  config,
  blocks,
  onBlockTranslated,
) {
  const url = `${config.baseUrl}/chat/completions`;

  console.log("[MinerU] Sending streaming request to:", url);
  console.log("[MinerU] Model:", config.modelId);
  console.log("[MinerU] Max tokens:", config.maxTokens);
  console.log("[MinerU] Total blocks to translate:", blocks.length);

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.modelId,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      max_tokens: config.maxTokens,
      temperature: config.temperature,
      stream: true,
    }),
  });

  console.log("[MinerU] Response status:", response.status);

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `API调用失败: ${response.status} ${response.statusText}\n${errorText}`,
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let totalBlocks = blocks.length;
  let fullText = ""; // Accumulate ALL parsed text content
  let chunkCount = 0;
  let contentChunkCount = 0;
  let lastFinishReason = null;

  console.log("[MinerU] Starting to read stream...");

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      console.log(
        "[MinerU] Stream ended. Total chunks:",
        chunkCount,
        "Content chunks:",
        contentChunkCount,
      );
      console.log("[MinerU] Full text length:", fullText.length);
      break;
    }

    const chunk = decoder.decode(value, { stream: true });
    buffer += chunk;

    // Process complete lines (SSE format: "data: {...}\n")
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      chunkCount++;
      const trimmedLine = line.trim();
      if (!trimmedLine.startsWith("data: ")) continue;

      const data = trimmedLine.slice(6).trim();
      if (data === "[DONE]") {
        console.log("[MinerU] Received [DONE]");
        continue;
      }

      try {
        const parsed = JSON.parse(data);
        const delta = parsed.choices?.[0]?.delta;
        const finishReason = parsed.choices?.[0]?.finish_reason;
        if (finishReason) {
          console.log("[MinerU] Finish reason:", finishReason);
          lastFinishReason = finishReason;
        }
        if (!delta) continue;

        // Some models (e.g. DeepSeek) have reasoning_content separate from content
        const content = delta.content;
        if (content) {
          contentChunkCount++;
          fullText += content;

          // Try to parse blocks from accumulated text in real-time
          // This handles tags split across chunks
          parseAndApplyBlocks(fullText, blocks, onBlockTranslated, totalBlocks);
        }
      } catch (e) {
        // Ignore JSON parse errors for incomplete lines
      }
    }
  }

  // Final pass: parse all blocks from complete text
  console.log("[MinerU] Final full text preview:", fullText.substring(0, 500));
  console.log(
    "[MinerU] Final full text last 200:",
    fullText.substring(fullText.length - 200),
  );

  const finalBlocks = parseAllBlocks(fullText);
  console.log(
    `[MinerU] Final parse: found ${finalBlocks.length} blocks (expected ${totalBlocks})`,
  );
  console.log("[MinerU] Last finish reason:", lastFinishReason);

  // Check if output was truncated
  if (lastFinishReason === "length") {
    console.log("[MinerU] Output was truncated due to max_tokens limit!");
    if (finalBlocks.length < totalBlocks) {
      const missing = totalBlocks - finalBlocks.length;
      throw new Error(
        `翻译被截断：AI输出达到了max_tokens上限(${config.maxTokens})，还有${missing}个块未翻译。请在设置中增大Max Output Tokens。`,
      );
    }
  }

  if (finalBlocks.length > 0) {
    // Apply all final blocks
    for (const fb of finalBlocks) {
      onBlockTranslated(
        fb.id,
        fb.content,
        ((finalBlocks.indexOf(fb) + 1) / totalBlocks) * 100,
      );
    }
  } else {
    // Last resort: if no blocks found, maybe the model didn't use block format
    // Try to use the raw text as a single block
    console.log("[MinerU] No blocks found in response, using raw text...");
    console.log(
      "[MinerU] Raw text preview (first 1000 chars):",
      fullText.substring(0, 1000),
    );
    throw new Error(
      "AI返回格式错误：未找到 <block> 标签。请检查翻译提示词配置。",
    );
  }
}

// Parse all blocks from complete text
function parseAllBlocks(text) {
  const blocks = [];
  // Match complete blocks with closing tag
  const regex = /<block\s+id="(\d+)"[^>]*>([\s\S]*?)<\/block>/g;
  let match;
  let lastEnd = 0;
  while ((match = regex.exec(text)) !== null) {
    blocks.push({
      id: parseInt(match[1]),
      content: match[2].trim(),
    });
    lastEnd = regex.lastIndex;
  }
  // Check for incomplete block at the end (no closing </block> tag)
  // This happens when the stream ends before the last block is closed
  const afterComplete = text.substring(lastEnd);
  const incompleteMatch = afterComplete.match(
    /<block\s+id="(\d+)"[^>]*>([\s\S]*)/,
  );
  if (incompleteMatch) {
    const blockId = parseInt(incompleteMatch[1]);
    // Only add if this block id wasn't already captured
    if (!blocks.find((b) => b.id === blockId)) {
      blocks.push({
        id: blockId,
        content: incompleteMatch[2].trim(),
      });
      console.log(`[MinerU] Found incomplete block ${blockId}, adding...`);
    }
  }
  return blocks;
}

// Real-time block parsing and application (for streaming effect)
// Only applies blocks that are fully complete (have closing </block> tag)
let _appliedBlockIds = new Set();
function parseAndApplyBlocks(
  fullText,
  _blocks,
  onBlockTranslated,
  totalBlocks,
) {
  const regex = /<block\s+id="(\d+)"[^>]*>([\s\S]*?)<\/block>/g;
  let match;
  while ((match = regex.exec(fullText)) !== null) {
    const blockId = parseInt(match[1]);
    const content = match[2].trim();
    if (!_appliedBlockIds.has(blockId)) {
      _appliedBlockIds.add(blockId);
      const appliedCount = _appliedBlockIds.size;
      const progress = (appliedCount / totalBlocks) * 100;
      onBlockTranslated(blockId, content, progress);
    }
  }
}

// Replace block content in the viewer
// Preserves original HTML structure (headings, images, tables, formulas)
function replaceBlockContent(blockId, translatedText) {
  // Find the DOM element via mapping
  let blockEl = null;
  let originalId = blockId;

  if (window._filteredBlocksMap) {
    originalId = window._filteredBlocksMap.get(blockId);
    if (originalId !== undefined) {
      blockEl = document.querySelector(`[data-block-id="${originalId}"]`);
    }
  }
  if (!blockEl) {
    blockEl = document.querySelector(`[data-block-id="${blockId}"]`);
  }
  if (!blockEl) {
    blockEl = document.querySelector(`[data-id="${blockId}"]`);
  }
  if (!blockEl) {
    console.warn(
      `[MinerU] Could not find DOM element for block id: ${blockId}`,
    );
    return;
  }

  // Get the filtered block info to know the type
  const filteredBlock = window._filteredBlocksInfo?.get(blockId);
  const blockType = filteredBlock?.type || "text";

  // Get original block from state to preserve structure
  const origRec = state.byId.get(originalId);
  const origHtml = origRec ? origRec.block.html : "";
  const origType = origRec ? origRec.block.type : "text";

  if (blockType === "image" || blockType === "skip") {
    // Don't touch image/table/code body blocks - keep original HTML
    return;
  }

  // For text/title blocks: preserve the original HTML tag structure
  // e.g. <h1>原文</h1> → <h1>译文</h1>, <p>原文</p> → <p>译文</p>
  if (origType === "title" || origType === "text") {
    // Determine the wrapper tag from original HTML
    let wrapperTag = "p";
    const tagMatch = origHtml.match(/^<(h[1-6]|p|p\s+class)/);
    if (tagMatch) {
      const fullTag = tagMatch[1];
      if (fullTag.startsWith("h")) {
        wrapperTag = fullTag;
      } else if (
        fullTag.startsWith("p") &&
        origHtml.includes("class='page-header'")
      ) {
        // keep original class for headers
      }
    }

    // Build new HTML preserving the original tag and class
    let newHtml = origHtml;
    // Replace the inner text content while keeping the tag structure
    // Strategy: replace text content of the root element
    const tempDiv = document.createElement("div");
    tempDiv.innerHTML = origHtml;
    const rootEl = tempDiv.firstElementChild;
    if (rootEl) {
      // Preserve sub/sup tags and math formulas ($...$) in the translated text
      // The translated text may contain $...$ math and should be rendered
      rootEl.innerHTML = translatedText;
      newHtml = rootEl.outerHTML;
    } else {
      // Fallback: just wrap in original tag
      newHtml = `<${wrapperTag}>${translatedText}</${wrapperTag}>`;
    }

    blockEl.classList.add("translating");
    blockEl.classList.remove("original");
    setHTML(blockEl, newHtml);
  } else if (blockType === "caption") {
    // For captions: replace only the figcaption text, keep the figure structure
    const tempDiv = document.createElement("div");
    tempDiv.innerHTML = origHtml;
    const figcaption = tempDiv.querySelector("figcaption");
    if (figcaption) {
      figcaption.innerHTML = translatedText;
      blockEl.classList.add("translating");
      blockEl.classList.remove("original");
      setHTML(blockEl, tempDiv.innerHTML);
    } else {
      // No figcaption found, just set text
      blockEl.classList.add("translating");
      setHTML(blockEl, translatedText);
    }
  } else {
    // Fallback for other types
    blockEl.classList.add("translating");
    setHTML(blockEl, translatedText);
  }

  // Re-render math (KaTeX) in the updated block
  try {
    if (window.renderMathInElement) {
      renderMathInElement(blockEl, {
        delimiters: [
          { left: "$$", right: "$$", display: true },
          { left: "$", right: "$", display: false },
        ],
      });
    }
  } catch (e) {
    // KaTeX rendering might fail, ignore
  }

  // Re-resolve images in the updated block
  try {
    void resolveImages(blockEl);
  } catch (e) {}

  // Add typing animation effect
  blockEl.classList.add("typing");
  setTimeout(() => {
    blockEl.classList.remove("typing");
  }, 300);
}

// Reconstruct translated content from blocks
function reconstructTranslatedContent(blocks) {
  const parts = [];
  for (const block of blocks) {
    // Try to find by originalId mapping
    let el = null;

    if (window._filteredBlocksMap) {
      const originalId = window._filteredBlocksMap.get(block.id);
      if (originalId !== undefined) {
        el = document.querySelector(`[data-block-id="${originalId}"]`);
      }
    }

    if (!el) {
      el = document.querySelector(`[data-block-id="${block.id}"]`);
    }

    if (!el) {
      el = document.querySelector(`[data-id="${block.id}"]`);
    }

    if (el) {
      parts.push(el.textContent);
    } else {
      parts.push(block.content);
    }
  }
  return parts.join("\n\n");
}

// Animate cached translation (simulate streaming effect)
async function animateTranslation(blocks, translatedMarkdown) {
  const translatedBlocks = translatedMarkdown.split("\n\n");

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const translated = translatedBlocks[i] || block.content;

    // Replace with typing effect
    replaceBlockContent(block.id, translated);

    // Small delay for animation effect
    await new Promise((resolve) => setTimeout(resolve, 50));

    const progress = ((i + 1) / blocks.length) * 100;
    updateTranslationUI(`加载中... ${Math.round(progress)}%`, progress);
  }
}

// Show toggle button
function showToggleButton() {
  const toggleBtn = $("#toggleBtn");
  toggleBtn.style.display = "inline-block";
}

function handleToggle() {
  // Don't allow toggle during translation
  if (translationState.isTranslating) {
    showToast("翻译进行中，请等待翻译完成", "info");
    translationState.showOriginal = false;
    return;
  }
  translationState.showOriginal = !translationState.showOriginal;
  if (translationState.showOriginal) {
    // Show original
    renderContentPreview();
    reassociateBoxes();
  } else {
    // Show translated - apply cached blocks if available
    if (
      translationState.translatedBlocks &&
      translationState.translatedBlocks.length > 0
    ) {
      _appliedBlockIds = new Set();
      for (const block of translationState.translatedBlocks) {
        if (!block.skipTranslation) {
          replaceBlockContent(block.blockId, block.translatedHtml);
        }
      }
      // Re-render math and images
      try {
        if (window.renderMathInElement) {
          renderMathInElement($("#contentBody"), {
            delimiters: [
              { left: "$$", right: "$$", display: true },
              { left: "$", right: "$", display: false },
            ],
          });
        }
      } catch (e) {}
      try {
        void resolveImages($("#contentBody"));
      } catch (e) {}
    } else {
      // No translated blocks available, show original
      renderContentPreview();
      reassociateBoxes();
      translationState.showOriginal = true;
    }
  }
  updateToggleButtonText();
}

// Re-associate existing PDF overlay boxes with state.blocks records
// after renderContentPreview() resets rec.box to null
function reassociateBoxes() {
  // Find all existing overlay boxes and re-link them to state.blocks
  const allBoxes = document.querySelectorAll(".hl-box");
  allBoxes.forEach((box) => {
    const id = parseInt(box.dataset.id);
    const rec = state.byId.get(id);
    if (rec) {
      rec.box = box;
    }
  });
}

function updateContentDisplay() {
  const body = $("#contentBody");

  if (!translationState.translatedMarkdown || translationState.showOriginal) {
    // Show original
    renderContentPreview();
  } else {
    // Show translated
    let html = translationState.translatedMarkdown
      .replace(/\n\n/g, "</p><p>")
      .replace(/\n/g, "<br>")
      .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
      .replace(/\*(.*?)\*/g, "<em>$1</em>")
      .replace(/`(.*?)`/g, "<code>$1</code>");

    if (!html.startsWith("<")) {
      html = `<p>${html}</p>`;
    }

    // Add block IDs for streaming translation
    const blocks = state.data.blocks || [];
    let htmlWithIds = "";

    for (const block of blocks) {
      if (block.html) {
        htmlWithIds += `<div class="content-block original" data-block-id="${block.id}">${block.html}</div>`;
      }
    }

    setHTML(body, htmlWithIds || html);
  }
}

function updateToggleButtonText() {
  const toggleBtn = $("#toggleBtn");
  toggleBtn.title = translationState.showOriginal ? "显示译文" : "显示原文";
}

function updateTranslationUI(step, progress) {
  const progressBar = $("#translationProgress");
  const progressFill = $("#progressBar");
  const progressText = $("#progressText");

  progressBar.style.display = "block";
  progressFill.style.width = `${progress}%`;
  progressText.textContent = step;
}

function hideTranslationProgress() {
  const progressBar = $("#translationProgress");
  progressBar.style.display = "none";

  // Remove loading state from button
  const translateBtn = $("#translateBtn");
  translateBtn.classList.remove("loading");
  translateBtn.disabled = false;
}

function showTranslationSuccess() {
  const toggleBtn = $("#toggleBtn");
  const translationStatus = $("#translationStatus");
  const translateBtn = $("#translateBtn");

  // Remove loading state
  translateBtn.classList.remove("loading");
  translateBtn.disabled = false;

  toggleBtn.style.display = "inline-block";
  translationStatus.style.display = "inline-block";
  translationStatus.textContent = "翻译完成";
  translationStatus.style.color = "var(--accent-green, #4CAF50)";

  // Show success toast
  showToast("翻译完成！", "success");
}

function showTranslationError(message) {
  const translationStatus = $("#translationStatus");
  translationStatus.style.display = "inline-block";
  translationStatus.textContent = message;
  translationStatus.style.color = "var(--accent-red, #F44336)";

  // Show toast notification
  showToast(message, "error");

  setTimeout(() => {
    translationStatus.style.display = "none";
  }, 5000);
}

// Toast notification system
function showToast(message, type = "info") {
  // Remove existing toast
  const existingToast = document.querySelector(".toast");
  if (existingToast) {
    existingToast.remove();
  }

  const toast = document.createElement("div");
  toast.className = `toast ${type}`;
  toast.textContent = message;
  document.body.appendChild(toast);

  // Auto remove after 3 seconds
  setTimeout(() => {
    toast.remove();
  }, 3000);
}

function showRequirementsDialog(currentRequirements) {
  return new Promise((resolve) => {
    const dialog = document.createElement("div");
    dialog.className = "requirements-dialog";
    dialog.style.cssText = `
      position: fixed;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      background: rgba(0, 0, 0, 0.5);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 10000;
    `;

    // Create dialog content using DOM API to avoid innerHTML
    const dialogContent = document.createElement("div");
    dialogContent.style.cssText = `
      background: var(--material-toolbar, #fff);
      border-radius: 8px;
      padding: 20px;
      width: 90%;
      max-width: 500px;
      box-shadow: 0 4px 20px rgba(0,0,0,0.3);
    `;

    const title = document.createElement("h3");
    title.style.cssText =
      "margin: 0 0 15px 0; color: var(--fill-primary, #333);";
    title.textContent = "翻译要求";

    const input = document.createElement("textarea");
    input.id = "requirementsInput";
    input.style.cssText = `
      width: 100%;
      height: 150px;
      padding: 10px;
      border: 1px solid var(--fill-quinary, #ccc);
      border-radius: 4px;
      font-family: inherit;
      font-size: 14px;
      resize: vertical;
      box-sizing: border-box;
    `;
    input.placeholder =
      "请输入额外的翻译要求，如：\n- 使用更口语化的表达\n- 保留更多英文术语\n- 强调某些概念的翻译";
    input.value = currentRequirements || "";

    const buttonContainer = document.createElement("div");
    buttonContainer.style.cssText = `
      display: flex;
      justify-content: flex-end;
      gap: 10px;
      margin-top: 15px;
    `;

    const cancelBtn = document.createElement("button");
    cancelBtn.id = "cancelBtn";
    cancelBtn.style.cssText = `
      padding: 8px 16px;
      border: 1px solid var(--fill-quinary, #ccc);
      border-radius: 4px;
      background: var(--material-toolbar, #fff);
      cursor: pointer;
    `;
    cancelBtn.textContent = "取消";

    const confirmBtn = document.createElement("button");
    confirmBtn.id = "confirmBtn";
    confirmBtn.style.cssText = `
      padding: 8px 16px;
      border: none;
      border-radius: 4px;
      background: var(--accent-blue, #2196F3);
      color: white;
      cursor: pointer;
    `;
    confirmBtn.textContent = "确认翻译";

    buttonContainer.appendChild(cancelBtn);
    buttonContainer.appendChild(confirmBtn);
    dialogContent.appendChild(title);
    dialogContent.appendChild(input);
    dialogContent.appendChild(buttonContainer);
    dialog.appendChild(dialogContent);

    document.body.appendChild(dialog);

    cancelBtn.addEventListener("click", () => {
      dialog.remove();
      resolve(null);
    });

    confirmBtn.addEventListener("click", () => {
      dialog.remove();
      resolve(input.value);
    });
  });
}

/* ---------- splitter ---------- */
function bindSplitter() {
  const sp = $("#splitter");
  const main = $(".workspace");
  let dragging = false;
  sp.addEventListener("mousedown", () => {
    dragging = true;
    sp.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const thumbs = $("#thumbStrip");
    const thumbW = thumbs.classList.contains("collapsed")
      ? 0
      : thumbs.getBoundingClientRect().width;
    const splitterW = 6;
    const pdfW = clamp(
      e.clientX - thumbW - splitterW / 2,
      280,
      main.clientWidth - 320,
    );
    const rest = main.clientWidth - thumbW - splitterW - pdfW;
    $("#pdfPanel").style.flex = `0 0 ${pdfW}px`;
    $("#contentPanel").style.flex = `0 0 ${rest}px`;
  });
  window.addEventListener("mouseup", () => {
    if (dragging) {
      dragging = false;
      sp.classList.remove("dragging");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    }
  });
}
