/* ============================================================
   MinerU reader sidenav panel — shared.js (state + DOM helpers)
   Loaded as classic scripts (shared global scope). See docs/architecture.md.
   ============================================================ */

const $ = (s) => document.querySelector(s);

/** Sanitize HTML with DOMPurify and assign into el. */
function setHTML(el, html) {
  const clean = window.DOMPurify.sanitize(html, {
    ADD_TAGS: [
      "math", "mi", "mo", "mn", "msup", "msub", "mfrac", "mrow", "mover",
      "munder", "munderover", "msqrt", "mroot", "mtable", "mtr", "mtd",
      "mtext", "mspace", "annotation", "semantics",
    ],
    ADD_ATTR: [
      "xmlns", "display", "mathvariant", "stretchy", "fence", "separator",
      "lspace", "rspace", "linethickness", "columnalign", "rowalign",
      "columnspacing", "rowspacing", "src", "loading", "alt", "class",
    ],
    ALLOW_UNKNOWN_PROTOCOLS: true,
  });
  const doc = new DOMParser().parseFromString(clean, "text/html");
  el.replaceChildren();
  el.append(...doc.body.childNodes);
}

/** Scroll a block into the panel scroller reliably.
 *  Prefer explicit math over scrollIntoView — nested overflow + scroll-margin
 *  often makes block:"center" land off-center for merged/tall blocks. */
function scrollInstant(el, block = "center") {
  if (!el) return;
  const scroller = $("#contentScroll");
  if (!scroller || !scroller.contains(el)) {
    try {
      el.scrollIntoView({ behavior: "instant", block, inline: "nearest" });
    } catch {}
    return;
  }

  const sRect = scroller.getBoundingClientRect();
  const eRect = el.getBoundingClientRect();
  // Element top relative to scroller content.
  const elTop = eRect.top - sRect.top + scroller.scrollTop;
  const elHeight = eRect.height;
  const viewH = scroller.clientHeight;
  const maxScroll = Math.max(0, scroller.scrollHeight - viewH);

  let next = scroller.scrollTop;
  if (block === "center") {
    // Center the element; for very tall blocks, pin near the top with a small pad
    // so the start of the merged paragraph is readable.
    if (elHeight >= viewH * 0.85) {
      next = elTop - 16;
    } else {
      next = elTop - viewH / 2 + elHeight / 2;
    }
  } else if (block === "start") {
    next = elTop - 16;
  } else {
    // nearest: only scroll if outside the visible range
    const elBottom = elTop + elHeight;
    const viewTop = scroller.scrollTop;
    const viewBottom = viewTop + viewH;
    if (elTop >= viewTop + 8 && elBottom <= viewBottom - 8) return;
    if (elTop < viewTop) next = elTop - 16;
    else next = elBottom - viewH + 16;
  }

  scroller.scrollTop = Math.max(0, Math.min(next, maxScroll));
}

const state = {
  data: null,
  blocks: [], // {block, el}
  byId: new Map(), // id -> {block, el}
  blocksByPage: new Map(),
  activeId: null,
  pinnedId: null,
  mergeByBlock: new Map(), // blockId -> [partnerIds]
};

const translationState = {
  isTranslating: false,
  translatedMarkdown: null,
  translatedBlocks: null,
  showOriginal: true,
  customRequirements: "",
};

let _appliedBlockIds = new Set();
const _translationCache = new Map(); // in-memory fallback
const _imgBlobCache = new Map();
