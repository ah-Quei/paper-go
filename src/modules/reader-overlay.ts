/**
 * Inject MinerU bbox overlays into Zotero's native PDF reader (pdf.js).
 *
 * Architecture (learned from zotero-keyword-highlighter &
 * zotero-hide-citation-highlights, both verified on Zotero 9):
 *
 *   reader._iframeWindow          -> outer reader.html window (content scope)
 *   reader._internalReader         -> internal Reader instance (Xray-wrapped)
 *   ir._primaryView               -> pdf-view instance
 *   view._iframeWindow            -> the NESTED pdf.js viewer.html window
 *                                    (where PDFViewerApplication lives)
 *   view._iframeWindow.PDFViewerApplication.pdfViewer._pages -> PDFPageView[]
 *
 * Because pdf.js runs in a content compartment, chrome code cannot freely
 * read/write its DOM or call its methods (Xray "Permission denied"). So ALL
 * DOM work is done inside a function compiled in the reader's own compartment
 * via `new cw.wrappedJSObject.Function(...)`, exactly as the reference plugins
 * do. Chrome only passes block data (via Cu.cloneInto) and receives click/hover
 * callbacks (via Cu.exportFunction).
 */

import { getPref } from "../utils/prefs";

const OVERLAY_CLASS = "mineru-overlay";
const BOX_CLASS = "mineru-block-box";
const STYLE_ID = "mineru-overlay-style";

interface BlockRef {
  id: number;
  type: string;
  page: number;
  bbox: number[];
  pageWidth: number;
  pageHeight: number;
}

interface OverlayState {
  reader: any;
  blocks: BlockRef[];
  byId: Map<number, BlockRef>;
  blocksByPage: Map<number, BlockRef[]>;
  mergeByBlock: Map<number, number[]>;
  pinnedId: number | null;
  hoverId: number | null;
  onBoxClick: (blockId: number) => void;
  onBoxHover: (blockId: number) => void;
  onBoxLeave: () => void;
  pollTimer: any | null;
}

const states = new WeakMap<object, OverlayState>();

// Components.utils must be accessed at runtime (the module is loaded in an
// esbuild bundle whose top-level executes before Components is necessarily
// available). Lazy getter used everywhere instead of a module-level const.
function getCu(): any {
  try {
    return (Components as any).utils;
  } catch {
    return (globalThis as any).Components?.utils;
  }
}

/**
 * The body of the function compiled in the reader's content compartment.
 * It runs against a single `view` (pdf-view instance). All DOM + pdf.js
 * access happens here, where Xray is not an issue.
 *
 * Supported markers (replaced before compilation):
 *   __STYLE_ID__, __OVERLAY_CLASS__, __BOX_CLASS__
 */
