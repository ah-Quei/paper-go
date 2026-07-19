/* ============================================================
   MinerU translation sidebar panel (Plan A — native reader)
   Renders extracted content blocks + AI translation. Communicates
   with the chrome host via postMessage for:
     - file I/O (translation cache)
     - block click → scroll native PDF to block bbox
     - PDF bbox click → highlight block here
   ============================================================ */

const $ = (s) => document.querySelector(s);

/* Set HTML content safely: sanitize with DOMPurify, then attach via DOMParser. */
function setHTML(el, html) {
  // Debug: log first 3 blocks to see what formula format is used
  if (!window._setHTMLCount) window._setHTMLCount = 0;
  if (window._setHTMLCount < 3) {
    console.log(`[setHTML] Block ${window._setHTMLCount} original HTML:`, html);
    window._setHTMLCount++;
  }
  
  const clean = window.DOMPurify.sanitize(html, {
    // Preserve MathML tags and attributes
    ADD_TAGS: ['math', 'mi', 'mo', 'mn', 'msup', 'msub', 'mfrac', 'mrow', 'mover', 'munder', 'munderover', 'msqrt', 'mroot', 'mtable', 'mtr', 'mtd', 'mtext', 'mspace', 'annotation', 'semantics'],
    ADD_ATTR: ['xmlns', 'display', 'mathvariant', 'stretchy', 'fence', 'separator', 'lspace', 'rspace', 'linethickness', 'columnalign', 'rowalign', 'columnspacing', 'rowspacing', 'src', 'loading', 'alt', 'class'],
    // Keep relative / file: image paths used by MinerU assets
    ALLOW_UNKNOWN_PROTOCOLS: true,
  });
  
  if (window._setHTMLCount <= 3 && window._setHTMLCount > 0) {
    console.log(`[setHTML] Block ${window._setHTMLCount - 1} sanitized HTML:`, clean);
  }
  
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

/* ---------- ready / init ---------- */
function onReady(cb) {
  const check = () => {
    if (
      document.readyState !== "loading" &&
      window.renderMathInElement &&
      window.DOMPurify
    )
      cb();
    else setTimeout(check, 40);
  };
  check();
}
onReady(() => waitForPaperData().then(init));

/* The host injects window.PAPER_DATA from chrome code. It may arrive after the
   panel scripts have finished loading (the iframe can still be at about:blank
   when onAsyncRender fires), so poll for it instead of failing immediately. */
function waitForPaperData(timeoutMs = 15000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      if (window.PAPER_DATA) return resolve();
      if (Date.now() - start > timeoutMs) return resolve();
      setTimeout(check, 60);
    };
    check();
  });
}

function init() {
  state.data = window.PAPER_DATA;
  if (!state.data) {
    $("#contentBody").textContent = "数据加载失败（PAPER_DATA 未注入）。";
    return;
  }
  // Match PDF reader theme (Original / Snow / Sepia / Dark / Black / custom).
  applyReaderTheme(
    window.READER_THEME || state.data.readerTheme || null,
  );
  $("#paperTitle").textContent = state.data.title || "Untitled";
  buildMergeIndex();
  renderContentPreview();
  bindTranslationControls();
  checkAndLoadCachedTranslation();
  // Listen for messages from the chrome host (PDF overlay ↔ panel)
  window.addEventListener("message", onHostMessage);
}

