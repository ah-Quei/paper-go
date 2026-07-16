/**
 * Floating markdown panel for the native reader (Plan A + bigger view).
 *
 * Instead of squeezing into the crowded item pane, we create a fixed-position
 * sidebar attached to the Zotero main window body. The panel hosts an iframe
 * that loads reader-panel.html. It can be resized by dragging its left border
 * and closed with a header button.
 *
 * Adapted from the proven pattern used by zotero-ai-explain: a floating layer
 * on the main window body with a high z-index.
 */

import { config } from "../../package.json";
import { attachPanelIframe } from "./reader-window";

const PANEL_ID = "mineru-floating-panel";
const PANEL_WIDTH = 500;
const PANEL_MIN_WIDTH = 280;
const PANEL_MAX_WIDTH = 900;

interface FloatingPanel {
  itemID: number;
  wrapper: HTMLElement;
  iframe: HTMLIFrameElement;
  isClosed: boolean;
}

let activePanel: FloatingPanel | null = null;

export function createFloatingPanel(
  itemID: number,
  title: string,
  win: Window,
): void {
  ztoolkit.log("[MinerU] createFloatingPanel called", itemID, title);
  // If a panel already exists for another item, remove it first.
  if (activePanel) {
    activePanel.wrapper.remove();
  }

  const doc = win.document;
  ztoolkit.log("[MinerU] createFloatingPanel doc.body", !!(doc.body || doc.documentElement));

  // Zotero main window is a XUL document; HTML elements must be created in the
  // XHTML namespace or they get a null namespace and won't render.
  const htmlNS = "http://www.w3.org/1999/xhtml";
  const createDiv = () => doc.createElementNS(htmlNS, "div");
  const createButton = () => doc.createElementNS(htmlNS, "button");
  const wrapper = createDiv();
  wrapper.id = PANEL_ID;
  wrapper.style.cssText = `
    position: fixed;
    top: 0;
    right: 0;
    height: 100vh;
    width: ${PANEL_WIDTH}px;
    max-width: 60vw;
    z-index: 999998;
    background: var(--material-background, #ffffff);
    color: var(--fill-primary, #1f2937);
    border-left: 1px solid var(--fill-quarternary, #e5e7eb);
    box-shadow: -4px 0 16px rgba(0,0,0,0.25);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    font-family: -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    font-size: 13px;
  `;

  // Header
  const header = createDiv();
  header.style.cssText = `
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--fill-quarternary, #e5e7eb);
    background: var(--material-toolbar, #f3f4f6);
    flex: 0 0 auto;
    user-select: none;
  `;

  const titleEl = createDiv();
  titleEl.style.cssText = `
    flex: 1 1 auto;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  `;
  titleEl.textContent = title || "MinerU 翻译";

  const closeBtn = createButton();
  closeBtn.textContent = "×";
  closeBtn.title = "关闭";
  closeBtn.style.cssText = `
    appearance: none;
    border: 1px solid transparent;
    background: transparent;
    color: var(--fill-primary, #1f2937);
    width: 24px;
    height: 24px;
    padding: 0;
    border-radius: 4px;
    cursor: pointer;
    font-size: 18px;
    line-height: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  `;
  closeBtn.addEventListener("click", () => {
    wrapper.style.display = "none";
    if (activePanel) activePanel.isClosed = true;
  });

  header.appendChild(titleEl);
  header.appendChild(closeBtn);

  // Resize handle on the left edge
  const resizeHandle = createDiv();
  resizeHandle.style.cssText = `
    position: absolute;
    top: 0;
    left: 0;
    width: 6px;
    height: 100%;
    cursor: col-resize;
    z-index: 999999;
    background: transparent;
  `;
  resizeHandle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = wrapper.offsetWidth;
    const onMove = (ev: MouseEvent) => {
      const delta = startX - ev.clientX;
      let newWidth = startWidth + delta;
      newWidth = Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, newWidth));
      wrapper.style.width = `${newWidth}px`;
    };
    const onUp = () => {
      win.removeEventListener("mousemove", onMove);
      win.removeEventListener("mouseup", onUp);
    };
    win.addEventListener("mousemove", onMove);
    win.addEventListener("mouseup", onUp);
  });

  // Iframe
  const iframe = doc.createElementNS(htmlNS, "iframe") as any as HTMLIFrameElement;
  iframe.src = `chrome://${config.addonRef}/content/reader-panel.html`;
  iframe.style.cssText = `
    border: none;
    width: 100%;
    height: 100%;
    flex: 1 1 auto;
  `;

  wrapper.appendChild(header);
  wrapper.appendChild(iframe);
  wrapper.appendChild(resizeHandle);
  ztoolkit.log("[MinerU] createFloatingPanel appending wrapper to body");
  (doc.body || doc.documentElement).appendChild(wrapper);
  ztoolkit.log("[MinerU] createFloatingPanel wrapper appended", wrapper.isConnected);

  activePanel = { itemID, wrapper, iframe, isClosed: false };

  // Wire the iframe to the reader session (PAPER_DATA injection + cache bridge).
  ztoolkit.log("[MinerU] createFloatingPanel wiring iframe");
  try {
    attachPanelIframe(itemID, iframe, win);
    ztoolkit.log("[MinerU] createFloatingPanel done");
  } catch (e: any) {
    ztoolkit.log("[MinerU] createFloatingPanel attachPanelIframe failed", {
      message: e?.message,
      name: e?.name,
      string: String(e),
      stack: e?.stack,
    });
  }
}

export function toggleFloatingPanel(): void {
  if (!activePanel) return;
  const { wrapper, isClosed } = activePanel;
  if (isClosed || wrapper.style.display === "none") {
    wrapper.style.display = "flex";
    activePanel.isClosed = false;
  } else {
    wrapper.style.display = "none";
    activePanel.isClosed = true;
  }
}

export function disposeFloatingPanel(): void {
  if (activePanel) {
    activePanel.wrapper.remove();
    activePanel = null;
  }
}

export function isFloatingPanelVisible(): boolean {
  if (!activePanel) return false;
  return !activePanel.isClosed && activePanel.wrapper.style.display !== "none";
}