const OVERLAY_BODY = `
(function(view, hooks) {
  var L = function(){ try { hooks.log(Array.prototype.slice.call(arguments).join(" ")); } catch(e){} };
  var pdfWin = view._iframeWindow;
  if (!pdfWin) { L("no pdfWin"); return; }
  var doc = pdfWin.document;
  var PVA = pdfWin.PDFViewerApplication;
  L("pdfWin ok, PVA?", !!PVA, "pdfViewer?", !!(PVA && PVA.pdfViewer));
  var viewer = PVA && PVA.pdfViewer;
  if (!viewer) { L("no pdfViewer"); return; }
  var pages = viewer._pages || viewer.pages || [];
  L("pages.length", pages.length);

  var STYLE_ID = "__STYLE_ID__";
  var OVERLAY_CLASS = "__OVERLAY_CLASS__";
  var BOX_CLASS = "__BOX_CLASS__";

  function ensureStyle() {
    if (doc.getElementById(STYLE_ID)) return;
    var s = doc.createElement("style");
    s.id = STYLE_ID;
    s.textContent = [
      "." + OVERLAY_CLASS + " { position:absolute; top:0; left:0; width:100%; height:100%; pointer-events:none; z-index:1000; }",
      /* Default: thin border only, NO background, hidden by default */
      "." + BOX_CLASS + " { position:absolute; pointer-events:auto; cursor:pointer; border-radius:2px; box-sizing:border-box;",
      "  border:1px solid color-mix(in srgb, var(--c-meta,#6b7280) 55%, transparent);",
      "  background:transparent; opacity:0;",
      "  transition: opacity .12s, background .12s, border-color .12s, box-shadow .12s; }",
      /* Only visible when active/pinned/merge-partner (triggered from panel) */
      "html ." + BOX_CLASS + ".active { opacity:1; background:color-mix(in srgb, var(--c-meta,#6b7280) 18%, transparent);",
      "  border-color:var(--c-meta,#6b7280); box-shadow:0 0 0 1px color-mix(in srgb, var(--c-meta,#6b7280) 22%, transparent); z-index:3; }",
      "html ." + BOX_CLASS + ".pinned { opacity:1; background:color-mix(in srgb, var(--c-meta,#6b7280) 24%, transparent);",
      "  border-color:var(--c-meta,#6b7280); z-index:4; }",
      "html ." + BOX_CLASS + ".merge-partner { opacity:1; background:color-mix(in srgb, var(--c-meta,#6b7280) 18%, transparent);",
      "  border-color:var(--c-meta,#6b7280); box-shadow:0 0 0 1px color-mix(in srgb, var(--c-meta,#6b7280) 22%, transparent); z-index:2; }",
      /* No pure CSS :hover highlight — JS owns exclusive active/pinned state.
         Pure :hover would stack with a different pinned box and show two highlights. */
      /* Per-type colors (same as main branch) */
      "." + BOX_CLASS + '[data-type="title"]{--c-meta:#2563eb} .' + BOX_CLASS + '[data-type="text"]{--c-meta:#6366f1}',
      "." + BOX_CLASS + '[data-type="image"]{--c-meta:#9333ea} .' + BOX_CLASS + '[data-type="chart"]{--c-meta:#db2777}',
      "." + BOX_CLASS + '[data-type="table"]{--c-meta:#ea580c} .' + BOX_CLASS + '[data-type="code"]{--c-meta:#0d9488}',
      "." + BOX_CLASS + '[data-type="equation"]{--c-meta:#0d9488} .' + BOX_CLASS + '[data-type="header"],'
      + '.' + BOX_CLASS + '[data-type="page_footnote"], .' + BOX_CLASS + '[data-type="ref_text"]{--c-meta:#6b7280}'
    ].join("\\n");
    doc.head.appendChild(s);
  }

  function bboxToCss(bbox, pageW, pageH, viewport) {
    var x0=bbox[0], y0=bbox[1], x1=bbox[2], y1=bbox[3];
    var left=x0/1000*pageW, right=x1/1000*pageW, top=y0/1000*pageH, bottom=y1/1000*pageH;
    var r = viewport.convertToViewportRectangle([left, pageH-bottom, right, pageH-top]);
    var vx0=Math.min(r[0],r[2]), vy0=Math.min(r[1],r[3]);
    return { left: vx0, top: vy0, width: Math.abs(r[2]-r[0]), height: Math.abs(r[3]-r[1]) };
  }

  function paintClasses() {
    var boxes = doc.querySelectorAll("." + BOX_CLASS);
    var pinned = hooks.getPinned();
    var hover = hooks.getHover();
    // Exclusive highlight: hover wins over pin (same as markdown panel).
    // Only ONE primary block is active at a time; never pin+hover together.
    var active = hover !== -1 ? hover : pinned;
    L("paintClasses: boxes", boxes.length, "pinned", pinned, "hover", hover, "active", active);
    var partners = new Set();
    if (active !== -1) hooks.partnersOf(active).forEach(function(p){ partners.add(p); });
    L("paintClasses: partners size", partners.size);
    var appliedPinned = 0, appliedActive = 0, appliedPartner = 0;
    boxes.forEach(function(el) {
      var bid = parseInt(el.getAttribute("data-block-id"), 10);
      el.classList.remove("active","pinned","merge-partner");
      if (bid === active) {
        el.classList.add("active");
        if (active === pinned && hover === -1) { el.classList.add("pinned"); appliedPinned++; }
        else appliedActive++;
      } else if (partners.has(bid)) {
        el.classList.add("merge-partner");
        appliedPartner++;
      }
    });
    L("paintClasses: applied pinned", appliedPinned, "active", appliedActive, "partner", appliedPartner);
  }

  function buildPage(pageIndex, pageDiv, pageView) {
    var layer = pageDiv.querySelector("." + OVERLAY_CLASS);
    if (!layer) {
      layer = doc.createElement("div");
      layer.className = OVERLAY_CLASS;
      pageDiv.appendChild(layer);
    }
    if (pageDiv.style.position === "" || pageDiv.style.position === "static") {
      pageDiv.style.position = "relative";
    }
    layer.replaceChildren();
    var vp = pageView.viewport || (pageView.pdfPage && pageView.pdfPage.viewport);
    var pageW = vp ? vp.width / (vp.scale || 1) : 0;
    var pageH = vp ? vp.height / (vp.scale || 1) : 0;
    var recs = hooks.blocksForPage(pageIndex) || [];
    var boxCount = 0;
    recs.forEach(function(b) {
      var css;
      try { css = bboxToCss(b.bbox, pageW, pageH, vp); } catch(e) { return; }
      if (!css || !(css.width > 0) || !(css.height > 0)) return;
      var box = doc.createElement("div");
      box.className = BOX_CLASS;
      box.setAttribute("data-block-id", String(b.id));
      box.setAttribute("data-type", b.type);
      box.style.left = css.left + "px";
      box.style.top = css.top + "px";
      box.style.width = css.width + "px";
      box.style.height = css.height + "px";
      box.addEventListener("mouseenter", function(){ hooks.setHover(b.id); paintClasses(); });
      box.addEventListener("mouseleave", function(){ hooks.setHover(-1); paintClasses(); });
      box.addEventListener("click", function(e) {
        e.stopPropagation();
        L("box clicked, id:", b.id, "calling hooks.setPinned");
        hooks.setPinned(b.id);
        // Clear hover so paint shows the pinned box exclusively
        hooks.setHover(-1);
        paintClasses();
        L("hooks.setPinned returned, painted pinned state");
      });
      layer.appendChild(box);
      boxCount++;
    });
    if (pageIndex === 0 || recs.length) {
      L("page", pageIndex, "div?", !!pageDiv, "vp?", !!vp, "pageW", Math.round(pageW), "pageH", Math.round(pageH), "recs", recs.length, "boxes", boxCount);
    }
    paintClasses();
  }

  function rebuildAll() {
    ensureStyle();
    var pages = viewer._pages || viewer.pages || [];
    var builtDivs = 0;
    for (var i = 0; i < pages.length; i++) {
      var pv = pages[i];
      if (pv && pv.div) { buildPage(i, pv.div, pv); builtDivs++; }
    }
    L("rebuildAll: pages", pages.length, "builtDivs", builtDivs);
  }

  function rebuildOnePage(evt) {
    // Only rebuild the page that just rendered — NOT every page.
    // Full rebuildAll on every pagerendered/textlayerrendered was the main
    // source of double-jump jank (scroll → render → wipe+rebuild overlays).
    try {
      var pageNumber = evt && (evt.pageNumber || (evt.detail && evt.detail.pageNumber));
      if (!pageNumber) return;
      var pageIndex = (pageNumber | 0) - 1;
      var pages = viewer._pages || viewer.pages || [];
      var pv = pages[pageIndex];
      if (pv && pv.div) buildPage(pageIndex, pv.div, pv);
    } catch(e) {}
  }

  // Install bus listeners only once per view (re-inject would stack otherwise).
  var bus = pdfWin.PDFViewerApplication && pdfWin.PDFViewerApplication.eventBus;
  if (bus && !view.__mineruBusBound) {
    view.__mineruBusBound = true;
    bus.on("pagerendered", rebuildOnePage);
    // textlayerrendered fires very often during scroll — do NOT rebuild overlays.
    bus.on("pagesloaded", rebuildAll);
    bus.on("scalechanging", function() {
      // Debounce: scalechanging may fire multiple times during a zoom gesture.
      if (view.__mineruScaleTimer) clearTimeout(view.__mineruScaleTimer);
      view.__mineruScaleTimer = setTimeout(rebuildAll, 80);
    });
  }
  view.__mineruRebuild = rebuildAll;
  view.__mineruPaint = paintClasses;

  // Scroll PDF for N boxes → 1 markdown block.
  // ONE scrollTop write per click. Never scrollPageIntoView + scrollTop (double jump).
  // Off-screen boxes still have valid getBoundingClientRect, so direct scrollTop is enough
  // whenever the overlay nodes already exist in the DOM.
  view.__mineruScroll = function(pageIndex) {
    L("__mineruScroll called, pageIndex:", pageIndex);
    try {
      view.__mineruScrollToken = (view.__mineruScrollToken || 0) + 1;
      var token = view.__mineruScrollToken;
      var pinned = hooks.getPinned();
      if (pinned < 0) return;

      var SPARSE_RATIO = 3.0;
      var FIT_SLACK = 24;

      function alive() {
        return view.__mineruScrollToken === token && hooks.getPinned() === pinned;
      }

      function partnerIdsOf(id) {
        var ids = new Set([id]);
        try {
          (hooks.partnersOf(id) || []).forEach(function(p){ ids.add(Number(p)); });
        } catch(e) {}
        return ids;
      }

      function findBoxes() {
        var all = doc.querySelectorAll('.' + BOX_CLASS);
        var partners = partnerIdsOf(pinned);
        var found = [];
        for (var i = 0; i < all.length; i++) {
          var bid = parseInt(all[i].getAttribute('data-block-id'), 10);
          if (partners.has(bid)) found.push(all[i]);
        }
        found.sort(function(a, b) {
          return a.getBoundingClientRect().top - b.getBoundingClientRect().top;
        });
        return found;
      }

      function findScrollParent(el) {
        var preferred = (viewer && viewer.container) || doc.getElementById('viewerContainer');
        if (preferred && preferred.scrollHeight > preferred.clientHeight + 1) return preferred;
        var node = el;
        while (node && node !== doc.body && node !== doc.documentElement) {
          if (node.nodeType === 1) {
            var st = doc.defaultView.getComputedStyle(node);
            var oy = st && st.overflowY;
            if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay')
                && node.scrollHeight > node.clientHeight + 1) return node;
          }
          node = node.parentElement;
        }
        return preferred || doc.scrollingElement || doc.documentElement;
      }

      function measureUnion(boxes) {
        var top = Infinity, bottom = -Infinity;
        var primaryTop = NaN, primaryBottom = NaN, valid = 0;
        for (var i = 0; i < boxes.length; i++) {
          var r = boxes[i].getBoundingClientRect();
          if (!(r.height > 0 || r.width > 0)) continue;
          valid++;
          if (r.top < top) top = r.top;
          if (r.bottom > bottom) bottom = r.bottom;
          if (parseInt(boxes[i].getAttribute('data-block-id'), 10) === pinned) {
            primaryTop = r.top; primaryBottom = r.bottom;
          }
        }
        if (!valid || !isFinite(top) || !isFinite(bottom) || bottom <= top) return null;
        if (!isFinite(primaryTop)) { primaryTop = top; primaryBottom = bottom; }
        return { top: top, bottom: bottom, primaryTop: primaryTop, primaryBottom: primaryBottom, valid: valid };
      }

      function chooseTarget(m, viewH) {
        var unionH = m.bottom - m.top;
        var primaryH = m.primaryBottom - m.primaryTop;
        if (unionH > viewH * SPARSE_RATIO) {
          return { top: m.primaryTop, bottom: m.primaryBottom,
            mode: primaryH <= viewH - FIT_SLACK ? 'center' : 'start', reason: 'sparse-primary' };
        }
        if (unionH <= viewH - FIT_SLACK) {
          return { top: m.top, bottom: m.bottom, mode: 'center', reason: 'union-center' };
        }
        if (primaryH <= viewH - FIT_SLACK) {
          return { top: m.primaryTop, bottom: m.primaryBottom, mode: 'center', reason: 'primary-center' };
        }
        return { top: m.primaryTop, bottom: m.primaryBottom, mode: 'start', reason: 'primary-top' };
      }

      /** Exactly one scrollTop assignment. */
      function scrollOnce(boxes) {
        if (!boxes || !boxes.length || !alive()) return false;
        var m = measureUnion(boxes);
        if (!m) return false;
        var container = findScrollParent(boxes[0]);
        var cRect = container.getBoundingClientRect();
        var viewH = cRect.height || container.clientHeight || 0;
        if (viewH <= 0) return false;

        var target = chooseTarget(m, viewH);
        var softPad = Math.max(16, Math.round(viewH * 0.12));
        var delta = target.mode === 'center'
          ? (target.top + target.bottom) / 2 - (cRect.top + viewH / 2)
          : target.top - (cRect.top + softPad);

        if (Math.abs(delta) < 2) {
          L("__mineruScroll: already placed", target.reason, "boxes=", m.valid);
          return true;
        }
        if (typeof container.scrollTop === 'number') {
          container.scrollTop = (container.scrollTop || 0) + delta;
        }
        L("__mineruScroll:", target.reason, "boxes=", m.valid, "delta=", Math.round(delta));
        return true;
      }

      function run() {
        if (!alive()) return;
        var boxes = findBoxes();
        L("__mineruScroll: boxes=", boxes.length, "pinned=", pinned);

        if (boxes.length) {
          // Boxes exist (even off-screen) → single scrollTop. No page-jump first.
          scrollOnce(boxes);
          return;
        }

        // No overlay nodes yet (page never built). Navigate once, then scroll once.
        try { viewer.scrollPageIntoView({ pageNumber: (pageIndex|0) + 1 }); } catch(e) {}
        var tries = 0;
        function retry() {
          if (!alive()) return;
          var again = findBoxes();
          if (again.length) {
            scrollOnce(again);
            return;
          }
          if (++tries < 8) setTimeout(retry, 50);
          else L("__mineruScroll: no overlay boxes for", pinned);
        }
        setTimeout(retry, 50);
      }

      // rAF: wait one frame for pin class paint; still only one scroll.
      if (pdfWin.requestAnimationFrame) pdfWin.requestAnimationFrame(run);
      else setTimeout(run, 0);
    } catch(e) {
      L("__mineruScroll error:", String(e));
    }
  };

  // Initial build only if not already present.
  if (!view.__mineruOverlayReady) {
    view.__mineruOverlayReady = true;
    rebuildAll();
  } else {
    paintClasses();
  }
})(view, hooks)
`;

