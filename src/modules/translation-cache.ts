/**
 * Translation Cache Module
 * Caches translated markdown to avoid repeated API calls
 */

interface CacheEntry {
  paperHash: string;
  modelId: string;
  promptHash: string;
  translatedMarkdown: string;
  timestamp: number;
}

/**
 * Simple string hash function
 */
function hashString(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash; // Convert to 32bit integer
  }
  return Math.abs(hash).toString(36);
}

/**
 * Generate cache key
 */
function generateCacheKey(
  paperContent: string,
  modelId: string,
  prompt: string
): string {
  const paperHash = hashString(paperContent);
  const promptHash = hashString(prompt);
  return `${paperHash}_${modelId}_${promptHash}`;
}

/**
 * Get cache directory path
 */
function getCacheDir(): string {
  return PathUtils.join(
    Zotero.DataDirectory.dir,
    "mineru-viewer-cache",
    "translations"
  );
}

/**
 * Get cached translation
 */
export async function getTranslationCache(
  paperContent: string,
  modelId: string,
  prompt: string
): Promise<string | null> {
  try {
    const key = generateCacheKey(paperContent, modelId, prompt);
    const cacheDir = getCacheDir();
    const cacheFile = PathUtils.join(cacheDir, `${key}.json`);

    const content = await IOUtils.readUTF8(cacheFile);
    const entry: CacheEntry = JSON.parse(content);

    return entry.translatedMarkdown;
  } catch {
    return null;
  }
}

/**
 * Save translation to cache
 */
export async function saveTranslationCache(
  paperContent: string,
  modelId: string,
  prompt: string,
  translatedMarkdown: string
): Promise<void> {
  try {
    const key = generateCacheKey(paperContent, modelId, prompt);
    const cacheDir = getCacheDir();
    const cacheFile = PathUtils.join(cacheDir, `${key}.json`);

    // Ensure directory exists
    await IOUtils.makeDirectory(cacheDir, { ignoreExisting: true });

    const entry: CacheEntry = {
      paperHash: hashString(paperContent),
      modelId,
      promptHash: hashString(prompt),
      translatedMarkdown,
      timestamp: Date.now(),
    };

    await IOUtils.writeUTF8(cacheFile, JSON.stringify(entry, null, 2));
  } catch (error) {
    console.error("Failed to save translation cache:", error);
  }
}

/**
 * Clear translation cache for specific content
 */
export async function clearTranslationCache(
  paperContent: string,
  modelId: string,
  prompt: string
): Promise<void> {
  try {
    const key = generateCacheKey(paperContent, modelId, prompt);
    const cacheDir = getCacheDir();
    const cacheFile = PathUtils.join(cacheDir, `${key}.json`);

    await IOUtils.remove(cacheFile);
  } catch {
    // File doesn't exist, ignore
  }
}

/**
 * Clear all translation caches
 */
export async function clearAllTranslationCaches(): Promise<void> {
  try {
    const cacheDir = getCacheDir();
    const entries = await IOUtils.getChildren(cacheDir);

    for (const entry of entries) {
      if (entry.endsWith(".json")) {
        await IOUtils.remove(entry);
      }
    }
  } catch (error) {
    console.error("Failed to clear translation caches:", error);
  }
}
