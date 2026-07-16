/**
 * Plan A: open the PDF in Zotero's *native* reader and show the MinerU
 * translation in a sidebar panel (registered via ItemPaneManager), with bbox
 * overlays injected into the native reader's pdf.js so blocks ↔ PDF stay linked.
 *
 * This module:
 *  - stores the paper data keyed by attachment itemID (see paper-store)
 *  - opens the native reader via Zotero.Reader.open
 *  - owns the per-item ReaderSession that bridges the sidebar panel iframe
 *    and the bbox overlay in the native reader
 *  - handles translation-cache file I/O (postMessage from the panel iframe)
 */

import { config } from "../../package.json";
import { setPaperEntry, getPaperEntry, type PaperEntry } from "./paper-store";
import {
  injectOverlay,
  scrollPdfToBlock,
  teardownOverlay,
} from "./reader-overlay";


/** Translation cache file name stored alongside MinerU extraction results. */
const TRANSLATION_CACHE_FILE = "translation_cache.json";

/** Compute the cache directory for this paper from paperData.dataDir. */
export function getCacheDirFromDataDir(dataDir: string): string | null {
  let dirName: string;
  if (dataDir.startsWith("file://")) {
    try {
      const path = dataDir.replace("file://", "");
      dirName = PathUtils.filename(path.replace(/\/$/, ""));
    } catch {
      return null;
    }
  } else {
    dirName = dataDir;
  }
  return PathUtils.join(
    Zotero.DataDirectory.dir,
    "mineru-viewer-cache",
    dirName,
  );
}

async function loadTranslationCache(cacheDir: string): Promise<any | null> {
  try {
    const cacheFile = PathUtils.join(cacheDir, TRANSLATION_CACHE_FILE);
    if (!(await IOUtils.exists(cacheFile))) return null;
    const text = await IOUtils.readUTF8(cacheFile);
    return JSON.parse(text);
  } catch (e) {
    ztoolkit.log("[MinerU] Failed to load translation cache:", e);
    return null;
  }
}

async function saveTranslationCache(
  cacheDir: string,
  cacheData: any,
): Promise<void> {
  try {
    const cacheFile = PathUtils.join(cacheDir, TRANSLATION_CACHE_FILE);
    await IOUtils.writeUTF8(cacheFile, JSON.stringify(cacheData, null, 2));
    ztoolkit.log("[MinerU] Translation cache saved to:", cacheFile);
    if (cacheData.translatedMarkdown) {
      try {
        const mdFile = PathUtils.join(cacheDir, "full_zh.md");
        await IOUtils.writeUTF8(mdFile, cacheData.translatedMarkdown);
      } catch (e) {
        ztoolkit.log("[MinerU] Failed to save full_zh.md:", e);
      }
    }
  } catch (e) {
    ztoolkit.log("[MinerU] Failed to save translation cache:", e);
  }
}

/** Read AI config from prefs (Zotero 9 — Services.prefs). */
export function readAIConfig(): any {
  const prefsPrefix = "extensions.zotero.mineruviewer";
  const getPref = (key: string, defaultValue: any) => {
    try {
      const branch = Services.prefs.getBranch(`${prefsPrefix}.`);
      const type = branch.getPrefType(key);
      if (type === 0) return defaultValue;
      if (type === 32) return branch.getStringPref(key);
      if (type === 64) return branch.getIntPref(key);
      if (type === 128) return branch.getBoolPref(key);
      return branch.getStringPref(key);
    } catch {
      return defaultValue;
    }
  };
  return {
    baseUrl: String(getPref("aiBaseUrl", "https://api.openai.com/v1")),
    apiKey: String(getPref("aiApiKey", "")),
    modelId: String(getPref("aiModelId", "gpt-4o")),
    maxTokens: parseInt(String(getPref("aiMaxTokens", 16384))) || 16384,
    contextTokens:
      parseInt(String(getPref("aiContextTokens", 128000))) || 128000,
    translationPrompt: String(getPref("aiTranslationPrompt", "")),
    retryCount: parseInt(String(getPref("aiRetryCount", 3))) || 3,
    temperature: parseFloat(String(getPref("aiTemperature", 0.3))) || 0.3,
  };
}

