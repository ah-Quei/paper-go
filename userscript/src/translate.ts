/**
 * AI translation for the userscript build — protocol half.
 *
 * The block protocol here is intentionally identical to the plugin's:
 * `panel/translate.js` packs blocks as <block id="N" type="..."> and sends the
 * same system rules + user-prompt frame from ai-prompts.ts, so translations are
 * interchangeable between Zotero and the browser.
 *
 * The HTTP transport is NOT here: `translateStreaming` (GM_xmlhttpRequest)
 * lives in translate-gm.ts, and the web service has its own fetch/SSE
 * transport (web/src/translate.ts). Both feed createBlockAccumulator below,
 * which is the single source of the streaming protocol.
 */

import {
  BUILTIN_SYSTEM_RULES,
  DEFAULT_TRANSLATION_PROMPT,
  TRANSLATION_USER_PROMPT_FRAME,
} from "../../src/modules/ai-prompts";
import type { PaperBlock, PaperData } from "./paper-data";

export interface TranslatableBlock {
  id: number;
  originalId: number;
  type: "text" | "caption" | "image" | "skip";
  paperType: string;
  content: string;
  context?: string;
  skipTranslation?: boolean;
}

export interface TranslatedBlock {
  blockId: number;
  originalId: number;
  type: string;
  paperType: string;
  translatedText: string;
  skipTranslation: boolean;
  hasTranslation: boolean;
}

function textOf(html: string): string {
  const div = document.createElement("div");
  div.innerHTML = html;
  return (div.textContent || "").trim();
}

function captionOf(html: string): string {
  const div = document.createElement("div");
  div.innerHTML = html;
  return (div.querySelector("figcaption")?.textContent || "").trim();
}

/**
 * Same block taxonomy as panel/translate.js. Media bodies (table HTML, code) are
 * never sent as text — only their captions are, with a META hint for the model.
 */
export function extractTranslatableBlocks(
  blocks: PaperBlock[],
): TranslatableBlock[] {
  const out: TranslatableBlock[] = [];
  for (const b of blocks) {
    const html = b.html || "";
    if (!html.trim()) continue;
    const push = (
      partial: Omit<TranslatableBlock, "id" | "originalId" | "paperType">,
    ) =>
      out.push({
        id: out.length,
        originalId: Number(b.id),
        paperType: b.type,
        ...partial,
      });

    switch (b.type) {
      case "text":
      case "title": {
        const text = textOf(html);
        if (text)
          push({
            type: "text",
            content: text,
            context: b.type === "title" ? "这是标题" : undefined,
          });
        break;
      }
      // Page chrome never reaches the model (same as panel/translate.js).
      case "header":
      case "footer":
      case "page_header":
      case "page_footer":
      case "page_number":
      case "page_footnote":
      case "aside_text":
        break;
      case "ref_text": {
        const text = textOf(html);
        if (text) {
          push({
            type: "text",
            content: text,
            context:
              "这是参考文献。请将论文/报告标题译成中文（标题常无引号，夹在作者与 In/Journal/年份之间）；" +
              "作者名、会议/期刊、页码、URL、DOI 保持原样；禁止只给英文标题加引号而不译中文。",
          });
        }
        break;
      }
      case "image":
      case "chart": {
        const cap = captionOf(html);
        if (cap)
          push({
            type: "caption",
            content: cap,
            context: `这是${b.type === "image" ? "图片" : "图表"}的标题`,
          });
        else push({ type: "image", content: "[图片]", skipTranslation: true });
        break;
      }
      case "table": {
        const cap = captionOf(html);
        if (cap)
          push({ type: "caption", content: cap, context: "这是表格的标题" });
        else push({ type: "skip", content: "[表格]", skipTranslation: true });
        break;
      }
      case "code": {
        const cap = captionOf(html);
        if (cap)
          push({ type: "caption", content: cap, context: "这是代码块的标题" });
        else push({ type: "skip", content: "[代码]", skipTranslation: true });
        break;
      }
      // Standalone equations are already structured LaTeX. Sending them
      // through a text translator corrupts braces/delimiters and destroys the
      // KaTeX render, so keep the original formula HTML untouched.
      case "equation":
      case "interline_equation":
      case "inline_equation":
        break;
      default: {
        const text = textOf(html);
        if (text) push({ type: "text", content: text });
      }
    }
  }
  return out;
}

export function filterEmptyBlocks(
  blocks: TranslatableBlock[],
): TranslatableBlock[] {
  return blocks.filter(
    (b) => b.skipTranslation || (b.content || "").trim() !== "",
  );
}

export function contentHashOf(blocks: TranslatableBlock[]): string {
  return blocks.map((b) => b.content).join("");
}

function formatBlocksForAI(blocks: TranslatableBlock[]): string {
  return blocks
    .map((b) => {
      if (b.skipTranslation) {
        return `<block id="${b.id}" type="${b.type}" skip="true">\n${b.content}\n</block>`;
      }
      const meta = b.context
        ? `\n<!-- META: ${b.context}。仅供模型理解本块角色，禁止写入译文 -->`
        : "";
      return `<block id="${b.id}" type="${b.type}">${meta}\n${b.content}\n</block>`;
    })
    .join("\n\n");
}

/**
 * Only the prompt matters here — the structural type keeps this module usable
 * outside the userscript (the web service passes its own settings object).
 */
