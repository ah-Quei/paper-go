/**
 * AI Translation Core Module
 * Handles the actual translation logic with block preservation
 */

import {
  getAIConfig,
  AITranslationConfig,
  BUILTIN_SYSTEM_RULES,
} from "./ai-settings";

// ---------- Types ----------

export interface TranslationBlock {
  id: number;
  originalId: number;
  type: "text" | "caption" | "image" | "skip";
  content: string;
  context?: string;
  imgPath?: string;
  skipTranslation?: boolean;
}

export interface TranslationResult {
  success: boolean;
  translatedBlocks: Map<number, string>;
  error?: string;
  retryCount: number;
}

export interface PaperInfo {
  title: string;
  abstract: string;
  terminology: Map<string, string>;
}

// ---------- Block Extraction ----------

/**
 * Extract translatable blocks from MinerU content blocks
 * Filters out: headers, footnotes, ref_text (as per user requirement)
 */
export function extractTranslatableBlocks(contentList: any[]): TranslationBlock[] {
  const result: TranslationBlock[] = [];

  for (let i = 0; i < contentList.length; i++) {
    const b = contentList[i];
    const blockType = b.type || "text";

    switch (blockType) {
      case "text": {
        const text = b.text || "";
        if (text.trim()) {
          const level = parseInt(b.text_level) || 0;
          result.push({
            id: result.length,
            originalId: i,
            type: "text",
            content: text.trim(),
            context: level > 0 ? `这是标题（级别${level}）` : undefined,
          });
        }
        break;
      }

      case "header":
      case "page_footnote":
      case "ref_text":
        // 跳过页眉、脚注、参考文献（用户要求不翻译）
        break;

      case "image":
      case "chart": {
        // 图片标题
        const captions = b.image_caption || b.chart_caption || [];
        for (const cap of captions) {
          if (cap && cap.trim()) {
            result.push({
              id: result.length,
              originalId: i,
              type: "caption",
              content: cap.trim(),
              context: `这是${blockType === "image" ? "图片" : "图表"}的标题`,
            });
          }
        }

        // 图片脚注（不翻译，用户要求）
        // const footnotes = b.image_footnote || b.chart_footnote || [];

        // 图片块本身
        const imgPath = b.img_path || "";
        if (imgPath) {
          result.push({
            id: result.length,
            originalId: i,
            type: "image",
            content: `[图片: ${imgPath}]`,
            imgPath: imgPath,
            skipTranslation: true,
          });
        }
        break;
      }

      case "table": {
        // 表格标题
        const tableCaptions = b.table_caption || [];
        for (const cap of tableCaptions) {
          if (cap && cap.trim()) {
            result.push({
              id: result.length,
              originalId: i,
              type: "caption",
              content: cap.trim(),
              context: "这是表格的标题",
            });
          }
        }

        // 表格体（不翻译）
        const tableBody = b.table_body || "";
        if (tableBody.trim()) {
          result.push({
            id: result.length,
            originalId: i,
            type: "skip",
            content: tableBody,
            skipTranslation: true,
          });
        }
        break;
      }

      case "code": {
        // 代码标题
        const codeCaptions = b.code_caption || [];
        for (const cap of codeCaptions) {
          if (cap && cap.trim()) {
            result.push({
              id: result.length,
              originalId: i,
              type: "caption",
              content: cap.trim(),
              context: "这是代码块的标题",
            });
          }
        }

        // 代码体（不翻译）
        const codeBody = b.code_body || "";
        if (codeBody.trim()) {
          result.push({
            id: result.length,
            originalId: i,
            type: "skip",
            content: codeBody,
            skipTranslation: true,
          });
        }
        break;
      }
    }
  }

  return result;
}

/**
 * Filter out empty blocks
 */
export function filterEmptyBlocks(blocks: TranslationBlock[]): TranslationBlock[] {
  return blocks.filter((block) => {
    // Skip blocks don't need content check
    if (block.skipTranslation) return true;

    // Check if content is empty
    if (!block.content || block.content.trim() === "") {
      return false;
    }

    // Check if only whitespace
    if (/^\s*$/.test(block.content)) {
      return false;
    }

    return true;
  });
}

// ---------- AI Communication ----------

/**
 * Format blocks for AI input
 */
function formatBlocksForAI(blocks: TranslationBlock[]): string {
  return blocks
    .map((block) => {
      if (block.skipTranslation) {
        return `<block id="${block.id}" type="${block.type}" skip="true">\n${block.content}\n</block>`;
      }

      const contextStr = block.context
        ? `\n<!-- META: ${block.context}。仅供模型理解本块角色，禁止写入译文 -->`
        : "";
      return `<block id="${block.id}" type="${block.type}">${contextStr}\n${block.content}\n</block>`;
    })
    .join("\n\n");
}

/**
 * Parse translated blocks from AI response
 */
