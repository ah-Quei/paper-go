/**
 * In-memory store mapping a PDF attachment itemID to its MinerU paper data.
 *
 * The reader sidebar panel (registered via ItemPaneManager.registerSection) is
 * generic: it renders for every reader tab. To know which reader tabs have
 * MinerU data, we look the attachment item up here.
 *
 * Entries are added by the pipeline right before opening the native reader,
 * and consumed by the panel's onAsyncRender / onItemChange hooks.
 */

export interface PaperEntry {
  /** MinerU PAPER_DATA (blocks, pageSizes, title, dataDir, ...) */
  paperData: any;
  /** Filesystem path to the per-paper cache directory. */
  cacheDir: string | null;
  /** AI config snapshot read from prefs at extraction time. */
  aiConfig: any;
  /** Pre-loaded translation cache (or null). */
  translationCache: any | null;
}

const store = new Map<number, PaperEntry>();

/**
 * ItemIDs for which the user explicitly opened MinerU (right-click menu).
 * The sidebar tab is only shown while the item is in this set — not for every
 * PDF the user opens in the reader.
 */
const activatedItemIDs = new Set<number>();

export function setPaperEntry(itemID: number, entry: PaperEntry): void {
  store.set(itemID, entry);
}

export function getPaperEntry(itemID: number): PaperEntry | undefined {
  return store.get(itemID);
}

export function hasPaperEntry(itemID: number): boolean {
  return store.has(itemID);
}

export function deletePaperEntry(itemID: number): void {
  store.delete(itemID);
}

/** Mark that the user invoked MinerU for this attachment (menu / reprocess). */
export function activateMinerUPanel(itemID: number): void {
  activatedItemIDs.add(itemID);
}

/** Whether the MinerU sidebar tab should be visible for this attachment. */
export function isMinerUPanelActivated(itemID: number): boolean {
  return activatedItemIDs.has(itemID);
}

/** Clear activation when the reader tab is closed. */
export function deactivateMinerUPanel(itemID: number): void {
  activatedItemIDs.delete(itemID);
}
