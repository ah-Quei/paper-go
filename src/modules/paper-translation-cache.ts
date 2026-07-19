/**
 * Per-paper translation cache on disk.
 *
 * Stored next to MinerU extract results as `translation_cache.json`
 * (and optional `full_zh.md`). Not the old global hash-keyed cache.
 */

export const TRANSLATION_CACHE_FILE = "translation_cache.json";
export const TRANSLATION_MD_FILE = "full_zh.md";

export type PaperTranslationCache = {
  contentHash?: string;
  modelId?: string;
  promptHash?: string;
  timestamp?: number;
  translatedMarkdown?: string;
  blocks?: any[];
  [key: string]: unknown;
};

function cachePath(cacheDir: string): string {
  return PathUtils.join(cacheDir, TRANSLATION_CACHE_FILE);
}

/** Load translation_cache.json from a paper cache directory. */
export async function loadPaperTranslationCache(
  cacheDir: string,
): Promise<PaperTranslationCache | null> {
  try {
    const cacheFile = cachePath(cacheDir);
    if (!(await IOUtils.exists(cacheFile))) return null;
    const text = await IOUtils.readUTF8(cacheFile);
    return JSON.parse(text) as PaperTranslationCache;
  } catch (e) {
    ztoolkit.log("[MinerU] Failed to load translation cache:", e);
    return null;
  }
}

/** Persist translation cache (+ full_zh.md when markdown present). */
export async function savePaperTranslationCache(
  cacheDir: string,
  cacheData: PaperTranslationCache,
): Promise<void> {
  try {
    const cacheFile = cachePath(cacheDir);
    await IOUtils.writeUTF8(cacheFile, JSON.stringify(cacheData, null, 2));
    ztoolkit.log("[MinerU] Translation cache saved to:", cacheFile);
    if (cacheData.translatedMarkdown) {
      try {
        const mdFile = PathUtils.join(cacheDir, TRANSLATION_MD_FILE);
        await IOUtils.writeUTF8(mdFile, cacheData.translatedMarkdown);
      } catch (e) {
        ztoolkit.log("[MinerU] Failed to save full_zh.md:", e);
      }
    }
  } catch (e) {
    ztoolkit.log("[MinerU] Failed to save translation cache:", e);
  }
}

/** Delete translation_cache.json for a paper (full_zh.md left as-is). */
export async function clearPaperTranslationCache(
  cacheDir: string,
): Promise<void> {
  try {
    const cacheFile = cachePath(cacheDir);
    if (await IOUtils.exists(cacheFile)) await IOUtils.remove(cacheFile);
  } catch (e) {
    ztoolkit.log("[MinerU] Failed to clear translation cache:", e);
  }
}
