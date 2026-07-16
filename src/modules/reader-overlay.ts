/**
 * Inject MinerU bbox overlays into Zotero's native PDF reader (pdf.js).
 *
 * The native reader renders each PDF page as a `.page` div inside
 * `reader._iframeWindow.PDFViewerApplication.pdfViewer`. We append a
 * transparent overlay layer per page and draw colored boxes from the MinerU
 * block bboxes (1000-space, top-left y-down), converting via the page view's
 * viewport — the same math the old self-drawn viewer used.
 *
 * Zoom/re-render invalidates the page DOM, so we rebuild overlays on the
 * pdf.js `textlayerrendered` / `pagerendered` events and re-check
 * `isConnected`.
 *
 * NOTE: this uses internal pdf.js / Zotero reader APIs (`_iframeWindow`).
 * They are not part of a stable public API and may change between Zotero
 * versions, but this is the established pattern used by plugins that draw on
 * the reader (zotero-keyword-highlighter, zotero-smart-highlighter, etc.).
 */

const OVERLAY_CLASS = "mineru-overlay";
const BOX_CLASS = "mineru-block-box";
const OVERLAY_STYLE_ID = "mineru-overlay-style";

interface BlockRef {
  id: number;
  type: string;
  page: number;
  bbox: number[]; // [x0,y0,x1,y1] in 1000-space
}

interface OverlayState {
  reader: any;
  blocks: BlockRef[];
  onBoxClick: (blockId: number) => void;
  installed: boolean;
  useEventBus: boolean;
  pollTimer: any | null;
  renderedHandler: ((e: any) => void) | null;
}

const states = new WeakMap<object, OverlayState>();

