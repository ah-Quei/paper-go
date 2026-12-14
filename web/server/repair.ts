/**
 * Automatic OCR repair with a vision-capable OpenAI-compatible model.
 *
 * Only flagged blocks are sent: the client crops the original PDF region and
 * includes the current MinerU text. The model repairs text/LaTeX without
 * translating it. Results are validated and cached next to the paper.
 */

import { getConfig } from "./config";

export type RepairKind = "text" | "equation";

export interface RepairRequest {
  blockId: number;
  kind: RepairKind;
  original: string;
  image: string;
}

export interface RepairRecord {
  blockId: number;
  kind: RepairKind;
  content: string;
  originalHash: string;
  modelId: string;
  timestamp: number;
}

export function hashRepairOriginal(original: string): string {
  // Small deterministic hash (FNV-1a) so the browser can validate cached
  // repairs without depending on Web Crypto being available on plain HTTP LAN.
  let hash = 2166136261;
  const text = String(original || "");
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part: any) =>
        typeof part === "string"
          ? part
          : typeof part?.text === "string"
            ? part.text
            : "",
      )
      .join("\n")
      .trim();
  }
  return "";
}

function parseRepairContent(raw: string): string {
  let text = raw.trim();
  text = text
    .replace(/^```(?:json|latex|text)?\s*/i, "")
    .replace(/\s*```$/g, "");
  // Some vision models return a JSON string that itself contains JSON. Unwrap
  // that extra layer before reading the content field.
  for (let i = 0; i < 2; i++) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.content === "string") return parsed.content.trim();
      if (typeof parsed?.text === "string") return parsed.text.trim();
      if (typeof parsed?.latex === "string") return parsed.latex.trim();
      if (typeof parsed === "string") {
        text = parsed.trim();
        continue;
      }
    } catch {
      /* model returned plain text/LaTeX */
    }
    break;
  }
  return text;
}

export async function runVisionRepair(
  payload: RepairRequest,
): Promise<RepairRecord> {
  const cfg = getConfig();
  if (!cfg.aiApiKey) throw new Error("尚未配置 AI API Key，无法进行 AI 校对");
  if (!payload.image?.startsWith("data:image/"))
    throw new Error("缺少有效的 PDF 截图");
  if (!Number.isFinite(payload.blockId)) throw new Error("无效的内容块");

  const kindInstruction =
    payload.kind === "equation"
      ? "Return valid LaTeX for the formula. Do not wrap it in Markdown fences."
      : "Return the corrected plain text. Preserve paragraph meaning and inline LaTeX exactly.";
  const system =
    "You repair OCR output from academic PDFs. You will receive a cropped image of the original PDF and the current extracted text. " +
    "Use the image as the source of truth. Fix replacement characters, broken symbols, malformed formulas and obvious OCR errors. " +
    'Do not translate. Do not explain. Return only JSON: {"content":"..."}. ' +
    kindInstruction;
  const userText = `Current extracted ${payload.kind}:\n${payload.original.slice(0, 12000)}`;

  const upstream = await fetch(
    `${String(cfg.aiBaseUrl || "").replace(/\/$/, "")}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.aiApiKey}`,
      },
      signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({
        model: cfg.aiModelId,
        messages: [
          { role: "system", content: system },
          {
            role: "user",
            content: [
              { type: "text", text: userText },
              {
                type: "image_url",
                image_url: { url: payload.image },
              },
            ],
          },
        ],
        max_tokens: Math.max(
          8192,
          Math.min(Number(cfg.aiMaxTokens) || 8192, 16384),
        ),
        temperature: 0,
        ...(cfg.aiReasoningEffort && cfg.aiReasoningEffort !== "default"
          ? { reasoning_effort: cfg.aiReasoningEffort }
          : {}),
      }),
    },
  );

  if (!upstream.ok) {
    const text = await upstream.text().catch(() => "");
    throw new Error(
      `视觉模型调用失败 HTTP ${upstream.status}：${text.slice(0, 240)}`,
    );
  }
  const result: any = await upstream.json();
  const content = parseRepairContent(
    messageText(result?.choices?.[0]?.message?.content),
  );
  if (!content) throw new Error("视觉模型没有返回修复内容");
  if (content.includes("\uFFFD")) throw new Error("视觉模型返回内容仍包含乱码");

  return {
    blockId: payload.blockId,
    kind: payload.kind,
    content,
    originalHash: hashRepairOriginal(payload.original),
    modelId: cfg.aiModelId,
    timestamp: Date.now(),
  };
}