function parseTranslatedBlocks(
  response: string,
  expectedCount: number
): Map<number, string> {
  const result = new Map<number, string>();
  const regex = /<block id="(\d+)"[^>]*>([\s\S]*?)<\/block>/g;
  let match;

  while ((match = regex.exec(response)) !== null) {
    const id = parseInt(match[1]);
    // Drop model-facing <!-- META: ... --> if the model echoes them.
    const content = match[2].replace(/<!--[\s\S]*?-->/g, "").trim();
    result.set(id, content);
  }

  return result;
}

/**
 * Validate translation result
 */
function validateTranslation(
  original: TranslationBlock[],
  translated: Map<number, string>
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  // Check block count
  if (translated.size !== original.length) {
    errors.push(
      `块数量不匹配: 期望 ${original.length}, 实际 ${translated.size}`
    );
  }

  // Check each block
  for (let i = 0; i < original.length; i++) {
    const block = original[i];
    const translation = translated.get(i);

    // Skip blocks should have content (original)
    if (block.skipTranslation) {
      if (!translation || translation.trim() === "") {
        errors.push(`跳过翻译的块 ${i} 内容丢失`);
      }
      continue;
    }

    // Translatable blocks should have translation
    if (!translation || translation.trim() === "") {
      errors.push(`块 ${i} 翻译为空`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Call AI API
 */
async function callAIAPI(
  systemPrompt: string,
  userPrompt: string,
  config: AITranslationConfig
): Promise<string> {
  const url = `${config.baseUrl}/chat/completions`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.modelId,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      max_tokens: config.maxTokens,
      temperature: config.temperature,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`API调用失败: ${response.status} ${response.statusText}\n${errorText}`);
  }

  const data = await response.json() as any;

  if (!data.choices || !data.choices[0] || !data.choices[0].message) {
    throw new Error("API返回格式错误");
  }

  return data.choices[0].message.content;
}

// ---------- Main Translation Function ----------

/**
 * Translate content with block preservation
 */
export async function translateWithBlockPreservation(
  blocks: TranslationBlock[],
  paperInfo: PaperInfo,
  userRequirements?: string,
  onProgress?: (step: string, current: number, total: number) => void
): Promise<TranslationResult> {
  const config = getAIConfig();

  // Build system prompt
  const systemPrompt = `${BUILTIN_SYSTEM_RULES}

${config.translationPrompt}

${userRequirements ? `\n## 用户额外要求\n${userRequirements}` : ""}
`;

  // Build terminology string
  let terminologyStr = "";
  if (paperInfo.terminology && paperInfo.terminology.size > 0) {
    terminologyStr = "\n## 术语表\n";
    for (const [en, zh] of paperInfo.terminology) {
      terminologyStr += `- ${en}: ${zh}\n`;
    }
  }

  // Format blocks
  const formattedBlocks = formatBlocksForAI(blocks);

  // Build user prompt
  const userPrompt = `请翻译以下学术论文内容。

## 论文信息
标题：${paperInfo.title || "未知"}
摘要：${paperInfo.abstract || "未知"}
${terminologyStr}

## 待翻译内容（共 ${blocks.length} 个块）
${formattedBlocks}

请严格按照 <block id="N">...</block> 格式返回，必须包含全部 ${blocks.length} 个块。
跳过翻译的块（skip="true"）保持原样返回。
`;

  // Retry mechanism
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= config.retryCount; attempt++) {
    try {
      onProgress?.("翻译中", attempt, config.retryCount);

      const response = await callAIAPI(systemPrompt, userPrompt, config);
      const translated = parseTranslatedBlocks(response, blocks.length);
      const validation = validateTranslation(blocks, translated);

      if (validation.valid) {
        return {
          success: true,
          translatedBlocks: translated,
          retryCount: attempt,
        };
      } else {
        console.warn(`翻译验证失败 (尝试 ${attempt}):`, validation.errors);
        lastError = new Error(`翻译验证失败: ${validation.errors.join(", ")}`);
      }
    } catch (error) {
      console.error(`翻译失败 (尝试 ${attempt}):`, error);
      lastError = error as Error;
    }
  }

  return {
    success: false,
    translatedBlocks: new Map(),
    error: `翻译失败，已重试 ${config.retryCount} 次: ${lastError?.message}`,
    retryCount: config.retryCount,
  };
}

/**
 * Reconstruct full content from translated blocks
 */
export function reconstructContent(
  originalBlocks: TranslationBlock[],
  translatedBlocks: Map<number, string>
): string {
  const parts: string[] = [];

  for (const block of originalBlocks) {
    const translation = translatedBlocks.get(block.id);
    if (translation) {
      parts.push(translation);
    } else {
      // Fallback to original content
      parts.push(block.content);
    }
  }

  return parts.join("\n\n");
}
