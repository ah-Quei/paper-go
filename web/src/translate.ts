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
  createBlockAccumulator,
  extractTranslatableBlocks,
  filterEmptyBlocks,
  hashString,
  mergeTranslation,
  type TranslatableBlock,
  type TranslatedBlock,
} from "../../userscript/src/translate";
import type { PaperData } from "../../userscript/src/paper-data";
import type { Viewer } from "./reader/viewer";
import { getTranslation, saveTranslation, translateViaServer } from "./api";
import type { ServerSettings } from "./api";

export interface TranslateRun {
  paperId: string;
  data: PaperData;
  settings: ServerSettings;
  onBlock?: (done: number, total: number) => void;
}

/**
 * Cache key for one paper's translation. `t2` retires records written by the
 * first streaming implementation, which could store a block's opening snapshot
 * instead of its finished translation.
 */
export function translationCacheKey(
  paperId: string,
  blocks: TranslatableBlock[],
  settings: Pick<ServerSettings, "aiModelId" | "aiTranslationPrompt">,
): string {
  return `t2:${paperId}:${hashString(blocks.map((b) => b.content).join(""))}:${settings.aiModelId}:${hashString(settings.aiTranslationPrompt || "")}`;
}

export interface TranslateResult {
  blocks: TranslatedBlock[];
  fromCache: boolean;
}

/**
 * Translate the whole paper. Returns the block list; throws with a readable
 * message on failure. A server-cached translation for the same key short-
 * circuits the model call entirely.
 */
export async function runTranslation(
  run: TranslateRun,
): Promise<TranslateResult> {
  const { paperId, data, settings } = run;
  const all = extractTranslatableBlocks(data.blocks);
  const blocks = filterEmptyBlocks(all);
  if (!blocks.length) throw new Error("没有可翻译的块");

  const key = translationCacheKey(paperId, blocks, settings);
  const cached = await getTranslation(paperId);
  if (
    cached?.key === key &&
    Array.isArray(cached.blocks) &&
    cached.blocks.length
  )
    return { blocks: cached.blocks as TranslatedBlock[], fromCache: true };

  const { system, user } = buildPrompts(blocks, data, settings);
  const acc = createBlockAccumulator({
    totalBlocks: blocks.length,
    onBlock: (_id, _text, pct) =>
      run.onBlock?.(Math.round((pct / 100) * blocks.length), blocks.length),
  });
  await translateViaServer(
    { system, user, maxTokens: settings.aiMaxTokens },
    (chunk) => acc.consume(chunk),
  );
  acc.consume("", true);

  const missing = blocks.filter(
    (b) => !b.skipTranslation && !(acc.results.get(b.id) || "").trim(),
  );
  if (missing.length)
    throw new Error(
      `翻译不完整：还有 ${missing.length} 个块没有译文（可能达到 max_tokens 上限，可在设置里调大后重试）`,
    );

  const translated: TranslatedBlock[] = blocks.map((b) => {
    const text = (acc.results.get(b.id) || "").trim();
    return {
      blockId: b.id,
      originalId: b.originalId,
      type: b.type,
      paperType: b.paperType,
      translatedText: b.skipTranslation ? "" : text,
      skipTranslation: !!b.skipTranslation,
      hasTranslation: !!b.skipTranslation || (!!text && text !== b.content),
    };
  });

  await saveTranslation(paperId, {
    key,
    modelId: settings.aiModelId,
    promptHash: hashString(settings.aiTranslationPrompt || ""),
    contentHash: contentHashOf(blocks),
    timestamp: Date.now(),
    blocks: translated,
  });
  return { blocks: translated, fromCache: false };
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
