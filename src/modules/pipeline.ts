/**
 * Pipeline orchestrator: right-click menu → resolve PDF attachment →
 * (cache | MinerU API) → build-data → open viewer window.
 */

import { config } from "../../package.json";
import { getPref } from "../utils/prefs";
import { getString } from "../utils/locale";
import { extractPdf, getToken } from "./mineru-client";
import {
  getCachedExtract,
  extractAndCache,
  clearExtractCache,
  type ExtractedData,
} from "./zip-cache";
import { buildPaperData } from "./build-data";
import { refineCodeBlocks } from "./code-refine";
import { openReaderViewer } from "./reader-window";

/** Resolve the selected item to a PDF attachment path (or null).
 *  Accepts the MenuManager context object when invoked from a menu; falls
 *  back to the active Zotero pane selection otherwise. */
async function resolvePdfAttachment(
  contextObj?: any,
): Promise<Zotero.Item | null> {
  let items: Zotero.Item[];
  if (contextObj?.items && contextObj.items.length) {
    items = contextObj.items;
  } else {
    items = Zotero.getActiveZoteroPane().getSelectedItems();
  }
  if (!items.length) return null;

  for (const item of items) {
    if (
      item.isAttachment() &&
      item.attachmentContentType === "application/pdf"
    ) {
      return item;
    }
    // regular item (e.g. a journal article) → look for a child PDF attachment
    if (item.isRegularItem()) {
      const attachments = item.getAttachments();
      for (const attId of attachments) {
        const att = Zotero.Items.get(attId);
        if (
          att.isAttachment() &&
          att.attachmentContentType === "application/pdf"
        ) {
          return att;
        }
      }
    }
  }
  return null;
}

export async function extractAndShow(
  force: boolean,
  contextObj?: any,
): Promise<void> {
  const item = await resolvePdfAttachment(contextObj);
  if (!item) {
    new ztoolkit.ProgressWindow(config.addonName)
      .createLine({
        text: "Select a PDF attachment first.",
        type: "fail",
        progress: 100,
      })
      .show();
    return;
  }

  // API key check
  try {
    getToken();
  } catch {
    new ztoolkit.ProgressWindow(config.addonName)
      .createLine({
        text: getString("progress-no-apikey"),
        type: "fail",
        progress: 100,
      })
      .show();
    return;
  }

  const pdfPathRaw = await item.getFilePathAsync();
  if (!pdfPathRaw) {
    new ztoolkit.ProgressWindow(config.addonName)
      .createLine({ text: "PDF file not found.", type: "fail", progress: 100 })
      .show();
    return;
  }
  const pdfPath: string = pdfPathRaw;
  const popup = new ztoolkit.ProgressWindow(config.addonName, {
    closeOnClick: true,
    closeTime: -1,
  })
    .createLine({
      text: getString("progress-parsing"),
      type: "default",
      progress: 30,
    })
    .show();

  try {
    let extracted: ExtractedData | null = null;
    // View-from-cache: skip MinerU API + skip code-refine LLM.
    let fromCache = false;
    ztoolkit.log(
      "[MinerU] extractAndShow start, force=",
      force,
      "pdf=",
      pdfPath,
    );

    if (force) {
      // Explicit re-parse: wipe cache → MinerU → code refine.
      popup.changeLine({
        text: "清除本地缓存…",
        type: "default",
        progress: 35,
      });
      await clearExtractCache(pdfPath);
      extracted = null;
      fromCache = false;
    } else {
      extracted = await getCachedExtract(pdfPath);
      if (extracted) {
        fromCache = true;
        ztoolkit.log("[MinerU] using cached extract:", extracted.cacheDir);
        popup.changeLine({
          text: "读取本地缓存…",
          type: "default",
          progress: 70,
        });
      }
    }

    if (!extracted) {
      fromCache = false;
      popup.changeLine({ text: getString("progress-uploading"), progress: 40 });
      ztoolkit.log("[MinerU] calling MinerU API (upload + parse)…");
      const zipUrl = await extractPdf(pdfPath, {
        modelVersion: getPref("modelVersion"),
        enableTable: getPref("enableTable"),
        enableFormula: getPref("enableFormula"),
        isOcr: getPref("isOcr"),
        language: getPref("language"),
        pageRanges: getPref("pageRanges"),
      });
      popup.changeLine({
        text: getString("progress-downloading"),
        progress: 85,
      });
      extracted = await extractAndCache(pdfPath, zipUrl);
      ztoolkit.log("[MinerU] fresh extract ready:", extracted.cacheDir);
    }

    let contentList = extracted.contentList;

    // Code refine only after a fresh MinerU run (first time or force reparse).
    // "View with MinerU" on cache must not call the LLM every open.
    if (!fromCache) {
      popup.changeLine({
        text: "整理代码块…",
        type: "default",
        progress: 90,
      });
      try {
        const refined = await refineCodeBlocks(contentList, {
          cacheDir: extracted.cacheDir,
          onProgress: (msg, p) => {
            popup.changeLine({
              text: msg,
              type: "default",
              progress: p ?? 92,
            });
          },
        });
        contentList = refined.contentList;
        if (!refined.skipped && refined.changed > 0) {
          ztoolkit.log(
            "[MinerU] code refine applied:",
            refined.changed,
            "/",
            refined.total,
          );
        }
      } catch (e: any) {
        const msg =
          e?.message ||
          (typeof e === "string" ? e : null) ||
          (() => {
            try {
              return JSON.stringify(e);
            } catch {
              return String(e);
            }
          })();
        ztoolkit.log(
          "[MinerU] code refine failed, using raw MinerU output:",
          msg,
        );
      }
    } else {
      ztoolkit.log("[MinerU] skip code refine (view from cache)");
    }

    popup.changeLine({
      text: getString("progress-done"),
      type: "success",
      progress: 100,
    });
    popup.startCloseTimer(3000);

    const paperData = buildPaperData(contentList, extracted.layout, {
      dataDir: extracted.dataDirName,
      pdfPath: extracted.originPdfPath,
      blockList: extracted.blockList,
    });

    await openReaderViewer(paperData, item);
  } catch (e: any) {
    popup.changeLine({
      text: `${getString("progress-failed")}: ${e?.message || e}`,
      type: "fail",
      progress: 100,
    });
    ztoolkit.log("MinerU extraction error", e);
  }
}