export function buildPrompts(
  blocks: TranslatableBlock[],
  paper: PaperData,
  settings: { aiTranslationPrompt: string },
): { system: string; user: string } {
  const style = (
    settings.aiTranslationPrompt || DEFAULT_TRANSLATION_PROMPT
  ).trim();
  const system = `${BUILTIN_SYSTEM_RULES}\n\n${style}`;
  const user = TRANSLATION_USER_PROMPT_FRAME.replace(
    /\{\{TITLE\}\}/g,
    paper.title || "未知",
  )
    .replace(/\{\{COUNT\}\}/g, String(blocks.length))
    .replace(/\{\{BLOCKS\}\}/g, formatBlocksForAI(blocks));
  return { system, user };
}

export function hashString(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

/**
 * Every *closed* <block id="N">…</block> pair from `from` onwards.
 *
 * Closed-only on purpose: while the model is still writing a block, its
 * opening tag arrives long before the text. Committing that snapshot as the
 * final translation froze most blocks at their first token — or at nothing —
 * which surfaced as a half-Chinese, half-English reader view.
 */
function scanClosedBlocks(
  text: string,
  from: number,
): { blocks: { id: number; content: string }[]; next: number } {
  const found: { id: number; content: string }[] = [];
  const re = /<block\s+id="(\d+)"[^>]*>([\s\S]*?)<\/block>/g;
  re.lastIndex = from;
  let next = from;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    found.push({ id: parseInt(m[1], 10), content: m[2].trim() });
    next = re.lastIndex;
  }
  return { blocks: found, next };
}

/* ---------------- SSE text → blocks (transport-agnostic) ---------------- */

export interface BlockAccumulatorOptions {
  totalBlocks: number;
  onBlock?: (id: number, text: string, pct: number) => void;
}

export interface BlockAccumulator {
  /** Feed raw SSE text (any chunking); call once more with final=true. */
  consume(chunk: string, final?: boolean): void;
  readonly results: Map<number, string>;
}

/**
 * Accumulates an OpenAI-style SSE stream into per-block translations.
 *
 * Transport-free on purpose: the userscript feeds it GM_xmlhttpRequest
 * progress events (translate-gm.ts), the web service feeds it a fetch
 * ReadableStream (web/src/translate.ts).
 *
 * A block is committed only after its closing tag has arrived, so a streaming
 * snapshot can never become the final translation; the cursor moves past each
 * committed block, so later chunks re-read only the block still being written.
 */
export function createBlockAccumulator(
  opts: BlockAccumulatorOptions,
): BlockAccumulator {
  const results = new Map<number, string>();
  const applied = new Set<number>();
  let buffer = ""; // unfinished SSE line
  let full = ""; // accumulated assistant text
  let scanned = 0; // everything before this offset is already committed

  const commit = (blocks: { id: number; content: string }[]) => {
    for (const b of blocks) {
      if (applied.has(b.id)) continue;
      applied.add(b.id);
      results.set(b.id, b.content);
      opts.onBlock?.(
        b.id,
        b.content,
        (applied.size / Math.max(1, opts.totalBlocks)) * 100,
      );
    }
  };

  const consume = (chunk: string, final = false) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = final ? "" : lines.pop() || "";
    for (const raw of lines) {
      const line = raw.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let json: any;
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }
      const delta = json.choices?.[0]?.delta?.content;
      if (!delta) continue;
      full += delta;
    }
    const scan = scanClosedBlocks(full, scanned);
    scanned = scan.next;
    commit(scan.blocks);
  };

  return {
    consume,
    get results() {
      return results;
    },
  };
}

/* ---------------- translation → HTML ---------------- */

/**
 * Mirrors panel/render.js#applyTranslationToHtml: media blocks keep <img>/<table>
 * and only accept a caption swap; text keeps its wrapper tag.
 */
export function mergeTranslation(
  originalHtml: string,
  block: Pick<TranslatableBlock, "type" | "paperType">,
  rawText: string,
): string {
  const text = normalizeTranslatedText(rawText);
  if (!text) return originalHtml;
  const doc = new DOMParser().parseFromString(originalHtml || "", "text/html");
  const rootEl = doc.body.firstElementChild as HTMLElement | null;
  if (!rootEl) return originalHtml;

  const isMedia =
    ["image", "chart", "table", "code"].includes(block.paperType) ||
    block.type === "caption" ||
    rootEl.tagName === "FIGURE";

  if (isMedia) {
    const cap = rootEl.querySelector("figcaption");
    if (cap) cap.textContent = text;
    return rootEl.outerHTML;
  }
  if (rootEl.tagName === "UL" || rootEl.tagName === "OL") {
    const li = rootEl.querySelector("li") || rootEl;
    li.textContent = text
      .replace(/^[-*•–—－]\s+/, "")
      .replace(/^\d{1,3}[.)]\s+/, "")
      .trim();
    return rootEl.outerHTML;
  }
  rootEl.textContent = text;
  return rootEl.outerHTML;
}

export function normalizeTranslatedText(text: string): string {
  let t = String(text ?? "").trim();
  t = t.replace(/^```(?:\w+)?\s*/g, "").replace(/\s*```$/g, "");
  t = t.replace(/<!--[\s\S]*?-->/g, "");
  if (/<[a-zA-Z][^>]*>/.test(t)) {
    const doc = new DOMParser().parseFromString(t, "text/html");
    t = (doc.body.textContent || "").trim();
  }
  return t
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .trim();
}
