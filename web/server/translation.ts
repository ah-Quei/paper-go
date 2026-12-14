/**
 * Background translation runner.
 *
 * The browser submits the already-packed prompt + block metadata, then it is
 * free to navigate away. This module calls the OpenAI-compatible provider,
 * parses the same <block id> protocol as the other clients, reports progress,
 * and returns a cache record that JobManager persists next to the paper.
 */

import { getConfig } from "./config";

export interface TranslationBlockMeta {
  id: number;
  originalId: number;
  type: string;
  paperType: string;
  skipTranslation?: boolean;
}

export interface TranslationCacheMeta {
  key: string;
  modelId: string;
  promptHash: string;
  contentHash: string;
}

export interface TranslatedBlockRecord {
  blockId: number;
  originalId: number;
  type: string;
  paperType: string;
  translatedText: string;
  skipTranslation: boolean;
  hasTranslation: boolean;
}

export interface TranslationRecord extends TranslationCacheMeta {
  timestamp: number;
  blocks: TranslatedBlockRecord[];
}

export interface TranslationStartPayload {
  system: string;
  user: string;
  totalBlocks: number;
  maxTokens?: number;
  contextWindow?: number;
  blocks: TranslationBlockMeta[];
  cache: TranslationCacheMeta;
}

export interface TranslationJobState {
  paperId: string;
  status: "queued" | "running" | "done" | "error";
  key: string;
  modelId: string;
  totalBlocks: number;
  completedBlocks: number;
  phase: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

function parseCompletedBlocks(text: string): { id: number; content: string }[] {
  const blocks: { id: number; content: string }[] = [];
  const re = /<block\s+id="(\d+)"[^>]*>([\s\S]*?)<\/block>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    blocks.push({
      id: Number.parseInt(match[1], 10),
      content: match[2].trim(),
    });
  }
  return blocks;
}

function estimateTokens(text: string): number {
  // Conservative heuristic for mixed English + LaTeX academic text.
  return Math.ceil(String(text || "").length / 2);
}

/** Split the packed prompt into batches that fit the configured context. */
export function splitTranslationPrompt(
  user: string,
  contextWindow: number,
  maxOutput: number,
): string[] {
  if (!contextWindow || contextWindow <= 0) return [user];
  const budget = contextWindow - maxOutput - 2000;
  if (budget < 4000)
    throw new Error("上下文窗口太小，请调大 aiContextWindow 或调小 Max Tokens");

  const matches = [
    ...user.matchAll(/<block\s+id="\d+"[^>]*>[\s\S]*?<\/block>/g),
  ];
  if (!matches.length) return [user];
  const head = user.slice(0, matches[0].index);
  const tail = user.slice(
    (matches[matches.length - 1].index || 0) +
      matches[matches.length - 1][0].length,
  );
  const batches: string[][] = [];
  let current: string[] = [];
  let used = estimateTokens(head);

  for (const match of matches) {
    const block = match[0];
    const tokens = estimateTokens(block);
    if (tokens > budget)
      throw new Error("单个内容块超过上下文预算，请调大上下文窗口");
    if (current.length && used + tokens > budget) {
      batches.push(current);
      current = [];
      used = estimateTokens(head);
    }
    current.push(block);
    used += tokens;
  }
  if (current.length) batches.push(current);

  return batches.map((blocks) => {
    const count = blocks.length;
    const batchHead = head
      .replace(/共 \d+ 个块/g, `共 ${count} 个块`)
      .replace(/全部 \d+ 个块/g, `全部 ${count} 个块`);
    const batchTail = tail
      .replace(/共 \d+ 个块/g, `共 ${count} 个块`)
      .replace(/全部 \d+ 个块/g, `全部 ${count} 个块`);
    return `${batchHead}\n\n${blocks.join("\n\n")}\n\n${batchTail}`;
  });
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
      .join("");
  return "";
}

export async function runTranslationTask(
  payload: TranslationStartPayload,
  onProgress: (completed: number, total: number) => void,
): Promise<TranslationRecord> {
  const cfg = getConfig();
  if (!cfg.aiApiKey) throw new Error("尚未配置 AI API Key");
  if (!payload.system || !payload.user) throw new Error("翻译提示词为空");
  if (!Array.isArray(payload.blocks) || !payload.blocks.length)
    throw new Error("没有可翻译的块");

  const base = String(cfg.aiBaseUrl || "").replace(/\/$/, "");
  if (!base) throw new Error("AI Base URL 为空");
  const maxTokens = payload.maxTokens || cfg.aiMaxTokens;
  const contextWindow = payload.contextWindow || cfg.aiContextWindow || 0;
  const prompts = splitTranslationPrompt(
    payload.user,
    contextWindow,
    maxTokens,
  );
  const reasoning =
    cfg.aiReasoningEffort && cfg.aiReasoningEffort !== "default"
      ? { reasoning_effort: cfg.aiReasoningEffort }
      : {};

  const results = new Map<number, string>();
  const emitted = new Set<number>();

  for (const prompt of prompts) {
    const upstream = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.aiApiKey}`,
        Accept: "text/event-stream",
      },
      signal: AbortSignal.timeout(30 * 60_000),
      body: JSON.stringify({
        model: cfg.aiModelId,
        messages: [
          { role: "system", content: payload.system },
          { role: "user", content: prompt },
        ],
        max_tokens: maxTokens,
        temperature: cfg.aiTemperature,
        stream: true,
        ...reasoning,
      }),
    });

    if (!upstream.ok || !upstream.body) {
      const text = await upstream.text().catch(() => "");
      throw new Error(
        `AI 调用失败 HTTP ${upstream.status}：${text.slice(0, 300)}`,
      );
    }

    let full = "";
    const emitCompleted = () => {
      for (const block of parseCompletedBlocks(full)) {
        if (emitted.has(block.id)) continue;
        emitted.add(block.id);
        results.set(block.id, block.content);
        onProgress(emitted.size, payload.totalBlocks);
      }
    };

    if (upstream.headers.get("content-type")?.includes("application/json")) {
      const json: any = await upstream.json();
      full = messageText(json?.choices?.[0]?.message?.content);
      emitCompleted();
      continue;
    }

    const decoder = new TextDecoder();
    let buffer = "";
    const consumeLine = (raw: string) => {
      const line = raw.trim();
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") return;
      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        return;
      }
      const delta = json.choices?.[0]?.delta?.content;
      if (!delta) return;
      full += delta;
      emitCompleted();
    };

    for await (const chunk of upstream.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) consumeLine(line);
    }
    buffer += decoder.decode();
    if (buffer) consumeLine(buffer);
    emitCompleted();
  }

  const missing = payload.blocks.filter(
    (block) => !block.skipTranslation && !(results.get(block.id) || "").trim(),
  );
  if (missing.length)
    throw new Error(
      `翻译不完整：还有 ${missing.length} 个块没有译文（可能达到 max_tokens 上限，可在设置里调大后重试）`,
    );

  const blocks: TranslatedBlockRecord[] = payload.blocks.map((block) => {
    const text = block.skipTranslation
      ? ""
      : (results.get(block.id) || "").trim();
    return {
      blockId: block.id,
      originalId: block.originalId,
      type: block.type,
      paperType: block.paperType,
      translatedText: text,
      skipTranslation: !!block.skipTranslation,
      hasTranslation: !!block.skipTranslation || !!text,
    };
  });

  return {
    ...payload.cache,
    timestamp: Date.now(),
    blocks,
  };
}
