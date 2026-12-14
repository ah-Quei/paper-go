/* ============================================================
   MinerU reader sidenav panel — render.js
   Loaded as classic scripts (shared global scope). See docs/architecture.md.
   ============================================================ */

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

  // List blocks: keep <ul>/<ol><li> structure; strip bullet markers from translation.
  if (rootEl.tagName === "UL" || rootEl.tagName === "OL") {
    const li = rootEl.querySelector("li") || rootEl;
    const body = text
      .replace(/^[-*•–—－]\s+/, "")
      .replace(/^\d{1,3}[.)]\s+/, "")
      .trim();
    li.textContent = body || text;
    return rootEl.outerHTML;
  }

  // Original was a plain <p> but translation is still a markdown list line
  // (common when cache was built before list-aware HTML).
  if (rootEl.tagName === "P") {
    const ul = text.match(/^[-*•–—－]\s+(.+)$/s);
    if (ul) {
      const list = tempDoc.createElement("ul");
      list.className = "md-list";
      const li = tempDoc.createElement("li");
      li.textContent = ul[1].trim();
      list.appendChild(li);
      return list.outerHTML;
    }
    const ol = text.match(/^(\d{1,3})[.)]\s+(.+)$/s);
    if (ol) {
      const list = tempDoc.createElement("ol");
      list.className = "md-list";
      if (ol[1] !== "1") list.setAttribute("start", ol[1]);
      const li = tempDoc.createElement("li");
      li.textContent = ol[2].trim();
      list.appendChild(li);
      return list.outerHTML;
    }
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
  const partners =
    state.mergeByBlock.get(idNum) || state.mergeByBlock.get(id) || [];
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
    const maxScroll = Math.max(
      1,
      scroller.scrollHeight - scroller.clientHeight,
    );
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
    const isEmpty = b.type === "text" && !textOnly && !MEDIA_TYPES.has(b.type);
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
  const nodes = el.querySelectorAll ? el.querySelectorAll("pre code") : [];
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
  console.log("[renderMath] ===== START =====");
  console.log(
    "[renderMath] katex:",
    typeof window.katex,
    "autoRender:",
    typeof window.renderMathInElement,
  );

  // Load the FULL KaTeX CSS via XHR (once)
  if (!document.getElementById("katex-full-css")) {
    try {
      var xhr = new XMLHttpRequest();
      xhr.open("GET", "lib/katex/katex.min.css", false);
      xhr.send(null);
      if (
        xhr.status === 200 ||
        (xhr.status === 0 && xhr.responseText.length > 0)
      ) {
        var style = document.createElement("style");
        style.id = "katex-full-css";
        style.textContent = xhr.responseText;
        document.head.appendChild(style);
        console.log(
          "[renderMath] Loaded FULL katex.min.css via XHR, length:",
          xhr.responseText.length,
        );
      }
    } catch (e) {
      console.error("[renderMath] XHR error:", e.message);
    }
  }

  // PRE-PROCESS: Replace common footnote markers with Unicode BEFORE KaTeX runs
  // These are NOT math formulas, just superscript markers used in author affiliations
  var footnotePatterns = [
    [/\$\^\{\*\}\$/g, "*"], // $^{*}$ → *
    [/\$\^\{\\dagger\}\$/g, "†"], // $^{\dagger}$ → †
    [/\$\^\{\\ddagger\}\$/g, "‡"], // $^{\ddagger}$ → ‡
    [/\$\^\{\\dag\}\$/g, "†"], // $^{\dag}$ → †
    [/\$\^\{1\}\$/g, "¹"], // $^{1}$ → ¹
    [/\$\^\{2\}\$/g, "²"], // $^{2}$ → ²
    [/\$\^\{3\}\$/g, "³"], // $^{3}$ → ³
    [/\$\^\{4\}\$/g, "⁴"], // $^{4}$ → ⁴
    [/\$\^\{\+\}\$/g, "+"], // $^{+}$ → +
  ];

  var replacements = 0;
  var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
  var textNodes = [];
  var node;
  while ((node = walker.nextNode())) {
    if (node.textContent.includes("$")) {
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
  console.log(
    "[renderMath] Replaced",
    replacements,
    "footnote marker text nodes",
  );

  if (window.renderMathInElement) {
    try {
      renderMathInElement(el, {
        delimiters: [
          { left: "$$", right: "$$", display: true },
          { left: "$", right: "$", display: false },
        ],
        throwOnError: false,
      });
      var count = el.querySelectorAll(".katex").length;
      console.log("[renderMath] Rendered", count, "KaTeX elements");

      // Debug: check visibility
      var firstKatex = el.querySelector(".katex");
      if (firstKatex) {
        var cs = window.getComputedStyle(firstKatex);
        console.log("[renderMath] First .katex style:", {
          display: cs.display,
          visibility: cs.visibility,
          height: cs.height,
          fontSize: cs.fontSize,
        });
        console.log(
          "[renderMath] First .katex text:",
          firstKatex.textContent.substring(0, 100),
        );
      }
    } catch (e) {
      console.error("[renderMath] Error:", e);
    }
  }
  console.log("[renderMath] ===== END =====");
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
  const base = (
    dataDir.includes("://") ? dataDir : "file://" + dataDir
  ).replace(/\/$/, "");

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
  const hoverOn = state.data?.blockHighlightEnabled !== false;
  state.blocks.forEach((rec) => {
    if (!rec.el) return;
    if (hoverOn) {
      rec.el.addEventListener("mouseenter", () => onBlockHover(rec.block.id));
      rec.el.addEventListener("mouseleave", () => onBlockLeave());
    }
    rec.el.addEventListener("click", (e) => {
      e.stopPropagation();
      onBlockClick(rec.block.id);
    });
  });
  // Reflect mode on <body> so CSS can kill :hover highlight when disabled.
  try {
    document.body.classList.toggle("hover-highlight-off", !hoverOn);
  } catch {
    /* ignore */
  }
}

/* Click a content block → pin selection, scroll self into view, mirror to PDF.
 * When hover-highlight is OFF, click only flashes briefly (no pin). */
function onBlockClick(id) {
  const idNum = Number(id);
  const hoverOn = state.data?.blockHighlightEnabled !== false;

  if (!hoverOn) {
    // Flash mode: highlight + mirror to PDF briefly, then clear BOTH sides.
    if (state._flashTimer) {
      clearTimeout(state._flashTimer);
      state._flashTimer = null;
    }
    state.pinnedId = null;
    setActiveClasses(idNum);
    postToHost({
      type: "panelFlashBlock",
      blockId: idNum,
      itemID: state.data?.itemID,
    });
    state._flashTimer = setTimeout(() => {
      state._flashTimer = null;
      setActiveClasses(null);
    }, 600);
    return;
  }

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
    state.mergeByBlock.get(idNum) || state.mergeByBlock.get(highlightId) || [];
  for (const pid of partnerSrc) {
    const pr = state.byId.get(Number(pid));
    if (pr?.el && Number(pr.block.id) !== highlightId) {
      pr.el.classList.add("merge-partner");
    }
  }
}
