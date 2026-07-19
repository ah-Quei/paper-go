/* ============================================================
   MinerU reader sidenav panel — host.js (chrome postMessage bridge)
   Loaded as classic scripts (shared global scope). See docs/architecture.md.
   ============================================================ */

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
}