/* ---------------- ReaderSession ---------------- */

interface ReaderSession {
  itemID: number;
  reader: any;
  panelIframe: any | null;
  entry: PaperEntry;
  cacheDir: string | null;
  messageHandler: ((e: MessageEvent) => void) | null;
  win: Window;
  /** True while a PAPER_DATA injection poll loop is running. */
  injecting: boolean;
}

const sessions = new Map<number, ReaderSession>();

function getCacheDirForEntry(entry: PaperEntry): string | null {
  return getCacheDirFromDataDir(entry.paperData.dataDir);
}

/** Wire postMessage relay between the panel iframe and chrome (file I/O + PDF). */
function attachPanelBridge(session: ReaderSession): void {
  if (session.messageHandler) return;
  const iframe = session.panelIframe;
  if (!iframe) return;

  const handler = async (event: MessageEvent) => {
    if (event.source !== iframe.contentWindow) return;
    const msg = event.data;
    if (!msg || !msg.type) return;

    if (msg.type === "saveTranslationCache" && session.cacheDir) {
      await saveTranslationCache(session.cacheDir, msg.data);
      // update in-memory entry so re-opens see the new cache
      session.entry.translationCache = msg.data;
      iframe.contentWindow?.postMessage(
        { type: "saveTranslationCacheResult", success: true },
        "*",
      );
    } else if (msg.type === "loadTranslationCache") {
      iframe.contentWindow?.postMessage(
        {
          type: "loadTranslationCacheResult",
          cache: session.entry.translationCache,
        },
        "*",
      );
    } else if (msg.type === "scrollToBlock") {
      // Panel wants the native PDF to jump to a block's page+bbox
      scrollPdfToBlock(session.reader, msg.page, msg.bbox);
    } else if (msg.type === "highlightBlockInPdf") {
      // Panel wants a bbox overlay highlighted on the PDF
      const overlay = (await import("./reader-overlay")).highlightOverlayBox;
      overlay(session.reader, msg.blockId);
    } else if (msg.type === "reprocess") {
      // Panel wants to re-run MinerU extraction for this attachment
      ztoolkit.log("[MinerU] reprocess requested for", session.itemID);
      try {
        const item = Zotero.Items.get(session.itemID);
        if (item) {
          const { extractAndShow } = await import("./pipeline");
          void extractAndShow(true, { items: [item] });
        }
      } catch (e) {
        ztoolkit.log("[MinerU] reprocess failed", e);
      }
    }
  };
  session.messageHandler = handler;
  session.win.addEventListener("message", handler);
}

/** Called by the ItemPaneManager section hook when its iframe is ready. */
export function attachPanelIframe(
  itemID: number,
  iframe: any,
  win: Window,
): void {
  let session = sessions.get(itemID);
  const entry = getPaperEntry(itemID);
  if (!entry) return;
  if (!session) {
    // Reader may not be open yet (sidebar can render before reader resolves);
    // create a partial session so we can inject data now.
    session = {
      itemID,
      reader: null,
      panelIframe: iframe,
      entry,
      cacheDir: getCacheDirForEntry(entry),
      messageHandler: null,
      win,
      injecting: false,
    };
    sessions.set(itemID, session);
  } else {
    session.panelIframe = iframe;
    session.win = win;
    // src may have been re-set (iframe reused across items) → allow a fresh
    // injection poll even if a previous one is still running.
    session.injecting = false;
  }
  injectPaperDataIntoIframe(session);
  attachPanelBridge(session);
}

/** Inject PAPER_DATA + aiConfig + translationCache into the panel iframe.
 *
 * The sidebar <html:iframe> may still be at about:blank when onAsyncRender
 * fires (section just became visible / src just set). Assigning PAPER_DATA to
 * the about:blank window is useless — the window is replaced once
 * reader-panel.html loads, dropping the property. Also, DOMContentLoaded does
 * NOT bubble across iframes, so an external listener is unreliable.
 *
 * So we poll until the iframe has actually loaded reader-panel.html, then
 * assign and verify the assignment survived (window wasn't swapped mid-flight).
 */