/* ---------- theme sync with PDF reader ---------- */
function relativeLuminance(hex) {
  const h = String(hex || "").replace("#", "");
  if (h.length !== 3 && h.length !== 6) return 1;
  const full =
    h.length === 3 ? h[0] + h[0] + h[1] + h[1] + h[2] + h[2] : h;
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  const lin = (c) =>
    c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function mixHex(a, b, t) {
  const parse = (hex) => {
    const h = String(hex || "").replace("#", "");
    const full =
      h.length === 3 ? h[0] + h[0] + h[1] + h[1] + h[2] + h[2] : h;
    if (full.length !== 6) return null;
    return [
      parseInt(full.slice(0, 2), 16),
      parseInt(full.slice(2, 4), 16),
      parseInt(full.slice(4, 6), 16),
    ];
  };
  const A = parse(a);
  const B = parse(b);
  if (!A || !B) return a;
  const m = (i) => Math.round(A[i] * (1 - t) + B[i] * t);
  const to = (n) => n.toString(16).padStart(2, "0");
  return `#${to(m(0))}${to(m(1))}${to(m(2))}`;
}

/** Apply PDF reader theme colors to the markdown panel. */
function applyReaderTheme(theme) {
  if (!theme || !theme.background || !theme.foreground) return;
  const bg = theme.background;
  const fg = theme.foreground;
  const scheme =
    theme.colorScheme ||
    (relativeLuminance(bg) > relativeLuminance(fg) ? "light" : "dark");
  const root = document.documentElement;
  root.dataset.theme = theme.id || "original";
  root.dataset.colorScheme = scheme;

  // Reading surface = PDF page background; chrome slightly offset for depth.
  const chromeBg =
    scheme === "dark" ? mixHex(bg, "#000000", 0.12) : mixHex(bg, "#000000", 0.04);
  const border = mixHex(fg, bg, 0.82);
  const muted = mixHex(fg, bg, 0.35);
  const faint = mixHex(fg, bg, 0.55);
  const soft =
    scheme === "dark" ? mixHex(bg, fg, 0.12) : mixHex(bg, fg, 0.08);
  const codeBg =
    scheme === "dark" ? mixHex(bg, "#000000", 0.25) : mixHex(bg, "#000000", 0.04);

  root.style.setProperty("--bg", chromeBg);
  root.style.setProperty("--panel", bg);
  root.style.setProperty("--border", border);
  root.style.setProperty("--text", fg);
  root.style.setProperty("--text-muted", muted);
  root.style.setProperty("--text-faint", faint);
  root.style.setProperty("--accent-soft", soft);
  root.style.setProperty("--code-bg", codeBg);
  // Keep accents readable on both light and dark surfaces.
  if (scheme === "dark") {
    root.style.setProperty("--accent", "#7aa2ff");
    root.style.setProperty("--accent-green", "#4ade80");
    root.style.setProperty("--accent-red", "#f87171");
  } else {
    root.style.setProperty("--accent", "#2563eb");
    root.style.setProperty("--accent-green", "#16a34a");
    root.style.setProperty("--accent-red", "#dc2626");
  }
  syncHighlightTheme(scheme);
}

/* ---------- content rendering ----------
   English and Chinese share the SAME render path. Translation only swaps text
   content inside the original HTML structure (tags, images, tables stay). */

const MEDIA_TYPES = new Set(["image", "chart", "table", "code"]);

/** Strip AI artifacts so we never let the model change document structure. */
function normalizeTranslatedText(text) {
  if (text == null) return "";
  let t = String(text).trim();
  // Remove fenced code wrappers models sometimes add
  t = t.replace(/^```(?:\w+)?\s*/g, "").replace(/\s*```$/g, "");
  // Strip model-facing meta hints some models echo into the translation:
  //   <!-- 这是标题 -->  or  <!-- META: ... -->
  t = t.replace(/<!--[\s\S]*?-->/g, "");
  // If model returned HTML, keep text only — structure comes from originalHtml.
  if (/<[a-zA-Z][^>]*>/.test(t)) {
    t = stripHtmlToText(t);
  }
  // Strip markdown headings / bold that would otherwise look "like a title"
  t = t.replace(/^#{1,6}\s+/gm, "");
  t = t.replace(/\*\*(.+?)\*\*/g, "$1");
  t = t.replace(/__(.+?)__/g, "$1");
  return t.trim();
}

function stripHtmlToText(html) {
  try {
    const doc = new DOMParser().parseFromString(html || "", "text/html");
    return (doc.body.textContent || "").trim();
  } catch {
    return String(html || "")
      .replace(/<[^>]+>/g, "")
      .trim();
  }
}

/**
 * Inject translated text into the original block HTML, preserving structure.
 * paperBlock (from PAPER_DATA) is the source of truth for type/structure.
 */
function applyTranslationToHtml(originalHtml, translatedBlock, paperBlock) {
  if (!translatedBlock || translatedBlock.skipTranslation) {
    return originalHtml;
  }
  if (translatedBlock.hasTranslation === false) {
    return originalHtml;
  }
  const text = normalizeTranslatedText(translatedBlock.translatedText);
  if (!text) return originalHtml;

  const tempDoc = new DOMParser().parseFromString(
    originalHtml || "",
    "text/html",
  );
  const rootEl = tempDoc.body.firstElementChild;
  if (!rootEl) {
    return `<p></p>`;
  }

  const paperType = paperBlock?.type || "";
  const isMedia =
    MEDIA_TYPES.has(paperType) ||
    translatedBlock.type === "caption" ||
    rootEl.tagName === "FIGURE";

  if (isMedia) {
    // CRITICAL: never rootEl.textContent on figures — that deletes <img>/tables.
    const figcaption = rootEl.querySelector("figcaption");
    if (figcaption) figcaption.textContent = text;
    return rootEl.outerHTML;
  }

  // Text/title/ref: keep the original wrapper tag (h1/h2/p/...) so styles match
  // the English view. Only the text node content is replaced.
  rootEl.textContent = text;
  return rootEl.outerHTML;
}

function findTranslatedBlock(originalId) {
  const list = translationState.translatedBlocks;
  if (!list || !list.length) return null;
  const idNum = Number(originalId);
  // ONLY match originalId — blockId is a filtered index and collides with real ids.
  return list.find((tb) => Number(tb.originalId) === idNum) || null;
}

/**
 * Normalize cached translation rows for the current session.
 *
 * CRITICAL: always keep the stored originalId. Never rebind by filtered blockId
 * (0..N-1). That index is only valid for the translate-time API payload; after
 * reopen the filtered list can shift (headers hidden, code→table, empty skips)
 * and rebinding paints body text into titles / wrong PDF pairs.
 */
function normalizeCachedTranslations(cachedBlocks, filteredBlocks) {
  const byOriginalId = new Map(
    (filteredBlocks || []).map((b) => [Number(b.originalId), b]),
  );

  return (cachedBlocks || []).map((b, index) => {
    const blockId = Number(b.blockId !== undefined ? b.blockId : index);
    // Trust the saved originalId (content-list / paper block id).
    const originalId = Number(
      b.originalId !== undefined && b.originalId !== null
        ? b.originalId
        : blockId,
    );
    // Metadata only — same originalId, never a different block at same filter index.
    const current = byOriginalId.get(originalId) || null;
    const type = b.type || current?.type || "text";
    let translatedText =
      b.translatedText ||
      (b.translatedHtml ? stripHtmlToText(b.translatedHtml) : "") ||
      "";
    translatedText = normalizeTranslatedText(translatedText);
    const skipTranslation = !!(b.skipTranslation || current?.skipTranslation);
    const sourceContent = current?.content || "";
    const hasTranslation =
      skipTranslation ||
      (b.hasTranslation !== false &&
        !!translatedText &&
        translatedText !== sourceContent);
    return {
      blockId,
      originalId,
      type,
      paperType: b.paperType || current?.paperType || type,
      translatedText,
      skipTranslation,
      hasTranslation,
    };
  });
}

/** Resolve a PDF/content block id to a record that has a visible content element.
 *  Empty merge-fragment blocks have no .el; fall back to a merge partner. */
function resolveContentRecord(id) {
  const idNum = Number(id);
  const rec = state.byId.get(idNum) || state.byId.get(id);
  if (rec?.el) return rec;
  const partners = state.mergeByBlock.get(idNum) || state.mergeByBlock.get(id) || [];
  for (const pid of partners) {
    const pr = state.byId.get(pid);
    if (pr?.el) return pr;
  }
  return rec || null;
}

/** Capture a reading-position anchor before a full re-render.
 *  Prefer the first block near the top of the viewport (stable across EN/ZH
 *  length changes). Fall back to scroll ratio if no block is found. */
function captureScrollAnchor() {
  const scroller = $("#contentScroll");
  if (!scroller) return null;
  const maxScroll = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
  const ratio = scroller.scrollTop / maxScroll;
  const scrollerRect = scroller.getBoundingClientRect();
  // Aim a bit below the top so sticky header / padding doesn't skip the block.
  const targetY = scrollerRect.top + Math.min(72, scroller.clientHeight * 0.18);

  let id = null;
  let offsetFromViewportTop = 0;
  for (const rec of state.blocks) {
    if (!rec?.el) continue;
    const r = rec.el.getBoundingClientRect();
    // First block whose bottom is still below the target line.
    if (r.bottom >= targetY) {
      id = Number(rec.block.id);
      offsetFromViewportTop = r.top - scrollerRect.top;
      break;
    }
  }
  // If user is near the end, also remember pinned/active as a soft preference.
  const preferId =
    state.pinnedId !== null
      ? Number(state.pinnedId)
      : state.activeId !== null
        ? Number(state.activeId)
        : null;

  return {
    id,
    preferId,
    offsetFromViewportTop,
    ratio,
    scrollTop: scroller.scrollTop,
  };
}

/** Restore reading position after re-render (EN/ZH toggle, etc.). */
function restoreScrollAnchor(anchor) {
  const scroller = $("#contentScroll");
  if (!scroller || !anchor) return;

  const apply = () => {
    const tryId =
      anchor.id != null
        ? anchor.id
        : anchor.preferId != null
          ? anchor.preferId
          : null;
    const rec =
      tryId != null
        ? resolveContentRecord(tryId) || state.byId.get(Number(tryId))
        : null;
    if (rec?.el) {
      const scrollerRect = scroller.getBoundingClientRect();
      const r = rec.el.getBoundingClientRect();
      const currentOffset = r.top - scrollerRect.top;
      const desired =
        typeof anchor.offsetFromViewportTop === "number"
          ? anchor.offsetFromViewportTop
          : 0;
      scroller.scrollTop += currentOffset - desired;
      return;
    }
    // Fallback: proportional scroll (best-effort when block is gone).
    const maxScroll = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
    scroller.scrollTop =
      typeof anchor.ratio === "number"
        ? anchor.ratio * maxScroll
        : anchor.scrollTop || 0;
  };

  // One frame after layout; images may still load so caller may re-call.
  requestAnimationFrame(() => {
    apply();
    requestAnimationFrame(apply);
  });
}

function renderBlocks(useTranslation = false, options = {}) {
  const preserveScroll = options.preserveScroll !== false;
  const anchor = preserveScroll ? captureScrollAnchor() : null;

  const body = $("#contentBody");
  body.className = "content-body";
  body.replaceChildren();
  state.blocks = [];
  state.byId.clear();
  state.blocksByPage.clear();

  for (const b of state.data.blocks) {
    let htmlContent = b.html;
    if (useTranslation) {
      const tb = findTranslatedBlock(b.id);
      if (tb) htmlContent = applyTranslationToHtml(b.html, tb, b);
    }

    // Empty text fragments stay without a content element (merge partners).
    // Media blocks are never treated as empty even if caption is blank.
    const textOnly = (htmlContent || "").replace(/<[^>]+>/g, "").trim();
    const isEmpty =
      b.type === "text" && !textOnly && !MEDIA_TYPES.has(b.type);
    let div = null;
    if (!isEmpty) {
      div = document.createElement("div");
      div.className = `block block-${b.type}`;
      div.dataset.id = String(b.id);
      div.dataset.page = String(b.page);
      div.dataset.type = b.type;
      div.dataset.blockId = String(b.id);
      setHTML(div, htmlContent);
      body.append(div);
    }
    const rec = { block: b, el: div };
    state.blocks.push(rec);
    // Index by number so PDF messages (numeric ids) always hit.
    state.byId.set(Number(b.id), rec);
    if (!state.blocksByPage.has(b.page)) state.blocksByPage.set(b.page, []);
    state.blocksByPage.get(b.page).push(rec);
  }
  renderMath(body);
  highlightCode(body);
  bindBlockEvents();
  const imgsPromise = resolveImages(body);

  // Restore highlight after full re-render
  if (state.pinnedId !== null) setActiveClasses(state.pinnedId);
  else if (state.activeId !== null) setActiveClasses(state.activeId);

  // Keep the same reading place after EN/ZH (or other) re-renders.
  if (anchor) {
    restoreScrollAnchor(anchor);
    // Images can change heights — re-anchor once they settle.
    void Promise.resolve(imgsPromise).then(() => restoreScrollAnchor(anchor));
  }
}

function renderContentPreview(options = {}) {
  renderBlocks(!translationState.showOriginal, options);
}

/** Apply highlight.js to <pre><code class="language-xxx"> in the panel. */
function highlightCode(root) {
  const el = root || document;
  const nodes = el.querySelectorAll
    ? el.querySelectorAll("pre code")
    : [];
  if (!nodes.length) return;
  const hljs = window.hljs;
  if (!hljs || typeof hljs.highlightElement !== "function") {
    console.warn("[highlightCode] hljs not loaded");
    return;
  }
  nodes.forEach((block) => {
    try {
      // Re-highlight after EN/ZH re-render: clear previous hljs state.
      block.removeAttribute("data-highlighted");
      block.classList.remove("hljs");
      // Keep language-* class from build-data; auto-detect if missing.
      hljs.highlightElement(block);
    } catch (e) {
      console.warn("[highlightCode] failed", e);
    }
  });
}

function syncHighlightTheme(scheme) {
  const light = document.getElementById("hljs-theme-light");
  const dark = document.getElementById("hljs-theme-dark");
  if (!light || !dark) return;
  const isDark = scheme === "dark";
  light.disabled = isDark;
  dark.disabled = !isDark;
}

function renderMath(el) {
  console.log('[renderMath] ===== START =====');
  console.log('[renderMath] katex:', typeof window.katex, 'autoRender:', typeof window.renderMathInElement);
  
  // Load the FULL KaTeX CSS via XHR (once)
  if (!document.getElementById('katex-full-css')) {
    try {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', 'lib/katex/katex.min.css', false);
      xhr.send(null);
      if (xhr.status === 200 || (xhr.status === 0 && xhr.responseText.length > 0)) {
        var style = document.createElement('style');
        style.id = 'katex-full-css';
        style.textContent = xhr.responseText;
        document.head.appendChild(style);
        console.log('[renderMath] Loaded FULL katex.min.css via XHR, length:', xhr.responseText.length);
      }
    } catch (e) {
      console.error('[renderMath] XHR error:', e.message);
    }
  }
  
  // PRE-PROCESS: Replace common footnote markers with Unicode BEFORE KaTeX runs
  // These are NOT math formulas, just superscript markers used in author affiliations
  var footnotePatterns = [
    [/\$\^\{\*\}\$/g, '*'],        // $^{*}$ → *
    [/\$\^\{\\dagger\}\$/g, '†'],  // $^{\dagger}$ → †
    [/\$\^\{\\ddagger\}\$/g, '‡'], // $^{\ddagger}$ → ‡
    [/\$\^\{\\dag\}\$/g, '†'],     // $^{\dag}$ → †
    [/\$\^\{1\}\$/g, '¹'],           // $^{1}$ → ¹
    [/\$\^\{2\}\$/g, '²'],           // $^{2}$ → ²
    [/\$\^\{3\}\$/g, '³'],           // $^{3}$ → ³
    [/\$\^\{4\}\$/g, '⁴'],           // $^{4}$ → ⁴
    [/\$\^\{\+\}\$/g, '+'],         // $^{+}$ → +
  ];
  
  var replacements = 0;
  var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
  var textNodes = [];
  var node;
  while (node = walker.nextNode()) {
    if (node.textContent.includes('$')) {
      textNodes.push(node);
    }
  }
  
  for (var i = 0; i < textNodes.length; i++) {
    var textNode = textNodes[i];
    var text = textNode.textContent;
    var newText = text;
    for (var j = 0; j < footnotePatterns.length; j++) {
      var pattern = footnotePatterns[j][0];
      var replacement = footnotePatterns[j][1];
      newText = newText.replace(pattern, replacement);
    }
    if (newText !== text) {
      textNode.textContent = newText;
      replacements++;
    }
  }
  console.log('[renderMath] Replaced', replacements, 'footnote marker text nodes');
  
  if (window.renderMathInElement) {
    try {
      renderMathInElement(el, {
        delimiters: [
          { left: "$$", right: "$$", display: true },
          { left: "$", right: "$", display: false },
        ],
        throwOnError: false,
      });
      var count = el.querySelectorAll('.katex').length;
      console.log('[renderMath] Rendered', count, 'KaTeX elements');
      
      // Debug: check visibility
      var firstKatex = el.querySelector('.katex');
      if (firstKatex) {
        var cs = window.getComputedStyle(firstKatex);
        console.log('[renderMath] First .katex style:', {
          display: cs.display,
          visibility: cs.visibility,
          height: cs.height,
          fontSize: cs.fontSize,
        });
        console.log('[renderMath] First .katex text:', firstKatex.textContent.substring(0, 100));
      }
    } catch (e) {
      console.error('[renderMath] Error:', e);
    }
  }
  console.log('[renderMath] ===== END =====');
}

function guessImageMime(path) {
  const p = (path || "").toLowerCase();
  if (p.endsWith(".png")) return "image/png";
  if (p.endsWith(".gif")) return "image/gif";
  if (p.endsWith(".webp")) return "image/webp";
  if (p.endsWith(".svg")) return "image/svg+xml";
  return "image/jpeg";
}

async function resolveImages(container) {
  const imgs = container.querySelectorAll("img");
  if (!imgs.length) return;

  const dataDir = state.data?.dataDir || "";
  const base = (dataDir.includes("://") ? dataDir : "file://" + dataDir).replace(
    /\/$/,
    "",
  );

  for (const img of imgs) {
    const rawSrc = (img.getAttribute("src") || "").trim();
    if (!rawSrc || rawSrc.startsWith("blob:") || rawSrc.startsWith("data:"))
      continue;

    let fileUri;
    if (rawSrc.startsWith("file:")) {
      fileUri = rawSrc;
    } else {
      const norm = rawSrc.replace(/\\/g, "/");
      const imagesIdx = norm.indexOf("images/");
      if (imagesIdx >= 0) {
        // paper_xxx/images/foo.jpg → <dataDir>/images/foo.jpg
        fileUri = base + "/" + norm.slice(imagesIdx);
      } else if (norm.startsWith("images/")) {
        fileUri = base + "/" + norm;
      } else {
        fileUri = base + "/" + norm.replace(/^\.\//, "");
      }
    }

    if (_imgBlobCache.has(fileUri)) {
      img.src = _imgBlobCache.get(fileUri);
      continue;
    }

    if (typeof IOUtils !== "undefined") {
      const rawPath = fileUri.replace(/^file:\/\//, "");
      const candidates = [rawPath];
      try {
        const decoded = decodeURIComponent(rawPath);
        if (decoded !== rawPath) candidates.push(decoded);
      } catch {}
      let loaded = false;
      for (const filePath of candidates) {
        try {
          const bytes = await IOUtils.read(filePath);
          const blob = new Blob([bytes], { type: guessImageMime(filePath) });
          const url = URL.createObjectURL(blob);
          _imgBlobCache.set(fileUri, url);
          img.src = url;
          loaded = true;
          break;
        } catch (e) {
          /* try next candidate */
        }
      }
      if (!loaded) {
        console.warn("[MinerU] Failed to load image:", fileUri);
      }
    } else {
      // Standalone / non-privileged: try direct URL
      img.src = fileUri;
    }
  }
}

/** Build merge index from PAPER_DATA.mergePairs (same as original viewer). */
function buildMergeIndex() {
  state.mergeByBlock = new Map();
  const pairs = state.data?.mergePairs || [];
  for (const pair of pairs) {
    const a = Number(pair[0]);
    const b = Number(pair[1]);
    if (Number.isNaN(a) || Number.isNaN(b) || a === b) continue;
    if (!state.mergeByBlock.has(a)) state.mergeByBlock.set(a, []);
    if (!state.mergeByBlock.has(b)) state.mergeByBlock.set(b, []);
    state.mergeByBlock.get(a).push(b);
    state.mergeByBlock.get(b).push(a);
  }
}

function bindBlockEvents() {
  state.blocks.forEach((rec) => {
    if (!rec.el) return;
    rec.el.addEventListener("mouseenter", () => onBlockHover(rec.block.id));
    rec.el.addEventListener("mouseleave", () => onBlockLeave());
    rec.el.addEventListener("click", (e) => {
      e.stopPropagation();
      onBlockClick(rec.block.id);
    });
  });
}

/* Click a content block → pin selection, scroll self into view, mirror to PDF. */
function onBlockClick(id) {
  const idNum = Number(id);
  // Toggle pin: clicking already-pinned block unpins it.
  if (Number(state.pinnedId) === idNum) {
    state.pinnedId = null;
    setActiveClasses(null);
    postToHost({ type: "panelLeaveHover", itemID: state.data?.itemID });
    return;
  }

  state.pinnedId = idNum;
  state.activeId = idNum;
  setActiveClasses(idNum);
  // Do NOT scroll the markdown panel on self-click — user already sees it.
  // Only the PDF side should jump to the matching bbox(es).
  postToHost({
    type: "panelClickBlock",
    blockId: idNum,
    itemID: state.data?.itemID,
  });
}

/* Hover a content block → mirror highlight to PDF (no scroll). */
function onBlockHover(id) {
  const idNum = Number(id);
  setActiveClasses(idNum);
  postToHost({
    type: "panelHoverBlock",
    blockId: idNum,
    itemID: state.data?.itemID,
  });
}

/* Leave a content block → clear hover (respect pinned). */
function onBlockLeave() {
  if (state.pinnedId !== null) {
    setActiveClasses(state.pinnedId);
    return;
  }
  setActiveClasses(null);
  postToHost({ type: "panelLeaveHover", itemID: state.data?.itemID });
}

function setActiveClasses(id) {
  state.blocks.forEach((r) =>
    r.el?.classList.remove("active", "pinned", "merge-partner"),
  );
  if (id === null || id === undefined) {
    state.activeId = null;
    return;
  }
  const idNum = Number(id);
  state.activeId = idNum;
  // Prefer a visible content element: empty merge fragments have no .el,
  // so highlight the partner that owns the merged markdown block.
  const rec = resolveContentRecord(idNum);
  const highlightId = rec ? Number(rec.block.id) : idNum;
  if (rec?.el) {
    rec.el.classList.add(
      highlightId === Number(state.pinnedId) || idNum === Number(state.pinnedId)
        ? "pinned"
        : "active",
    );
  }
  // paint merge partners (all source PDF regions of the merged block)
  const partnerSrc =
    state.mergeByBlock.get(idNum) ||
    state.mergeByBlock.get(highlightId) ||
    [];
  for (const pid of partnerSrc) {
    const pr = state.byId.get(Number(pid));
    if (pr?.el && Number(pr.block.id) !== highlightId) {
      pr.el.classList.add("merge-partner");
    }
  }
}

/* Host → panel: highlight a block (e.g. user clicked a bbox on the PDF). */
function onHostMessage(event) {
  const msg = event.data;
  if (!msg || !msg.type) return;

  if (msg.type === "readerTheme" && msg.theme) {
    applyReaderTheme(msg.theme);
    return;
  }

  if (msg.type === "reprocessResult") {
    if (msg.ok && msg.phase === "started") {
      updateTranslationUI("已开始重新处理…", 10);
    } else if (msg.ok && msg.phase === "done") {
      hideTranslationProgress();
      showToast("重新处理完成", "success");
    } else if (!msg.ok) {
      hideTranslationProgress();
      showToast(`重新处理失败: ${msg.error || "unknown"}`, "error");
    }
    return;
  }

  if (msg.type === "highlightBlock" || msg.type === "pdfClickBlock") {
    // PDF box clicked → pin + scroll content panel + highlight.
    // Merge fragments without their own content el fall back to the partner.
    const idNum = Number(msg.blockId);
    state.pinnedId = idNum;
    setActiveClasses(idNum);
    const rec = resolveContentRecord(idNum);
    if (rec?.el) {
      // Single rAF so layout sees the new active class; avoid double scrollInstant
      // (was causing a visible two-step jump).
      requestAnimationFrame(() => scrollInstant(rec.el, "center"));
    } else {
      console.warn("[Panel] Block not found (no content/partner):", idNum);
    }
  } else if (msg.type === "pdfHoverBlock") {
    setActiveClasses(Number(msg.blockId));
  } else if (msg.type === "pdfLeaveHover") {
    if (state.pinnedId !== null) setActiveClasses(state.pinnedId);
    else setActiveClasses(null);
  }
}

/* ---------- AI config + prompts ---------- */
function getAIConfig() {
  const config = state.data?.aiConfig || {};
  return {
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
- 行内公式：$...$，块级公式：$$...$$
- 数学符号保持原样，下标必须保留花括号：$q_{0}$，上标：$x^{2}$

## 代码

- 代码块保持原样，不翻译；代码注释可以翻译

## 句式规范

- 被动语态可转换为主动语态，长句可适当拆分
- 图表引用保持原格式：Figure 1 → 图1，Table 2 → 表2

## 参考文献

- 只翻译论文标题部分，作者姓名、期刊名、会议名、出版商、页码、URL、DOI等保持原样`;
}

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

### 块内 HTML 注释（极重要）
输入中可能出现如下注释，例如：
  <!-- META: 这是标题。仅供模型理解，禁止写入译文 -->
这些 <!-- ... --> 是**只给你看的内部提示**，用来说明该块角色（标题/参考文献/图注等）。
- 必须阅读并遵守提示含义
- **绝对禁止**把注释本身、META、或「这是标题」等提示文字写进译文
- 译文里只保留对正文/标题/caption 的翻译结果

### 不完整句子处理
当遇到被图片分割的不完整句子时，将完整句子放在上一个块，当前块放补全后的翻译，绝对不能返回空内容！

### 返回格式
必须严格按照以下格式返回，每个块都要有：

<block id="0">
翻译内容...
</block>

<block id="1" skip="true">
[图片: xxx.png]
</block>

返回的 <block> 内**不要**包含任何 <!-- --> 注释。

### 绝对禁止
- 返回空内容！跳过某个块！合并多个块！改变块的顺序！对skip="true"的块进行翻译！
- 把 <!-- ... --> 提示符号或提示文案复制进译文！
`;

/* ---------- block extraction ---------- */
function extractTextFromHtml(html) {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div.textContent || div.innerText || "";
}
function extractCaptionFromHtml(html) {
  const div = document.createElement("div");
  div.innerHTML = html;
  const figcaption = div.querySelector("figcaption");
  if (figcaption)
    return figcaption.textContent || figcaption.innerText || "";
  return "";
}

function extractTranslatableBlocks(contentList) {
  const result = [];
  for (let i = 0; i < contentList.length; i++) {
    const b = contentList[i];
    const blockType = b.type || "text";
    const html = b.html || "";
    if (!html.trim()) continue;
    switch (blockType) {
      case "text":
      case "title": {
        const text = extractTextFromHtml(html);
        if (text.trim())
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "text",
            paperType: blockType,
            content: text.trim(),
            context: blockType === "title" ? "这是标题" : undefined,
          });
        break;
      }
      case "header":
      case "page_footnote":
        break;
      case "ref_text": {
        const text = extractTextFromHtml(html);
        if (text.trim())
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "text",
            paperType: blockType,
            content: text.trim(),
            context:
              "这是参考文献，只需翻译论文标题部分，其他保持原样",
          });
        break;
      }
      case "image":
      case "chart": {
        const captionText = extractCaptionFromHtml(html);
        if (captionText.trim())
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "caption",
            paperType: blockType,
            content: captionText.trim(),
            context: `这是${blockType === "image" ? "图片" : "图表"}的标题`,
          });
        else
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "image",
            paperType: blockType,
            content: `[图片]`,
            skipTranslation: true,
          });
        break;
      }
      case "table": {
        const captionText = extractCaptionFromHtml(html);
        if (captionText.trim())
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "caption",
            paperType: blockType,
            content: captionText.trim(),
            context: "这是表格的标题",
          });
        else
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "skip",
            paperType: blockType,
            content: "[表格]",
            skipTranslation: true,
          });
        break;
      }
      case "code": {
        const captionText = extractCaptionFromHtml(html);
        if (captionText.trim())
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "caption",
            paperType: blockType,
            content: captionText.trim(),
            context: "这是代码块的标题",
          });
        else
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "skip",
            paperType: blockType,
            content: "[代码]",
            skipTranslation: true,
          });
        break;
      }
      default: {
        const text = extractTextFromHtml(html);
        if (text.trim())
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "text",
            paperType: blockType,
            content: text.trim(),
          });
        break;
      }
    }
  }
  return result;
}