/** Strip an Xray wrapper if present, else return as-is. */
function waive(obj: any): any {
  try {
    return getCu().waiveXrays(obj);
  } catch {
    return obj;
  }
}

/** Compile the overlay body into the reader window's content compartment. */
function compileOverlay(cw: any): any {
  if (!cw || !cw.wrappedJSObject) return null;
  const body = OVERLAY_BODY
    .replaceAll("__STYLE_ID__", STYLE_ID)
    .replaceAll("__OVERLAY_CLASS__", OVERLAY_CLASS)
    .replaceAll("__BOX_CLASS__", BOX_CLASS);
  try {
    return new cw.wrappedJSObject.Function("view", "hooks", body);
  } catch (e) {
    ztoolkit.log("[MinerU] compile overlay failed", e);
    return null;
  }
}

/** Build a `hooks` object (in the reader's compartment) that bridges content
 *  DOM events back to chrome callbacks, and lets content query block data /
 *  merge partners / pin+hover state. */
function makeHooks(cw: any, state: OverlayState): any {
  const hooks = {
    log: (...args: any[]) => {
      try {
        // Stringify to avoid Xray serialization issues with content objects.
        ztoolkit.log("[MinerU][content]", args.map((a) => {
          if (typeof a === "object" && a !== null) {
            try { return JSON.stringify(a); } catch { return String(a); }
          }
          return String(a);
        }).join(" "));
      } catch {}
    },
    blocksForPage: (page: number) => {
      const recs = state.blocksByPage.get(page) || [];
      // Clone block data (id/type/page/bbox only) into the content compartment
      // so content code can index it without Xray errors.
      const plain = recs.map((b) => ({ id: b.id, type: b.type, page: b.page, bbox: b.bbox.slice() }));
      return getCu().cloneInto(plain, cw);
    },
    partnersOf: (id: number) => {
      const arr = state.mergeByBlock.get(id) || [];
      return getCu().cloneInto(arr, cw);
    },
    getPinned: () => (state.pinnedId === null ? -1 : state.pinnedId),
    getHover: () => (state.hoverId === null ? -1 : state.hoverId),
    setHover: (id: number) => {
      // When block highlight is off: ignore hover enter/leave so PDF boxes
      // themselves never light up on mouse move. Click flash still uses pin.
      if (getPref("blockHighlightEnabled") === false) {
        if (state.hoverId !== null) {
          state.hoverId = null;
        }
        return;
      }
      state.hoverId = id === -1 ? null : id;
      if (id !== -1) state.onBoxHover(id);
      else state.onBoxLeave();
    },
    setPinned: (id: number) => {
      ztoolkit.log("[MinerU] hooks.setPinned called with id:", id);
      state.pinnedId = id;
      ztoolkit.log("[MinerU] state.pinnedId set to:", state.pinnedId);
      ztoolkit.log("[MinerU] calling onBoxClick...");
      state.onBoxClick(id);
      ztoolkit.log("[MinerU] onBoxClick completed");
    },
  };
  // exportFunctions so content can call them across the Xray boundary.
  return getCu().cloneInto(hooks, cw, {
    cloneFunctions: true,
    wrapReflectors: true,
  });
}