function injectPaperDataIntoIframe(session: ReaderSession): void {
  const iframe = session.panelIframe;
  if (!iframe) return;
  if (session.injecting) return; // a poll loop is already running for this session
  session.injecting = true;

  const buildData = () => {
    const pd = session.entry.paperData;
    pd.aiConfig = session.entry.aiConfig;
    pd.translationCache = session.entry.translationCache;
    return pd;
  };

  const start = Date.now();
  const TIMEOUT = 10000;
  const tick = () => {
    if (!session.injecting) return;
    let contentWindow: any = null;
    try {
      contentWindow = iframe.contentWindow;
    } catch {
      contentWindow = null;
    }
    const href = (() => {
      try {
        return String(contentWindow?.location?.href || "");
      } catch {
        return "";
      }
    })();
    const ready = (() => {
      try {
        return iframe.contentDocument?.readyState;
      } catch {
        return "";
      }
    })();

    // Only inject once the iframe is actually showing reader-panel.html
    // (not about:blank) and the document is interactive/complete.
    const loadedOurPage =
      href.indexOf("reader-panel.html") !== -1 &&
      (ready === "interactive" || ready === "complete");

    if (loadedOurPage && contentWindow) {
      try {
        const pd = buildData();
        contentWindow.PAPER_DATA = pd;
        // Verify the assignment survived (window not swapped underneath us).
        if (contentWindow.PAPER_DATA === pd) {
          session.injecting = false;
          ztoolkit.log("[MinerU] PAPER_DATA injected into panel iframe");
          return;
        }
      } catch (e) {
        ztoolkit.log("[MinerU] inject PAPER_DATA attempt failed", e);
      }
    }

    if (Date.now() - start > TIMEOUT) {
      session.injecting = false;
      ztoolkit.log(
        "[MinerU] PAPER_DATA injection timed out (iframe never loaded reader-panel.html)",
      );
      return;
    }
    setTimeout(tick, 80);
  };
  tick();
}

/* ---------------- open ---------------- */

/** Prepare the paper entry (dataDir URI, translation cache, AI config) and
 * store it in the paper-store. Shared by the menu-triggered and auto-load
 * code paths. */
export async function preparePaperEntry(
  paperData: any,
  attachmentItem: Zotero.Item,
): Promise<PaperEntry> {
  const itemID = attachmentItem.id;

  // Convert dataDir to a file:// URI for <img> loading inside the panel iframe.
  if (paperData.dataDir && !paperData.dataDir.startsWith("file:")) {
    paperData.dataDir = Zotero.File.pathToFileURI(
      PathUtils.join(
        Zotero.DataDirectory.dir,
        "mineru-viewer-cache",
        paperData.dataDir,
      ),
    );
  }

  const cacheDir = getCacheDirFromDataDir(paperData.dataDir);
  let translationCache: any | null = null;
  if (cacheDir) {
    translationCache = await loadTranslationCache(cacheDir);
    if (translationCache) {
      ztoolkit.log(
        "[MinerU] Found translation cache:",
        translationCache.modelId,
      );
    }
  }

  const entry: PaperEntry = {
    paperData,
    cacheDir,
    aiConfig: readAIConfig(),
    translationCache,
  };
  setPaperEntry(itemID, entry);
  return entry;
}

/** Attach to an already-open reader: wait for the instance, set up the
 * session, inject the bbox overlay, wire the panel bridge, and focus the
 * MinerU section. */