function filterEmptyBlocks(blocks) {
  return blocks.filter((block) => {
    if (block.skipTranslation) return true;
    if (!block.content || block.content.trim() === "") return false;
    return true;
  });
}

function formatBlocksForAI(blocks) {
  return blocks
    .map((block) => {
      if (block.skipTranslation)
        return `<block id="${block.id}" type="${block.type}" skip="true">\n${block.content}\n</block>`;
      // META comment is model-only guidance. Never part of the source text to translate.
      const contextStr = block.context
        ? `\n<!-- META: ${block.context}。仅供模型理解本块角色，禁止写入译文 -->`
        : "";
      return `<block id="${block.id}" type="${block.type}">${contextStr}\n${block.content}\n</block>`;
    })
    .join("\n\n");
}

function buildSystemPrompt(config) {
  return `${BUILTIN_SYSTEM_RULES}\n\n${config.translationPrompt}`;
}
function buildUserPrompt(blocks, paperInfo) {
  return `请翻译以下学术论文内容。

## 论文信息
标题：${paperInfo.title || "未知"}

## 关于块内注释
若块中出现 <!-- META: ... -->，那是给你的角色提示（如「这是标题」），不是正文。
翻译时忽略注释文字本身，且输出中不得出现 <!-- --> 或 META 提示内容。

## 待翻译内容（共 ${blocks.length} 个块）
${formatBlocksForAI(blocks)}

请严格按照 <block id="N">...</block> 格式返回，必须包含全部 ${blocks.length} 个块。
跳过翻译的块（skip="true"）保持原样返回。
每个 <block> 内只写译文正文，不要写任何 HTML 注释。
`;
}