function ensureStyle(iframeWindow: Window): void {
  const doc = iframeWindow.document;
  if (doc.getElementById(OVERLAY_STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = OVERLAY_STYLE_ID;
  style.textContent = `
    .${OVERLAY_CLASS} {
      position: absolute; top: 0; left: 0; width: 100%; height: 100%;
      pointer-events: none; z-index: 30;
    }
    .${BOX_CLASS} {
      position: absolute; pointer-events: auto; cursor: pointer;
      border: 1.5px solid rgba(33,150,243,0.0);
      background: rgba(33,150,243,0.0);
      transition: background 0.12s, border-color 0.12s;
      box-sizing: border-box;
    }
    .${BOX_CLASS}:hover {
      background: rgba(33,150,243,0.12);
      border-color: rgba(33,150,243,0.8);
    }
    .${BOX_CLASS}.active {
      background: rgba(255,193,7,0.22);
      border-color: rgba(255,152,0,0.95);
    }
  `;
  doc.head?.appendChild(style);
}

/** Convert a 1000-space bbox to css px on a pdf.js page view. */
function bboxToCss(
  bbox: number[],
  pageWidth: number,
  pageHeight: number,
  viewport: any,
): { left: number; top: number; width: number; height: number } {
  const [x0, y0, x1, y1] = bbox;
  const left = (x0 / 1000) * pageWidth;
  const right = (x1 / 1000) * pageWidth;
  const top = (y0 / 1000) * pageHeight;
  const bottom = (y1 / 1000) * pageHeight;
  // pdf.js viewport expects PDF user space (bottom-left, y-up)
  const r = viewport.convertToViewportRectangle([
    left,
    pageHeight - bottom,
    right,
    pageHeight - top,
  ]);
  const vx0 = Math.min(r[0], r[2]);
  const vy0 = Math.min(r[1], r[3]);
  return {
    left: vx0,
    top: vy0,
    width: Math.abs(r[2] - r[0]),
    height: Math.abs(r[3] - r[1]),
  };
}

function getIframeWindow(reader: any): Window | null {
  try {
    return reader?._iframeWindow ?? null;
  } catch {
    return null;
  }
}

/**
 * Zotero runs pdf.js in a content-privileged compartment. Accessing content-defined
 * objects (PDFViewerApplication, pageView.viewport, ...) from chrome code returns
 * Xray wrappers under which those properties are invisible. Unwrap via
 * wrappedJSObject (standard for cross-realm access — same pattern as
 * papersgpt-for-zotero / zotero-actions-tags). Falls back to direct access if no
 * Xray is present (e.g. same-compartment).
 */
function unwrap(obj: any): any {
  if (!obj) return obj;
  return (obj as any).wrappedJSObject ?? obj;
}

/** Unwrapped iframe window (content compartment). */
function getContentWindow(reader: any): any | null {
  const w = getIframeWindow(reader);
  return w ? unwrap(w) : null;
}

function getViewer(reader: any): any | null {
  try {
    const w = getContentWindow(reader);
    return w?.PDFViewerApplication?.pdfViewer ?? null;
  } catch {
    return null;
  }
}

function getContentDocument(reader: any): Document | null {
  try {
    return getIframeWindow(reader)?.document ?? null;
  } catch {
    return null;
  }
}

/** Build the overlay layer for a single pdf.js page div. */
function buildPageOverlay(
  pageDiv: any,
  pageView: any,
  state: OverlayState,
  contentDoc: Document,
): number {
  let layer = pageDiv.querySelector(`.${OVERLAY_CLASS}`) as HTMLElement | null;
  if (!layer) {
    layer = contentDoc.createElement("div");
    layer.className = OVERLAY_CLASS;
    pageDiv.appendChild(layer);
  } else if (!layer.isConnected) {
    pageDiv.appendChild(layer);
  }
  layer.replaceChildren();

  const pageNumber = pageView.pageNumber - 1; // MinerU page index is 0-based
  const viewport = pageView.viewport;
  if (!viewport) return 0;
  // pdf.js page width/height in PDF user space:
  const pageWidth = viewport.width / (viewport.scale || 1);
  const pageHeight = viewport.height / (viewport.scale || 1);

  let drawn = 0;
  let matchedBlockPages: number[] = [];
  for (const b of state.blocks) {
    matchedBlockPages.push(b.page);
    if (b.page !== pageNumber) continue;
    const css = bboxToCss(b.bbox, pageWidth, pageHeight, viewport);
    const box = contentDoc.createElement("div");
    box.className = BOX_CLASS;
    box.style.left = `${css.left}px`;
    box.style.top = `${css.top}px`;
    box.style.width = `${css.width}px`;
    box.style.height = `${css.height}px`;
    box.setAttribute("data-block-id", String(b.id));
    box.title = b.type;
    box.addEventListener("click", (e: Event) => {
      e.stopPropagation();
      state.onBoxClick(b.id);
    });
    layer.appendChild(box);
    drawn++;
  }
  if (pageView.pageNumber <= 3) {
    ztoolkit.log(
      "[MinerU] buildPageOverlay debug pageNumber",
      pageView.pageNumber,
      "matchedBlockPages sample",
      matchedBlockPages.slice(0, 5),
      "drawn",
      drawn,
    );
  }
  return drawn;
}

/** Rebuild overlays for every currently-mounted page. */
function rebuildAll(state: OverlayState): void {
  const viewer = getViewer(state.reader);
  const contentWin = getContentWindow(state.reader);
  const contentDoc = getContentDocument(state.reader);
  if (!viewer || !contentWin || !contentDoc) {
    ztoolkit.log("[MinerU] rebuildAll skipped: viewer/contentWin/contentDoc missing");
    return;
  }
  ensureStyle(contentWin);
  const pages = viewer._pages || [];
  let pageCount = 0;
  let boxCount = 0;
  for (const pageView of pages) {
    if (!pageView?.div) continue;
    pageCount++;
    const n = buildPageOverlay(pageView.div, pageView, state, contentDoc);
    boxCount += n;
  }
  if (pageCount > 0 && state.blocks.length > 0) {
    const firstBlockPages = state.blocks.slice(0, 5).map((b) => b.page);
    ztoolkit.log("[MinerU] overlay debug pages", pages.length, "firstBlockPages", firstBlockPages);
  }
  ztoolkit.log(
    `[MinerU] overlay rebuild: ${pageCount} pages mounted, ${boxCount} boxes drawn`,
  );
}

/**
 * Inject overlays into the native reader. Resolves once the first pass is done;
 * keeps a listener so zoom / re-render rebuilds the overlays.
 */
export async function injectOverlay(
  reader: any,
  paperData: any,
  onBoxClick: (blockId: number) => void,
): Promise<void> {
  ztoolkit.log(
    "[MinerU] injectOverlay start, blocks:",
    paperData.blocks?.length,
  );
  const blocks: BlockRef[] = (paperData.blocks || [])
    .filter((b: any) => b.bbox && b.bbox.length === 4)
    .map((b: any) => ({
      id: b.id,
      type: b.type,
      page: b.page,
      bbox: b.bbox,
    }));
  ztoolkit.log("[MinerU] overlay candidate blocks:", blocks.length);

  const state: OverlayState = {
    reader,
    blocks,
    onBoxClick,
    installed: false,
    useEventBus: false,
    pollTimer: null,
    renderedHandler: null,
  };
  states.set(reader, state);

  // Wait for the pdf.js viewer to exist, then do the first pass.
  await waitForViewer(reader);
  ztoolkit.log("[MinerU] pdf.js viewer ready");

  // Rebuild on page render / text-layer events (covers zoom, scroll-in).
  // Use the pdf.js eventBus instead of DOM events; "pagerendered" does not
  // always bubble to the window in Zotero's pdf.js fork.
  const contentWin = getContentWindow(reader);
  const viewerApp = contentWin?.PDFViewerApplication;
  const eventBus = viewerApp?.eventBus;
  if (eventBus) {
    const handler = () => rebuildAll(state);
    state.renderedHandler = handler;
    state.useEventBus = true;
    eventBus.on("pagerendered", handler);
    eventBus.on("textlayerrendered", handler);
    eventBus.on("pagesloaded", handler);
    eventBus.on("scalechanging", handler);
    eventBus.on("zoomin", handler);
    eventBus.on("zoomout", handler);
    state.installed = true;
    ztoolkit.log("[MinerU] overlay eventBus listeners installed");
  } else {
    ztoolkit.log("[MinerU] PDFViewerApplication.eventBus not available, using DOM fallback");
    if (contentWin) {
      const handler = () => rebuildAll(state);
      state.renderedHandler = handler;
      contentWin.addEventListener("pagerendered", handler);
      contentWin.addEventListener("textlayerrendered", handler);
      state.installed = true;
    }
  }

  // Do first build after pages are loaded (may still be empty if called early).
  rebuildAll(state);
  // Also rebuild once pages have finished loading, for large/lazy PDFs.
  if (eventBus) {
    const oneShot = () => {
      rebuildAll(state);
      eventBus.off("pagesloaded", oneShot);
    };
    eventBus.on("pagesloaded", oneShot);
  }

  // Periodic safety net: rebuild if pages mount later (large PDFs), and
  // self-clean when the reader tab is closed (no readerClose event exists).
  const ZoteroReader = reader?.constructor && Zotero.Reader;
  state.pollTimer = contentWin?.setInterval?.(() => {
    if (!states.has(reader)) return;
    const alive = (ZoteroReader?._readers || []).some(
      (r: any) => r === reader || r?.itemID === reader?.itemID,
    );
    if (!alive) {
      teardownOverlay(reader);
      return;
    }
    rebuildAll(state);
  }, 1500);
}

function waitForViewer(reader: any, timeoutMs = 10000): Promise<void> {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      if (getViewer(reader)) return resolve();
      if (Date.now() - start > timeoutMs) return resolve();
      setTimeout(check, 120);
    };
    check();
  });
}

