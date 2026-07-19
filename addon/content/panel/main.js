/* ============================================================
   MinerU reader sidenav panel — main.js (bootstrap)
   Loaded as classic scripts (shared global scope). See docs/architecture.md.
   ============================================================ */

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