export async function attachToReader(
  itemID: number,
  win: Window,
): Promise<void> {
  // Wait for the reader instance and initialize the bbox overlay.
  const reader = await waitForReader(itemID);
  if (!reader) {
    ztoolkit.log("[MinerU] Reader did not initialize for item", itemID);
    return;
  }
  const entry = getPaperEntry(itemID);
  if (!entry) {
    ztoolkit.log("[MinerU] attachToReader: no paper entry for", itemID);
    return;
  }

  let session = sessions.get(itemID);
  if (!session) {
    session = {
      itemID,
      reader,
      panelIframe: null,
      entry,
      cacheDir: entry.cacheDir,
      messageHandler: null,
      win,
      injecting: false,
    };
    sessions.set(itemID, session);
  } else {
    session.reader = reader;
    session.win = win;
  }

  await reader._initPromise;
  try {
    await injectOverlay(reader, entry.paperData, (blockId: number) => {
      // overlay box clicked → tell panel to highlight+scroll the block
      session?.panelIframe?.contentWindow?.postMessage(
        { type: "highlightBlock", blockId },
        "*",
      );
    });
  } catch (e) {
    ztoolkit.log("[MinerU] overlay injection failed", e);
  }

  // If the sidebar panel iframe was attached before the reader existed, the
  // bridge is already wired; otherwise it will be wired by attachPanelIframe.
  if (session.panelIframe) attachPanelBridge(session);

  // Auto-open the MinerU section in the reader's right sidebar so the user
  // doesn't see a blank/gray item pane before clicking the sidenav icon.
  focusReaderPanel(itemID, win);
}

/**
 * Open the PDF in Zotero's native reader and attach the MinerU panel.
 * Used by the right-click menu path (the reader is opened explicitly).
 */
export async function openReaderViewer(
  paperData: any,
  attachmentItem: Zotero.Item,
): Promise<void> {
  await preparePaperEntry(paperData, attachmentItem);
  const win = Zotero.getMainWindow();
  await (Zotero.Reader as any).open(attachmentItem.id, undefined, {
    openInWindow: false,
  });
  await attachToReader(attachmentItem.id, win);
}

/** Find the current reader's item-details in the context pane and open/scroll
 * to the MinerU translation section. */
function focusReaderPanel(itemID: number, win: Window): void {
  const PANE_ID = "mineruviewer-reader-panel";
  const tryFocus = () => {
    try {
      const session = sessions.get(itemID);
      const reader = session?.reader;
      if (!reader) return false;
      const tabID = reader.tabID || (win as any).Zotero_Tabs?.selectedID;
      const doc = win.document as any;
      const contextPane = doc.getElementById("zotero-context-pane-inner");
      const itemPaneDeck = contextPane?.querySelector("#zotero-context-pane-item-deck");
      const itemDetails = Array.from(itemPaneDeck?.children || []).find(
        (el: any) => el.tabID === tabID,
      ) as any;
      if (!itemDetails) return false;

      const pane = itemDetails.querySelector(`[data-pane="${PANE_ID}"]`);
      if (!pane) return false;

      // Expand the collapsible section and scroll it to the top of the item pane.
      if (typeof pane.open === "boolean") {
        pane.open = true;
      } else {
        pane.setAttribute("open", "true");
      }
      itemDetails.scrollToPane(PANE_ID, "instant");
      ztoolkit.log("[MinerU] focusReaderPanel: opened section", PANE_ID);
      return true;
    } catch (e) {
      ztoolkit.log("[MinerU] focusReaderPanel attempt failed", e);
      return false;
    }
  };

  // The item pane may not be rendered immediately; retry a few times.
  let attempts = 0;
  const tick = () => {
    if (tryFocus() || attempts > 20) return;
    attempts++;
    setTimeout(tick, 100);
  };
  tick();
}

/** Poll until Zotero.Reader has an instance for the given attachment itemID. */
async function waitForReader(
  itemID: number,
  timeoutMs = 10000,
): Promise<any | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const readers = (Zotero.Reader as any)._readers || [];
    for (const r of readers) {
      if (r.itemID === itemID) {
        await r._initPromise;
        return r;
      }
    }
    await new Promise((res) => setTimeout(res, 100));
  }
  return null;
}

/** Clean up a session when the reader tab closes. */
export function disposeReaderSession(itemID: number): void {
  const session = sessions.get(itemID);
  if (!session) return;
  if (session.messageHandler) {
    session.win.removeEventListener("message", session.messageHandler);
  }
  teardownOverlay(session.reader);
  sessions.delete(itemID);
}