/** Scroll the native PDF to a block's page + bbox. */
export function scrollPdfToBlock(
  reader: any,
  page: number,
  bbox: number[],
): void {
  const viewer = getViewer(reader);
  const contentDoc = getContentDocument(reader);
  if (!viewer || !contentDoc) return;
  ztoolkit.log("[MinerU] scrollPdfToBlock", { page, bbox });
  const pageView = (viewer._pages || []).find(
    (pv: any) => pv.pageNumber - 1 === page,
  );
  if (!pageView) {
    ztoolkit.log("[MinerU] scrollPdfToBlock: page not found", page);
    return;
  }
  const viewport = pageView.viewport;
  if (!viewport) return;
  const pageWidth = viewport.width / (viewport.scale || 1);
  const pageHeight = viewport.height / (viewport.scale || 1);
  const css = bboxToCss(bbox, pageWidth, pageHeight, viewport);
  // scrollPageIntoView expects { pageNumber, destArray }
  try {
    viewer.scrollPageIntoView({
      pageNumber: pageView.pageNumber,
      destArray: [
        null,
        { name: "XYZ" },
        css.left + css.width / 2,
        viewport.height - css.top,
        null,
      ],
    });
    ztoolkit.log("[MinerU] scrollPageIntoView called", pageView.pageNumber);
  } catch (e) {
    // fallback: just set the current page
    ztoolkit.log("[MinerU] scrollPageIntoView failed", e);
    viewer.currentPageNumber = pageView.pageNumber;
  }
}

/** Highlight the overlay box for a block (called when panel selects a block). */
export function highlightOverlayBox(reader: any, blockId: number): void {
  const contentDoc = getContentDocument(reader);
  if (!contentDoc) return;
  contentDoc.querySelectorAll(`.${BOX_CLASS}.active`).forEach((el) =>
    el.classList.remove("active"),
  );
  const box = contentDoc.querySelector(
    `.${BOX_CLASS}[data-block-id="${blockId}"]`,
  );
  if (box) box.classList.add("active");
}

/** Remove overlays + listeners for a reader. */
export function teardownOverlay(reader: any): void {
  const state = states.get(reader);
  if (!state) return;
  const contentWin = getContentWindow(reader);
  const contentDoc = getContentDocument(reader);
  const eventBus = contentWin?.PDFViewerApplication?.eventBus;
  if (state.renderedHandler) {
    if (state.useEventBus && eventBus) {
      eventBus.off("pagerendered", state.renderedHandler);
      eventBus.off("textlayerrendered", state.renderedHandler);
      eventBus.off("pagesloaded", state.renderedHandler);
      eventBus.off("scalechanging", state.renderedHandler);
      eventBus.off("zoomin", state.renderedHandler);
      eventBus.off("zoomout", state.renderedHandler);
    } else if (contentWin) {
      contentWin.removeEventListener("pagerendered", state.renderedHandler);
      contentWin.removeEventListener("textlayerrendered", state.renderedHandler);
    }
  }
  if (state.pollTimer) contentWin?.clearInterval?.(state.pollTimer);
  if (contentDoc) {
    contentDoc.querySelectorAll(`.${OVERLAY_CLASS}`).forEach((el) => el.remove());
    contentDoc.getElementById(OVERLAY_STYLE_ID)?.remove();
  }
  states.delete(reader);
}
