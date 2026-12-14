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

  const hoverOn = state.data?.blockHighlightEnabled !== false;

  if (msg.type === "highlightBlock" || msg.type === "pdfClickBlock") {
    // PDF box clicked → always scroll markdown to center.
    // Highlight behavior depends on blockHighlightEnabled:
    //   ON  → pin (long-term highlight)
    //   OFF → flash briefly then clear (no long-term pin)
    const idNum = Number(msg.blockId);
    if (state._pdfFlashTimer) {
      clearTimeout(state._pdfFlashTimer);
      state._pdfFlashTimer = null;
    }

    if (hoverOn) {
      state.pinnedId = idNum;
      setActiveClasses(idNum);
    } else {
      state.pinnedId = null;
      setActiveClasses(idNum);
      state._pdfFlashTimer = setTimeout(() => {
        state._pdfFlashTimer = null;
        if (state.pinnedId === null) setActiveClasses(null);
      }, 600);
    }

    // Scroll is independent of highlight mode (same as default).
    const rec = resolveContentRecord(idNum);
    if (rec?.el) {
      requestAnimationFrame(() => scrollInstant(rec.el, "center"));
    } else {
      console.warn("[Panel] Block not found (no content/partner):", idNum);
    }
  } else if (msg.type === "pdfHoverBlock") {
    if (!hoverOn) return; // only hover highlight disabled
    setActiveClasses(Number(msg.blockId));
  } else if (msg.type === "pdfLeaveHover") {
    if (!hoverOn) return; // only hover highlight disabled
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