/* ---------- cache (postMessage to chrome host) ---------- */
function hashString(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

function cacheMatches(cache, contentHash, modelId, prompt) {
  if (!cache || !cache.blocks || !cache.blocks.length) return false;
  // Must match the exact paper content we would send to the model.
  if (cache.contentHash && cache.contentHash !== contentHash) return false;
  // Legacy caches (no contentHash): refuse — they can belong to another paper
  // that was wrongly written into this folder (multi-session save bug).
  if (!cache.contentHash) return false;
  if (modelId && cache.modelId && cache.modelId !== modelId) return false;
  if (prompt) {
    const ph = hashString(prompt);
    if (cache.promptHash && cache.promptHash !== ph) return false;
  }
  return true;
}

async function getTranslationCache(contentHash, modelId, prompt) {
  try {
    const memKey = `${contentHash}_${modelId}_${hashString(prompt)}`;
    if (_translationCache.has(memKey)) return _translationCache.get(memKey);
    const disk = state.data?.translationCache;
    if (cacheMatches(disk, contentHash, modelId, prompt)) return disk;
    if (disk?.blocks?.length) {
      console.warn(
        "[Panel] ignoring translationCache: contentHash/model mismatch",
        {
          have: disk.contentHash,
          want: contentHash?.slice?.(0, 24),
          model: disk.modelId,
          wantModel: modelId,
        },
      );
    }
  } catch {}
  return null;
}

async function saveTranslationCache(contentHash, modelId, prompt, cacheData) {
  const promptHash = hashString(prompt);
  const payload = {
    ...cacheData,
    contentHash,
    modelId,
    promptHash,
    timestamp: cacheData.timestamp || Date.now(),
  };
  const memKey = `${contentHash}_${modelId}_${promptHash}`;
  _translationCache.set(memKey, payload);
  // Keep in-memory PAPER_DATA in sync so re-open of same iframe is consistent.
  if (state.data) state.data.translationCache = payload;
  postToHost({
    type: "saveTranslationCache",
    data: payload,
    itemID: state.data?.itemID,
  });
}

async function clearTranslationCache(contentHash, modelId, prompt) {
  const memKey = `${contentHash}_${modelId}_${hashString(prompt)}`;
  _translationCache.delete(memKey);
  if (state.data) state.data.translationCache = null;
  postToHost({
    type: "clearTranslationCache",
    data: { modelId, promptHash: hashString(prompt), contentHash },
    itemID: state.data?.itemID,
  });
}

/** postMessage to host; try parent and top (item-pane nesting varies). */
function postToHost(msg) {
  const targets = [];
  try {
    if (window.parent && window.parent !== window) targets.push(window.parent);
  } catch {}
  try {
    if (window.top && window.top !== window && !targets.includes(window.top))
      targets.push(window.top);
  } catch {}
  if (!targets.length) targets.push(window);
  for (const t of targets) {
    try {
      t.postMessage(msg, "*");
    } catch (e) {
      console.warn("[Panel] postToHost failed", e);
    }
  }
  console.log("[Panel] postToHost", msg.type, "→", targets.length, "target(s)");
}

/* ---------- translation controls ---------- */
function bindTranslationControls() {
  const translateBtn = $("#translateBtn");
  const toggleBtn = $("#toggleBtn");
  const reprocessBtn = $("#reprocessBtn");
  translateBtn?.addEventListener("click", () => handleTranslate());
  toggleBtn?.addEventListener("click", () => handleToggle());
  reprocessBtn?.addEventListener("click", () => {
    console.log("[Panel] reprocessBtn clicked");
    if (
      !confirm(
        "确定要重新用 MinerU 处理这篇论文吗？\n将清除本地缓存、重新上传解析，并（若已配置 AI）重新整理代码块。",
      )
    ) {
      console.log("[Panel] reprocess cancelled by user");
      return;
    }
    showToast("正在重新处理：清缓存 → MinerU → 整理代码块…", "info");
    updateTranslationUI("重新处理中…", 5);
    $("#translationProgress").style.display = "block";
    postToHost({ type: "reprocess", itemID: state.data?.itemID });
  });
}

async function checkAndLoadCachedTranslation() {
  try {
    const config = getAIConfig();
    if (!config.apiKey) return;
    const contentList = state.data.blocks || [];
    const filteredBlocks = filterEmptyBlocks(
      extractTranslatableBlocks(contentList),
    );
    if (!filteredBlocks.length) return;
    const contentHash = filteredBlocks.map((b) => b.content).join("");
    const cached = await getTranslationCache(
      contentHash,
      config.modelId,
      config.translationPrompt,
    );
    if (cached && cached.blocks && cached.blocks.length > 0) {
      // Keep originalId from cache; only attach current metadata by originalId.
      translationState.translatedBlocks = normalizeCachedTranslations(
        cached.blocks,
        filteredBlocks,
      );
      translationState.translatedMarkdown = cached.translatedMarkdown;
      translationState.showOriginal = true;
      showToggleButton();
      showToast("已找到翻译缓存，点击切换按钮查看译文", "info");
    }
  } catch {}
}

async function handleTranslate() {
  if (translationState.isTranslating) return;
  const config = getAIConfig();
  if (!config.apiKey) {
    showToast("请先在设置中配置AI翻译的API Key", "error");
    return;
  }

  const contentList = state.data.blocks || [];
  const translatableBlocks = extractTranslatableBlocks(contentList);
  const filteredBlocks = filterEmptyBlocks(translatableBlocks);
  const contentHash = filteredBlocks.map((b) => b.content).join("");
  const cached = await getTranslationCache(
    contentHash,
    config.modelId,
    config.translationPrompt,
  );

  let userRequirements = "";
  if (cached && cached.blocks && cached.blocks.length > 0) {
    const requirements = await showRequirementsDialog("");
    if (requirements === null) return;
    userRequirements = requirements;
    await clearTranslationCache(
      contentHash,
      config.modelId,
      config.translationPrompt,
    );
    translationState.translatedBlocks = null;
    translationState.translatedMarkdown = null;
  }

  translationState.isTranslating = true;
  const translateBtn = $("#translateBtn");
  translateBtn.classList.add("loading");
  translateBtn.disabled = true;

  translationState.showOriginal = false;
  translationState.customRequirements = userRequirements;
  renderContentPreview();

  updateTranslationUI("准备翻译...", 0);
  showToggleButton();
  _appliedBlockIds = new Set();
  // Authoritative stream map: filteredId → raw translated text from the model.
  // Never re-read from DOM (KaTeX / partial HTML pollutes textContent).
  const streamTranslations = new Map();

  try {
    if (!filteredBlocks.length) {
      showToast("没有找到需要翻译的内容", "error");
      return;
    }

    window._filteredBlocksMap = new Map();
    window._filteredBlocksInfo = new Map();
    for (let i = 0; i < filteredBlocks.length; i++) {
      window._filteredBlocksMap.set(i, Number(filteredBlocks[i].originalId));
      window._filteredBlocksInfo.set(i, filteredBlocks[i]);
    }

    const paperInfo = { title: state.data.title || "" };
    const systemPrompt = buildSystemPrompt(config);
    const userPrompt = buildUserPrompt(filteredBlocks, paperInfo);

    let lastError = null;
    for (let attempt = 1; attempt <= config.retryCount; attempt++) {
      try {
        updateTranslationUI(`翻译中 (尝试 ${attempt}/${config.retryCount})`, 0);
        streamTranslations.clear();
        _appliedBlockIds = new Set();
        await translateWithStreaming(
          systemPrompt,
          userPrompt,
          config,
          filteredBlocks,
          (blockId, translatedText, progress) => {
            streamTranslations.set(Number(blockId), translatedText);
            replaceBlockContent(blockId, translatedText);
            updateTranslationUI(`翻译中... ${Math.round(progress)}%`, progress);
          },
        );

        // Cache from the stream map only — plain text + ids. Structure is always
        // re-applied from original HTML at render time.
        const cacheBlocks = filteredBlocks.map((block) => {
          const skip = !!block.skipTranslation;
          const streamed = streamTranslations.get(Number(block.id));
          const translatedText = skip
            ? ""
            : normalizeTranslatedText(
                streamed !== undefined ? streamed : "",
              );
          const hasTranslation =
            skip || (!!translatedText && translatedText !== block.content);
          return {
            blockId: Number(block.id),
            originalId: Number(block.originalId),
            type: block.type,
            paperType: block.paperType || block.type,
            translatedText,
            skipTranslation: skip,
            hasTranslation,
          };
        });

        const translatedMarkdown = cacheBlocks
          .map((b) => b.translatedText || "")
          .filter(Boolean)
          .join("\n\n");
        const contentHash = filteredBlocks.map((b) => b.content).join("");
        const cacheData = {
          contentHash,
          modelId: config.modelId,
          promptHash: hashString(config.translationPrompt),
          timestamp: Date.now(),
          translatedMarkdown,
          blocks: cacheBlocks,
        };
        await saveTranslationCache(
          contentHash,
          config.modelId,
          config.translationPrompt,
          cacheData,
        );
        translationState.translatedMarkdown = translatedMarkdown;
        translationState.translatedBlocks = normalizeCachedTranslations(
          cacheBlocks,
          filteredBlocks,
        );
        translationState.showOriginal = false;

        // Final clean re-render via the shared path (drops streaming accents,
        // re-resolves images from original file paths, re-binds events).
        renderContentPreview();
        showTranslationSuccess();
        return;
      } catch (error) {
        lastError = error;
      }
    }
    showToast(`翻译失败: ${lastError?.message}`, "error");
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

async function translateWithStreaming(
  systemPrompt,
  userPrompt,
  config,
  blocks,
  onBlockTranslated,
) {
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
      stream: true,
    }),
  });
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `API调用失败: ${response.status} ${response.statusText}\n${errorText}`,
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const totalBlocks = blocks.length;
  let fullText = "";
  let lastFinishReason = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      const trimmedLine = line.trim();
      if (!trimmedLine.startsWith("data: ")) continue;
      const data = trimmedLine.slice(6).trim();
      if (data === "[DONE]") continue;
      try {
        const parsed = JSON.parse(data);
        const delta = parsed.choices?.[0]?.delta;
        const finishReason = parsed.choices?.[0]?.finish_reason;
        if (finishReason) lastFinishReason = finishReason;
        if (!delta) continue;
        const content = delta.content;
        if (content) {
          fullText += content;
          parseAndApplyBlocks(fullText, blocks, onBlockTranslated, totalBlocks);
        }
      } catch {}
    }
  }

  const finalBlocks = parseAllBlocks(fullText);
  if (lastFinishReason === "length" && finalBlocks.length < totalBlocks) {
    const missing = totalBlocks - finalBlocks.length;
    throw new Error(
      `翻译被截断：AI输出达到了max_tokens上限(${config.maxTokens})，还有${missing}个块未翻译。请在设置中增大Max Output Tokens。`,
    );
  }
  if (finalBlocks.length > 0) {
    for (let i = 0; i < finalBlocks.length; i++) {
      onBlockTranslated(
        finalBlocks[i].id,
        finalBlocks[i].content,
        ((i + 1) / totalBlocks) * 100,
      );
    }
  } else {
    throw new Error(
      "AI返回格式错误：未找到 <block> 标签。请检查翻译提示词配置。",
    );
  }
}