/** Force a rebuild on all (primary + secondary) views of a reader. */
function rebuildReaderViews(reader: any, state: OverlayState): void {
  try {
    const cw = reader?._iframeWindow;
    ztoolkit.log("[MinerU] rebuildReaderViews: cw?", !!cw, "wrappedJSObject?", !!(cw?.wrappedJSObject));
    const fn = compileOverlay(cw);
    if (!fn) {
      ztoolkit.log("[MinerU] rebuildReaderViews: compileOverlay returned null");
      return;
    }
    ztoolkit.log("[MinerU] rebuildReaderViews: compiled fn", typeof fn);
    const ir = waive(reader._internalReader);
    ztoolkit.log("[MinerU] rebuildReaderViews: ir?", !!ir, "_primaryView?", !!(ir?._primaryView));
    if (!ir) return;
    let hooks: any = null;
    try {
      hooks = makeHooks(cw, state);
      ztoolkit.log("[MinerU] rebuildReaderViews: hooks built", !!hooks);
    } catch (e) {
      ztoolkit.log("[MinerU] rebuildReaderViews: makeHooks error", String(e), (e as any)?.stack);
      return;
    }
    for (const rawView of [ir._primaryView, ir._secondaryView]) {
      if (!rawView) continue;
      try {
        ztoolkit.log("[MinerU] rebuildReaderViews: running overlay on view, _iframeWindow?", !!(rawView?._iframeWindow));
        fn(waive(rawView), hooks);
        ztoolkit.log("[MinerU] rebuildReaderViews: overlay run OK on view");
      } catch (e) {
        ztoolkit.log("[MinerU] overlay view run error", String(e), (e as any)?.stack);
      }
    }
  } catch (e) {
    ztoolkit.log("[MinerU] rebuildReaderViews error", String(e), (e as any)?.stack);
  }
}

