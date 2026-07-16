/**
 * Open the MinerU viewer as a Zotero tab (not a separate window).
 *
 * Reads the PDF bytes with IOUtils in the chrome-privileged parent and passes
 * them to the viewer, so pdf.js never tries to XHR a file:// URI (which throws
 * "XMLHttpRequest.withCredentials setter: must not be sending" in chrome
 * windows). The viewer loads in a chrome:// iframe inside the tab container.
 */

import { config } from "../../package.json";

/** Translation cache file name stored alongside MinerU extraction results. */
const TRANSLATION_CACHE_FILE = "translation_cache.json";

/** Compute the cache directory for this paper from paperData.dataDir. */
function getCacheDirFromDataDir(dataDir: string): string | null {
  // dataDir is either a file:// URI or a directory name.
  // We need the actual filesystem path to the cache directory.
  let dirName: string;
  if (dataDir.startsWith("file://")) {
    // Extract directory name from file URI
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

/** Load translation cache from disk (if it exists). */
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

/** Save translation cache to disk. */
async function saveTranslationCache(
  cacheDir: string,
  cacheData: any,
): Promise<void> {
  try {
    const cacheFile = PathUtils.join(cacheDir, TRANSLATION_CACHE_FILE);
    await IOUtils.writeUTF8(cacheFile, JSON.stringify(cacheData, null, 2));
    ztoolkit.log("[MinerU] Translation cache saved to:", cacheFile);
  } catch (e) {
    ztoolkit.log("[MinerU] Failed to save translation cache:", e);
  }
}

export async function openViewer(
  paperData: any,
  pdfLocalPath: string,
): Promise<string> {
  // Read PDF bytes here (chrome-privileged) — bypasses pdf.js XHR which fails
  // with withCredentials errors on file:// URIs.
  paperData.pdfData = await IOUtils.read(pdfLocalPath);

  // Convert local paths to file:// URIs for <img> loading.
  if (paperData.dataDir && !paperData.dataDir.startsWith("file:")) {
    paperData.dataDir = Zotero.File.pathToFileURI(
      PathUtils.join(
        Zotero.DataDirectory.dir,
        "mineru-viewer-cache",
        paperData.dataDir,
      ),
    );
  }

  // Load translation cache (if exists) from the cache directory
  const cacheDir = getCacheDirFromDataDir(paperData.dataDir);
  let translationCache = null;
  if (cacheDir) {
    translationCache = await loadTranslationCache(cacheDir);
    if (translationCache) {
      ztoolkit.log("[MinerU] Found translation cache:", translationCache.modelId);
      paperData.translationCache = translationCache;
    }
  }

  const title = paperData.title || "MinerU Viewer";

  // Zotero_Tabs._update() iterates all tabs and accesses tab.data.icon. If
  // data is undefined it throws "can't access property 'icon', tab data is
  // undefined". Must pass data: {} (the library tab does the same).
  const win = Zotero.getMainWindow();
  const Zotero_Tabs = (win as any).Zotero_Tabs;
  const { id, container } = Zotero_Tabs.add({
    type: "mineru-viewer",
    title,
    data: {}, // REQUIRED — _update crashes without this
    select: true,
  });

  // Embed the viewer in a chrome:// iframe inside the tab container.
  const doc = container.ownerDocument;
  const iframe = doc.createXULElement("iframe");
  iframe.setAttribute("src", `chrome://${config.addonRef}/content/viewer.html`);
  iframe.setAttribute("flex", "1");
  iframe.style.border = "none";
  iframe.style.width = "100%";
  iframe.style.height = "100%";
  container.appendChild(iframe);

  // Inject PAPER_DATA and AI config before viewer.js initializes.
  // DOMContentLoaded fires before deferred scripts run, so the data is
  // ready when onReady() polls.
  iframe.addEventListener(
    "DOMContentLoaded",
    () => {
      try {
        // Get AI config from preferences
        const prefsPrefix = "extensions.zotero.mineruviewer";

        // Read preference value via Services.prefs (works in Zotero 9)
        // Detects pref type to use the correct getter (string/int/bool)
        const getPref = (key: string, defaultValue: any) => {
          try {
            const branch = Services.prefs.getBranch(`${prefsPrefix}.`);
            const type = branch.getPrefType(key);
            if (type === 0) return defaultValue; // PREF_INVALID
            if (type === 32) return branch.getStringPref(key);   // PREF_STRING
            if (type === 64) return branch.getIntPref(key);      // PREF_INT
            if (type === 128) return branch.getBoolPref(key);    // PREF_BOOL
            return branch.getStringPref(key);
          } catch (e) {
            return defaultValue;
          }
        };

        const aiConfig = {
          baseUrl: String(getPref("aiBaseUrl", "https://api.openai.com/v1")),
          apiKey: String(getPref("aiApiKey", "")),
          modelId: String(getPref("aiModelId", "gpt-4o")),
          maxTokens: parseInt(String(getPref("aiMaxTokens", 16384))) || 16384,
          contextTokens: parseInt(String(getPref("aiContextTokens", 128000))) || 128000,
          translationPrompt: String(getPref("aiTranslationPrompt", "")),
          retryCount: parseInt(String(getPref("aiRetryCount", 3))) || 3,
          temperature: parseFloat(String(getPref("aiTemperature", 0.3))) || 0.3,
        };

        paperData.aiConfig = aiConfig;
        (iframe.contentWindow as any).PAPER_DATA = paperData;
      } catch (e) {
        ztoolkit.log("Failed to inject PAPER_DATA", e);
      }
    },
    { capture: true, once: true },
  );

  // Listen for messages from the iframe (viewer.js) to save translation cache.
  // The iframe runs in a content context and cannot access IOUtils directly,
  // so it sends a postMessage to the parent (chrome-privileged) to do file I/O.
  const messageHandler = async (event: MessageEvent) => {
    // Only handle messages from our iframe
    if (event.source !== iframe.contentWindow) return;

    const msg = event.data;
    if (!msg || !msg.type) return;

    if (msg.type === "saveTranslationCache" && cacheDir) {
      ztoolkit.log("[MinerU] Received saveTranslationCache request");
      await saveTranslationCache(cacheDir, msg.data);
      // Also save as full_zh.md (human-readable Chinese markdown)
      if (msg.data.translatedMarkdown) {
        try {
          const mdFile = PathUtils.join(cacheDir, "full_zh.md");
          await IOUtils.writeUTF8(mdFile, msg.data.translatedMarkdown);
          ztoolkit.log("[MinerU] Chinese markdown saved to:", mdFile);
        } catch (e) {
          ztoolkit.log("[MinerU] Failed to save full_zh.md:", e);
        }
      }
      // Send confirmation back to iframe
      iframe.contentWindow?.postMessage(
        { type: "saveTranslationCacheResult", success: true },
        "*",
      );
    }

    if (msg.type === "loadTranslationCache" && cacheDir) {
      const cache = await loadTranslationCache(cacheDir);
      iframe.contentWindow?.postMessage(
        { type: "loadTranslationCacheResult", cache },
        "*",
      );
    }
  };

  win.addEventListener("message", messageHandler);

  // Clean up message listener when the tab is closed
  const cleanup = () => {
    win.removeEventListener("message", messageHandler);
  };
  iframe.addEventListener("unload", cleanup, { once: true });

  return id;
}