function parseAllBlocks(text) {
  const blocks = [];
  const regex = /<block\s+id="(\d+)"[^>]*>([\s\S]*?)<\/block>/g;
  let match;
  let lastEnd = 0;
  while ((match = regex.exec(text)) !== null) {
    blocks.push({ id: parseInt(match[1]), content: match[2].trim() });
    lastEnd = regex.lastIndex;
  }
  const afterComplete = text.substring(lastEnd);
  const incompleteMatch = afterComplete.match(
    /<block\s+id="(\d+)"[^>]*>([\s\S]*)/,
  );
  if (incompleteMatch) {
    const blockId = parseInt(incompleteMatch[1]);
    if (!blocks.find((b) => b.id === blockId))
      blocks.push({ id: blockId, content: incompleteMatch[2].trim() });
  }
  return blocks;
}

function parseAndApplyBlocks(fullText, _blocks, onBlockTranslated, totalBlocks) {
  const regex = /<block\s+id="(\d+)"[^>]*>([\s\S]*?)<\/block>/g;
  let match;
  while ((match = regex.exec(fullText)) !== null) {
    const blockId = parseInt(match[1]);
    const content = match[2].trim();
    if (!_appliedBlockIds.has(blockId)) {
      _appliedBlockIds.add(blockId);
      const progress = (_appliedBlockIds.size / totalBlocks) * 100;
      onBlockTranslated(blockId, content, progress);
    }
  }
}

