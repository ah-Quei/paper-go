/**
 * True split-view panel for the native reader.
 *
 * Instead of floating over the PDF, we insert a XUL hbox into the reader's
 * layout: [PDF browser | splitter | markdown panel]. The splitter lets the
 * user drag to resize; the PDF region shrinks as the panel grows.
 *
 * This modifies the reader's DOM, but only by reparenting the existing
 * <browser> element (the reader's internal `_iframe` reference stays valid).
 */

import { config } from "../../package.json";
import { attachPanelIframe } from "./reader-window";

const PANEL_ID = "mineru-split-panel";
const DEFAULT_WIDTH = 500;
const MIN_WIDTH = 280;
const MAX_WIDTH = 1200;

export function createSplitPanel(
  reader: any,
  itemID: number,
  title: string,
  win: Window,
): void {
  ztoolkit.log("[MinerU] createSplitPanel called", itemID);
  const doc = win.document as any;

  // The reader's internal browser (the PDF view).
  const browser = reader?._iframe;
  if (!browser) {
    ztoolkit.log("[MinerU] createSplitPanel: reader._iframe missing");
    return;
  }
  const parent = browser.parentNode;
  if (!parent) {
    ztoolkit.log("[MinerU] createSplitPanel: browser has no parent");
    return;
  }

  // If we already built a split panel for this reader, just ensure it's visible.
  const existing = doc.getElementById(PANEL_ID);
  if (existing) {
    existing.setAttribute("collapsed", "false");
    ztoolkit.log("[MinerU] createSplitPanel: reusing existing panel");
    return;
  }

  // Create the horizontal container: browser | splitter | panel.
  const hbox = doc.createXULElement("hbox");
  hbox.setAttribute("flex", "1");
  hbox.setAttribute("id", PANEL_ID);
  hbox.style.overflow = "hidden";

  // Browser already exists — just give it flex so it fills remaining space.
  browser.setAttribute("flex", "1");
  hbox.appendChild(browser);

  // XUL splitter for resizing.
  const splitter = doc.createXULElement("splitter");
  splitter.setAttribute("collapse", "none");
  splitter.style.cssText = `
    width: 6px;
    min-width: 6px;
    background: var(--fill-quarternary, #d1d5db);
    cursor: col-resize;
    border-left: 1px solid var(--fill-quarternary, #d1d5db);
    border-right: 1px solid var(--fill-quarternary, #d1d5db);
  `;
  hbox.appendChild(splitter);

  // Panel vbox on the right.
  const panel = doc.createXULElement("vbox");
  panel.setAttribute("width", String(DEFAULT_WIDTH));
  panel.setAttribute("minwidth", String(MIN_WIDTH));
  panel.setAttribute("maxwidth", String(MAX_WIDTH));
  panel.setAttribute("flex", "0");
  panel.style.overflow = "hidden";
  panel.style.display = "flex";
  panel.style.flexDirection = "column";

  // Header with title and close button.
  const header = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
  header.style.cssText = `
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--fill-quarternary, #e5e7eb);
    background: var(--material-toolbar, #f3f4f6);
    flex: 0 0 auto;
    user-select: none;
    font-family: -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    font-size: 13px;
    color: var(--fill-primary, #1f2937);
  `;

  const titleEl = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
  titleEl.style.cssText = "flex: 1 1 auto; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;";
  titleEl.textContent = title || "MinerU 翻译";

  const closeBtn = doc.createElementNS("http://www.w3.org/1999/xhtml", "button");
  closeBtn.textContent = "×";
  closeBtn.title = "关闭";
  closeBtn.style.cssText = `
    appearance: none; border: 1px solid transparent; background: transparent;
    color: var(--fill-primary, #1f2937); width: 24px; height: 24px; padding: 0;
    border-radius: 4px; cursor: pointer; font-size: 18px; line-height: 1;
    display: inline-flex; align-items: center; justify-content: center;
  `;
  closeBtn.addEventListener("click", () => {
    hbox.setAttribute("collapsed", "true");
  });

  header.appendChild(titleEl);
  header.appendChild(closeBtn);
  panel.appendChild(header);

  // Content iframe.
  const iframe = doc.createElementNS("http://www.w3.org/1999/xhtml", "iframe") as any as HTMLIFrameElement;
  iframe.src = `chrome://${config.addonRef}/content/reader-panel.html`;
  iframe.style.cssText = "border: none; width: 100%; height: 100%; flex: 1 1 auto;";
  panel.appendChild(iframe);

  hbox.appendChild(panel);

  // Replace the browser in the parent with our new hbox.
  parent.replaceChild(hbox, browser);
  ztoolkit.log("[MinerU] createSplitPanel: hbox inserted into reader layout");

  // Wire the iframe to the reader session.
  try {
    attachPanelIframe(itemID, iframe, win);
    ztoolkit.log("[MinerU] createSplitPanel: iframe wired");
  } catch (e: any) {
    ztoolkit.log("[MinerU] createSplitPanel attachPanelIframe failed", {
      message: e?.message,
      name: e?.name,
      string: String(e),
      stack: e?.stack,
    });
  }
}

export function toggleSplitPanel(reader: any, win: Window): void {
  const doc = win.document as any;
  const hbox = doc.getElementById(PANEL_ID);
  if (!hbox) return;
  const collapsed = hbox.getAttribute("collapsed") === "true";
  hbox.setAttribute("collapsed", collapsed ? "false" : "true");
}
