/**
 * Register a "MinerU 翻译" section in Zotero's reader sidebar via
 * ItemPaneManager.registerSection.
 *
 * The section is enabled for any reader tab that has a PDF attachment. Based
 * on the state of that attachment it shows one of:
 *   1. The translation panel iframe — when MinerU data is already loaded
 *   2. A "Process with MinerU" button — when no cached extraction exists
 *   3. Auto-loads from cache then shows the translation panel — when a cached
 *      extraction exists but hasn't been attached yet
 *
 * The body hosts a chrome:// iframe (reader-panel.html) that renders the
 * translated markdown + translation controls. We wire it to the ReaderSession
 * (reader-window.ts) so the panel can talk to the bbox overlay.
 */

import { config } from "../../package.json";
import { hasPaperEntry } from "./paper-store";
import { attachPanelIframe } from "./reader-window";
import { autoSetupIfCached } from "./auto-setup";

const PANE_ID = "mineruviewer-reader-panel";
const IFRAME_ID = "mineru-reader-panel-frame";
const ACTION_VIEW_ID = "mineru-action-view";
const PANEL_SRC = `chrome://${config.addonRef}/content/reader-panel.html`;

let registeredKey: string | false | null = null;

/**
 * The reader sidebar may pass either the PDF attachment or its parent
 * (regular item) as `item`. Resolve to the PDF attachment itemID.
 */
function resolvePdfAttachmentID(
  item: Zotero.Item | null | undefined,
): number | null {
  if (!item) return null;
  if (
    item.isAttachment() &&
    item.attachmentContentType === "application/pdf"
  ) {
    return item.id;
  }
  if (item.isRegularItem()) {
    for (const attId of item.getAttachments()) {
      const att = Zotero.Items.get(attId);
      if (
        att.isAttachment() &&
        att.attachmentContentType === "application/pdf"
      ) {
        return att.id;
      }
    }
  }
  return null;
}

/** Show the translation iframe and hide the action (process) view. */
function showTranslationView(body: Element): void {
  const iframe = body.querySelector(`#${IFRAME_ID}`) as any;
  const action = body.querySelector(`#${ACTION_VIEW_ID}`) as any;
  if (action) action.style.display = "none";
  if (iframe) {
    iframe.style.display = "";
    if (iframe.getAttribute("src") !== PANEL_SRC) {
      iframe.setAttribute("src", PANEL_SRC);
    }
  }
}

/** Show the "Process with MinerU" button and hide the iframe. */
function showActionView(body: Element): void {
  const iframe = body.querySelector(`#${IFRAME_ID}`) as any;
  const action = body.querySelector(`#${ACTION_VIEW_ID}`) as any;
  if (iframe) {
    iframe.style.display = "none";
    iframe.removeAttribute("src");
  }
  if (action) action.style.display = "flex";
}

/** Wire the "Process with MinerU" button to trigger extraction. */
function wireProcessButton(body: Element, item: Zotero.Item): void {
  const btn = body.querySelector("#mineru-process-btn") as any;
  if (!btn) return;
  // Avoid double-binding if onAsyncRender fires again for the same item.
  if (btn.dataset.wired === "1") return;
  btn.dataset.wired = "1";
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "处理中…";
    try {
      const { extractAndShow } = await import("./pipeline");
      await extractAndShow(false, { items: [item] });
    } catch (e) {
      ztoolkit.log("[MinerU] process button click failed", e);
      btn.disabled = false;
      btn.textContent = "MinerU 处理";
    }
  });
}

export function registerReaderPanel(): void {
  if (registeredKey) return;
  try {
    registeredKey = Zotero.ItemPaneManager.registerSection({
      paneID: PANE_ID,
      pluginID: config.addonID,
      header: {
        icon: `chrome://${config.addonRef}/content/icons/icon@0.5x.png`,
        l10nID: `${config.addonRef}-reader-panel-head`,
        darkIcon: `chrome://${config.addonRef}/content/icons/icon@0.5x.png`,
      },
      sidenav: {
        icon: `chrome://${config.addonRef}/content/icons/icon@0.5x.png`,
        l10nID: `${config.addonRef}-reader-panel-sidenav`,
        darkIcon: `chrome://${config.addonRef}/content/icons/icon@0.5x.png`,
      },
      bodyXHTML: `<html:div id="${ACTION_VIEW_ID}" style="display:none;flex:1;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;font-family:sans-serif">
          <html:div style="font-size:14px;color:var(--fill-secondary,#666)">该论文尚未用 MinerU 解析</html:div>
          <html:button id="mineru-process-btn" style="padding:8px 20px;font-size:14px;cursor:pointer;border-radius:6px;border:1px solid var(--fill-quarternary,#ccc);background:var(--material-toolbar,#f3f4f6)">MinerU 处理</html:button>
        </html:div>
        <html:iframe
          id="${IFRAME_ID}"
          style="border:none; width:100%; height:100%; flex:1"
        />`,
      onInit: () => {
        // nothing synchronous needed
      },
      onItemChange: ({ item, setEnabled, tabType }) => {
        // Enable for any reader tab that has a PDF attachment — regardless of
        // whether MinerU data is already loaded. The body content is decided
        // in onAsyncRender.
        const attId = resolvePdfAttachmentID(item);
        const enabled = tabType === "reader" && attId !== null;
        setEnabled(enabled as any);
        return true;
      },
      onRender: ({ body }) => {
        // Make the section body flex so children fill the allocated height.
        // Use 89vh so clicking the sidenav icon scrolls the section to fill the
        // entire visible item pane. We must NOT set min-height, because Zotero's
        // collapsible-section collapses the body via max-height: 0, and
        // min-height would override that and leave a large empty block when the
        // section is collapsed.
        if (body) {
          body.style.display = "flex";
          body.style.flexDirection = "column";
          body.style.height = "89vh";
          body.style.overflow = "hidden";
        }
      },
      onAsyncRender: async ({ body, item, tabType }) => {
        if (tabType !== "reader") return;
        const attId = resolvePdfAttachmentID(item);
        if (attId === null) return;

        // State 1: MinerU data already loaded → show translation panel.
        if (hasPaperEntry(attId)) {
          showTranslationView(body);
          const iframe = body.querySelector(`#${IFRAME_ID}`) as any;
          if (iframe) {
            attachPanelIframe(attId, iframe, body.ownerGlobal as Window);
          }
          return;
        }

        // State 3: cached extraction exists but not loaded → auto-load.
        const attachment = Zotero.Items.get(attId);
        if (attachment) {
          const loaded = await autoSetupIfCached(attachment);
          if (loaded && hasPaperEntry(attId)) {
            showTranslationView(body);
            const iframe = body.querySelector(`#${IFRAME_ID}`) as any;
            if (iframe) {
              attachPanelIframe(attId, iframe, body.ownerGlobal as Window);
            }
            return;
          }
        }

        // State 2: no cache → show the "Process with MinerU" button.
        showActionView(body);
        if (attachment) wireProcessButton(body, attachment);
      },
      onToggle: () => {},
    });
  } catch (e) {
    ztoolkit.log("[MinerU] registerReaderPanel failed", e);
  }
}

export function unregisterReaderPanel(): void {
  if (!registeredKey) return;
  try {
    Zotero.ItemPaneManager.unregisterSection(registeredKey as string);
  } catch (e) {
    ztoolkit.log("[MinerU] unregisterReaderPanel failed", e);
  }
  registeredKey = null;
}