function replaceBlockContent(blockId, translatedText) {
  let originalId = blockId;
  if (window._filteredBlocksMap) {
    const mapped = window._filteredBlocksMap.get(Number(blockId));
    if (mapped !== undefined) originalId = mapped;
  }
  originalId = Number(originalId);
  const blockEl =
    document.querySelector(`[data-block-id="${originalId}"]`) ||
    document.querySelector(`[data-id="${originalId}"]`);
  if (!blockEl) return;

  const filteredBlock = window._filteredBlocksInfo?.get(Number(blockId));
  const blockType = filteredBlock?.type || "text";
  if (blockType === "image" || blockType === "skip") return;

  const origRec = state.byId.get(originalId);
  const paperBlock = origRec?.block || {
    type: filteredBlock?.paperType || blockType,
    html: "",
  };
  const origHtml = paperBlock.html || origRec?.block?.html || "";
  const newHtml = applyTranslationToHtml(
    origHtml,
    {
      type: blockType,
      paperType: filteredBlock?.paperType || blockType,
      translatedText,
      skipTranslation: false,
      hasTranslation: true,
    },
    paperBlock,
  );

  setHTML(blockEl, newHtml);

  try {
    renderMathInElement(blockEl, {
      delimiters: [
        { left: "$$", right: "$$", display: true },
        { left: "$", right: "$", display: false },
      ],
      throwOnError: false,
    });
  } catch {}
  highlightCode(blockEl);
  void resolveImages(blockEl);
  blockEl.classList.add("typing");
  setTimeout(() => blockEl.classList.remove("typing"), 300);
}