/**
 * Inject overlays into the native reader. Resolves once the first pass is done;
 * keeps a poll so late-rendering pages get overlays too, and self-cleans when
 * the reader tab closes.
 */
export async function injectOverlay(
  reader: any,
  paperData: any,
  hooks: {
    onBoxClick: (blockId: number) => void;
    onBoxHover: (blockId: number) => void;
    onBoxLeave: () => void;
  },
): Promise<void> {
  ztoolkit.log("[MinerU] injectOverlay start, blocks:", paperData.blocks?.length);

  const blocks: BlockRef[] = (paperData.blocks || [])
    .filter((b: any) => b.bbox && b.bbox.length === 4)
    .map((b: any) => ({ id: b.id, type: b.type, page: b.page, bbox: b.bbox, pageWidth: 0, pageHeight: 0 }));
  const byId = new Map<number, BlockRef>();
  const blocksByPage = new Map<number, BlockRef[]>();
  for (const b of blocks) {
    byId.set(b.id, b);
    if (!blocksByPage.has(b.page)) blocksByPage.set(b.page, []);
    blocksByPage.get(b.page)!.push(b);
  }
  const mergeByBlock = new Map<number, number[]>();
  for (const pair of paperData.mergePairs || []) {
    const [a, b] = pair as [number, number];
    if (!mergeByBlock.has(a)) mergeByBlock.set(a, []);
    if (!mergeByBlock.has(b)) mergeByBlock.set(b, []);
    mergeByBlock.get(a)!.push(b);
    mergeByBlock.get(b)!.push(a);
  }

  const state: OverlayState = {
    reader,
    blocks,
    byId,
    blocksByPage,
    mergeByBlock,
    pinnedId: null,
    hoverId: null,
    ...hooks,
    pollTimer: null,
  };
  states.set(reader, state);

  // Wait for the reader's outer window + internal reader to be ready, then for
  // the pdf.js viewer to be loaded inside the nested iframe.
  await waitForReaderReady(reader);
  ztoolkit.log("[MinerU] reader ready, building overlay");
  rebuildReaderViews(reader, state);

  // Periodic safety net: liveness + page-count growth only.
  // Never use chrome-side querySelector for overlay presence — Xray makes it
  // miss content-compartment nodes and caused full rebuild every 2s.
  // Per-page boxes are maintained by pdf.js bus (pagerendered) inside content.
  const poll = () => {
    if (!states.has(reader)) return;
    const alive = ((Zotero.Reader as any)?._readers || []).some(
      (r: any) => r === reader || r?.itemID === reader?.itemID,
    );
    if (!alive) {
      teardownOverlay(reader);
      return;
    }
    try {
      const ir = waive(reader?._internalReader);
      const view = ir && (ir._primaryView || ir._secondaryView);
      if (!view) return;
      const pdfWin = view._iframeWindow;
      const viewer =
        pdfWin &&
        pdfWin.PDFViewerApplication &&
        pdfWin.PDFViewerApplication.pdfViewer;
      const n = (viewer && viewer._pages && viewer._pages.length) || 0;
      const prev = Number(view.__mineruPolledPageCount || 0);
      if (n <= prev) return;
      view.__mineruPolledPageCount = n;
      // Prefer content rebuild (idempotent paint of new pages).
      if (typeof view.__mineruRebuild === "function") {
        try {
          view.__mineruRebuild();
        } catch (e) {
          ztoolkit.log("[MinerU] poll __mineruRebuild error", e);
        }
        return;
      }
      // Overlay not injected yet on this view.
      if (!view.__mineruOverlayReady) {
        ztoolkit.log("[MinerU] poll: overlay missing, inject once");
        rebuildReaderViews(reader, state);
      }
    } catch {}
  };
  state.pollTimer = setInterval(poll, 2000);
}

