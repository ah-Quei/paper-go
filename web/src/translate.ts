/**
 * Web translation flow — protocol shared with the userscript/plugin, transport
 * pointed at our own server.
 *
 * The server holds the AI key and proxies the provider's SSE stream; the
 * <block id> parsing is the shared accumulator from userscript/src/translate.ts,
 * so a translation produced here is interchangeable with the other two builds.
 * Finished translations are cached server-side next to the paper, so they
 * survive browser cache clears and are shared across devices on the LAN.
 */

import {
  buildPrompts,
  contentHashOf,
  extractTranslatableBlocks,
  filterEmptyBlocks,
  hashString,
  mergeTranslation,
  type TranslatableBlock,
  type TranslatedBlock,
} from "../../userscript/src/translate";
import type { PaperData } from "../../userscript/src/paper-data";
import type { Viewer } from "./reader/viewer";
import type { ServerSettings } from "./api";
import type { TranslationStartPayload } from "../server/translation";

/**
 * Cache key for one paper's translation. `t4` includes reasoning effort and
 * context budget so changing either setting does not reuse an old translation.
 */
export function translationCacheKey(
  paperId: string,
  blocks: TranslatableBlock[],
  settings: Pick<
    ServerSettings,
    | "aiModelId"
    | "aiTranslationPrompt"
    | "aiReasoningEffort"
    | "aiContextWindow"
  >,
): string {
  return `t4:${paperId}:${hashString(blocks.map((b) => b.content).join(""))}:${settings.aiModelId}:${settings.aiReasoningEffort || "default"}:${settings.aiContextWindow || 0}:${hashString(settings.aiTranslationPrompt || "")}`;
}

/**
 * Pack the shared translation protocol into a durable server job request.
 * The browser sends this once; the server keeps working after navigation or
 * refresh, so no model stream is tied to the page lifecycle.
 */
export function buildTranslationPayload(
  paperId: string,
  data: PaperData,
  settings: ServerSettings,
): TranslationStartPayload {
  const blocks = filterEmptyBlocks(extractTranslatableBlocks(data.blocks));
  if (!blocks.length) throw new Error("没有可翻译的块");
  const { system, user } = buildPrompts(blocks, data, settings);
  return {
    system,
    user,
    totalBlocks: blocks.length,
    maxTokens: settings.aiMaxTokens,
    contextWindow: settings.aiContextWindow,
    blocks: blocks.map((block) => ({
      id: block.id,
      originalId: block.originalId,
      type: block.type,
      paperType: block.paperType,
      skipTranslation: !!block.skipTranslation,
    })),
    cache: {
      key: translationCacheKey(paperId, blocks, settings),
      modelId: settings.aiModelId,
      promptHash: hashString(settings.aiTranslationPrompt || ""),
      contentHash: contentHashOf(blocks),
    },
  };
}

/** Swap every block between its original HTML and its translation. */
export function applyTranslation(
  viewer: Viewer,
  data: PaperData,
  translated: TranslatedBlock[] | null,
): void {
  const map = new Map((translated || []).map((t) => [t.originalId, t]));
  for (const b of data.blocks) {
    const t = map.get(b.id);
    if (!t || t.skipTranslation || !t.hasTranslation) {
      viewer.replaceBlockHtml(b.id, b.html);
      continue;
    }
    viewer.replaceBlockHtml(
      b.id,
      mergeTranslation(
        b.html,
        { type: b.type as any, paperType: b.type } as any,
        t.translatedText,
      ),
    );
  }
}