/* ---------- toggle / UI ---------- */
function showToggleButton() {
  $("#toggleBtn").style.display = "inline-flex";
}

function handleToggle() {
  if (translationState.isTranslating) {
    showToast("翻译进行中，请等待翻译完成", "info");
    return;
  }
  if (
    !translationState.translatedBlocks ||
    !translationState.translatedBlocks.length
  ) {
    showToast("暂无译文可切换", "info");
    return;
  }
  // Same render pipeline for EN/ZH — only the text content differs.
  // Scroll position is preserved via block-anchor restore in renderBlocks.
  translationState.showOriginal = !translationState.showOriginal;
  renderContentPreview({ preserveScroll: true });
  updateToggleButtonText();
}

function updateToggleButtonText() {
  const toggleBtn = $("#toggleBtn");
  toggleBtn.title = translationState.showOriginal ? "显示译文" : "显示原文";
}

function updateTranslationUI(step, progress) {
  $("#translationProgress").style.display = "block";
  $("#progressBar").style.width = `${progress}%`;
  $("#progressText").textContent = step;
}

function hideTranslationProgress() {
  $("#translationProgress").style.display = "none";
  const translateBtn = $("#translateBtn");
  translateBtn.classList.remove("loading");
  translateBtn.disabled = false;
}

function showTranslationSuccess() {
  const toggleBtn = $("#toggleBtn");
  const translationStatus = $("#translationStatus");
  const translateBtn = $("#translateBtn");
  translateBtn.classList.remove("loading");
  translateBtn.disabled = false;
  toggleBtn.style.display = "inline-flex";
  translationStatus.style.display = "inline";
  translationStatus.textContent = "翻译完成";
  translationStatus.style.color = "var(--accent-green)";
  showToast("翻译完成！", "success");
}

/* ---------- toast / dialog ---------- */
function showToast(message, type = "info") {
  document.querySelector(".toast")?.remove();
  const toast = document.createElement("div");
  toast.className = `toast ${type}`;
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 3000);
}

function showRequirementsDialog(currentRequirements) {
  return new Promise((resolve) => {
    const dialog = document.createElement("div");
    dialog.className = "requirements-dialog";
    const content = document.createElement("div");
    content.className = "dialog-content";
    const title = document.createElement("h3");
    title.textContent = "翻译要求";
    const input = document.createElement("textarea");
    input.placeholder =
      "请输入额外的翻译要求，如：\n- 使用更口语化的表达\n- 保留更多英文术语";
    input.value = currentRequirements || "";
    const btnRow = document.createElement("div");
    btnRow.className = "btn-row";
    const cancelBtn = document.createElement("button");
    cancelBtn.textContent = "取消";
    const confirmBtn = document.createElement("button");
    confirmBtn.className = "confirm";
    confirmBtn.textContent = "确认翻译";
    btnRow.appendChild(cancelBtn);
    btnRow.appendChild(confirmBtn);
    content.appendChild(title);
    content.appendChild(input);
    content.appendChild(btnRow);
    dialog.appendChild(content);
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