function waitForReaderReady(reader: any, timeoutMs = 15000): Promise<void> {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      try {
        const cw = reader?._iframeWindow;
        const ir = waive(reader?._internalReader);
        const view = ir && (ir._primaryView || ir._secondaryView);
        const pdfWin = view && view._iframeWindow;
        const viewer = pdfWin && pdfWin.PDFViewerApplication && pdfWin.PDFViewerApplication.pdfViewer;
        if (cw && viewer && viewer._pages && viewer._pages.length) {
          return resolve();
        }
      } catch {}
      if (Date.now() - start > timeoutMs) return resolve();
      setTimeout(check, 150);
    };
    check();
  });
}

/** Scroll the native PDF to a block's page + bbox.
 *  Uses the content-compartment __mineruScroll function to avoid Xray
 *  wrapper blocking access to viewer.scrollPageIntoView. */
export function scrollPdfToBlock(reader: any, page: number, _bbox: number[]): void {
  try {
    const ir = waive(reader?._internalReader);
    for (const view of [ir?._primaryView, ir?._secondaryView]) {
      if (view && typeof view.__mineruScroll === "function") {
        try {
          view.__mineruScroll(page);
          ztoolkit.log("[MinerU] scrollPdfToBlock: __mineruScroll called for page", page);
          return;
        } catch (e) {
          ztoolkit.log("[MinerU] scrollPdfToBlock: __mineruScroll error", String(e));
        }
      }
    }
    ztoolkit.log("[MinerU] scrollPdfToBlock: __mineruScroll not found on any view");
  } catch (e) {
    ztoolkit.log("[MinerU] scrollPdfToBlock error", e);
  }
}

