/**
 * Auto-load: when a PDF is opened in Zotero's native reader, detect whether
 * MinerU extraction results are cached for it. If so, build the paper data and
 * attach the translation panel automatically — no right-click menu needed.
 *
 * If no cache exists, the reader-panel section shows a "Process with MinerU"
 * button instead (handled in reader-panel.ts).
 */

import { getCachedExtract, type ExtractedData } from "./zip-cache";
import { buildPaperData } from "./build-data";
import { hasPaperEntry } from "./paper-store";
import {
  preparePaperEntry,
  attachToReader,
} from "./reader-window";

let registered = false;
let handler: ((event: any) => void) | null = null;

/** itemIDs currently being auto-loaded, to avoid duplicate concurrent loads. */
const loading = new Map<number, Promise<boolean>>();

/** Check whether an item is a PDF attachment. */
function isPdfAttachment(item: Zotero.Item | undefined): boolean {
  return !!(
    item &&
    item.isAttachment() &&
    item.attachmentContentType === "application/pdf"
  );
}

/** Build paper data from a cached extraction and attach it to the open reader. */
async function loadFromCache(
  item: Zotero.Item,
  extracted: ExtractedData,
): Promise<void> {
  // Use cache as-is. Code refine only runs in the extract pipeline, not on open.
  const paperData = buildPaperData(extracted.contentList, extracted.layout, {
    dataDir: extracted.dataDirName,
    pdfPath: extracted.originPdfPath,
    blockList: extracted.blockList,
  });
  await preparePaperEntry(paperData, item);
  const win = Zotero.getMainWindow();
  await attachToReader(item.id, win);
}

/** Detect cache for the given PDF attachment and auto-load if present. */
export async function autoSetupIfCached(
  item: Zotero.Item,
): Promise<boolean> {
  const itemID = item.id;
  if (hasPaperEntry(itemID)) return true; // already loaded
  // If a load is already in progress for this item, wait for it.
  const existing = loading.get(itemID);
  if (existing) return existing;

  const promise = (async () => {
    const pdfPath = await item.getFilePathAsync();
    if (!pdfPath) return false;

    try {
      const extracted = await getCachedExtract(pdfPath);
      if (!extracted) return false;
      // Re-check: another path may have loaded it while we were reading cache.
      if (hasPaperEntry(itemID)) return true;
      ztoolkit.log("[MinerU] auto-setup: cached extraction found for", itemID);
      await loadFromCache(item, extracted);
      return true;
    } catch (e) {
      ztoolkit.log("[MinerU] auto-setup failed", e);
      return false;
    }
  })();

  loading.set(itemID, promise);
  try {
    return await promise;
  } finally {
    loading.delete(itemID);
  }
}

/** Register a reader event listener that triggers auto-load on reader open. */
export function registerAutoSetup(): void {
  if (registered) return;
  // 'renderToolbar' fires when a reader tab is opened or selected. We use it
  // as a hook to detect newly-opened PDFs and auto-load cached extractions.
  handler = async (event: any) => {
    try {
      const reader = event?.reader;
      const itemID = reader?.itemID;
      ztoolkit.log("[MinerU] auto-setup: renderToolbar fired, itemID", itemID);
      if (!itemID) return;
      const item = Zotero.Items.get(itemID);
      if (!isPdfAttachment(item)) {
        ztoolkit.log("[MinerU] auto-setup: not a PDF attachment");
        return;
      }
      if (hasPaperEntry(itemID)) {
        ztoolkit.log("[MinerU] auto-setup: already loaded", itemID);
        return; // already loaded
      }
      // Wait for the reader to finish initializing before attaching.
      if (reader._initPromise) await reader._initPromise;
      ztoolkit.log("[MinerU] auto-setup: attempting cached load for", itemID);
      const ok = await autoSetupIfCached(item);
      ztoolkit.log("[MinerU] auto-setup: cached load result", ok);
    } catch (e) {
      ztoolkit.log("[MinerU] auto-setup listener error", e);
    }
  };
  try {
    (Zotero.Reader as any).registerEventListener(
      "renderToolbar",
      handler,
      "mineruviewer@paper-go",
    );
    registered = true;
    ztoolkit.log("[MinerU] auto-setup listener registered");
  } catch (e) {
    ztoolkit.log("[MinerU] registerAutoSetup failed", e);
  }
}

export function unregisterAutoSetup(): void {
  if (!registered || !handler) return;
  try {
    (Zotero.Reader as any).unregisterEventListener("renderToolbar", handler);
  } catch (e) {
    ztoolkit.log("[MinerU] unregisterAutoSetup failed", e);
  }
  registered = false;
  handler = null;
}