/** Set pinned block. Null = unpin.
 *  skipScroll = true when the click originated from the PDF itself (user
 *  already views that page, only the panel needs to scroll). */
export function setOverlayPinned(reader: any, blockId: number | null, skipScroll = false): void {
  ztoolkit.log("[MinerU] setOverlayPinned called, blockId:", blockId, "skipScroll:", skipScroll);
  const state = states.get(reader);
  if (!state) {
    ztoolkit.log("[MinerU] setOverlayPinned: no state found");
    return;
  }
  state.pinnedId = blockId;
  ztoolkit.log("[MinerU] setOverlayPinned: state.pinnedId set to", state.pinnedId);
  if (blockId !== null && !skipScroll) {
    const b = state.byId.get(blockId);
    if (b) {
      ztoolkit.log("[MinerU] setOverlayPinned: scrolling to block", blockId, "page:", b.page);
      scrollPdfToBlock(reader, b.page, b.bbox);
    }
  }
  forcePaint(reader);
}

/** Set hovered block (hover from panel). Null = clear (respect pinned). */
export function setOverlayHover(reader: any, blockId: number | null): void {
  const state = states.get(reader);
  if (!state) return;
  state.hoverId = blockId;
  forcePaint(reader);
}

/** Tell the content-side overlay to repaint classes. */
function forcePaint(reader: any): void {
  ztoolkit.log("[MinerU] forcePaint called");
  try {
    const ir = waive(reader?._internalReader);
    ztoolkit.log("[MinerU] forcePaint: ir?", !!ir);
    for (const view of [ir?._primaryView, ir?._secondaryView]) {
      if (view && view.__mineruPaint) {
        ztoolkit.log("[MinerU] forcePaint: calling __mineruPaint");
        try { view.__mineruPaint(); } catch (e) {
          ztoolkit.log("[MinerU] forcePaint: __mineruPaint error", String(e));
        }
      } else {
        ztoolkit.log("[MinerU] forcePaint: view.__mineruPaint not found");
      }
    }
  } catch (e) {
    ztoolkit.log("[MinerU] forcePaint error", String(e));
  }
}

/** Backward-compat alias. */
export function highlightOverlayBox(reader: any, blockId: number): void {
  setOverlayHover(reader, blockId);
}

/** Remove overlays + listeners for a reader. */
export function teardownOverlay(reader: any): void {
  const state = states.get(reader);
  if (!state) return;
  if (state.pollTimer) clearInterval(state.pollTimer);
  // Remove injected style + boxes from all views' pdf.js documents.
  try {
    const ir = waive(reader?._internalReader);
    for (const view of [ir?._primaryView, ir?._secondaryView]) {
      if (!view) continue;
      const pdfWin = view.__iframeWindow || view._iframeWindow;
      const doc = pdfWin && pdfWin.document;
      if (doc) {
        doc.querySelectorAll(`.${OVERLAY_CLASS}`).forEach((el: any) => el.remove());
        doc.getElementById(STYLE_ID)?.remove();
      }
    }
  } catch {}
  states.delete(reader);
}