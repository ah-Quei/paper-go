/**
 * AI settings: prefs-backed config for translation (panel) and code refine.
 *
 * Single source of truth for:
 *  - API / model prefs
 *  - user translation prompt default
 *  - built-in block-structure system rules (META comments, skip, etc.)
 *
 * The sidenav panel receives this object via PAPER_DATA.aiConfig — do not
 * duplicate long prompts inside panel/*.js.
 */

import { getPref, setPref } from "../utils/prefs";

export interface AITranslationConfig {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  maxTokens: number;
  contextTokens: number;
  /** User-editable translation style prompt. */
  translationPrompt: string;
  /**
   * Built-in block protocol (not stored in prefs). Always injected so the
   * panel cannot drift from chrome.
   */
  builtinSystemRules: string;
  retryCount: number;
  temperature: number;
}

const DEFAULT_TRANSLATION_PROMPT = `你是一位资深的学术论文翻译专家，精通中英文学术翻译，尤其擅长计算机科学、人工智能、软件工程等领域的论文翻译。

## 翻译要求

1. **准确性**：忠实于原文含义，不遗漏、不添加
2. **学术性**：使用标准的中文学术表达，避免口语化
3. **专业性**：专业术语首次出现时加英文注释，如：MBG（修改行为图）
4. **流畅性**：翻译后语句通顺，符合中文表达习惯
5. **一致性**：全文术语翻译保持一致

## 术语处理

- 首次出现的专业术语：中文（English）
- 后续出现：直接使用中文
- 常见缩写保持原文：API、CPU、GPU、LLM、NLP、ML等
- 模型/算法名称保持原文：BERT、GPT、Transformer、ResNet等
- 数据集名称保持原文：ImageNet、COCO、MNIST等
- 框架/工具名称保持原文：PyTorch、TensorFlow、Docker等

## 数学公式

- LaTeX公式保持原样，绝对不修改任何公式内容
- 行内公式：$...$，块级公式：$$...$$
- 数学符号保持原样，下标必须保留花括号：$q_{0}$，上标：$x^{2}$

## 代码

- 代码块保持原样，不翻译
- 代码注释可以翻译
- 变量名、函数名、类名保持原样

## 句式规范

- 被动语态可转换为主动语态，使表达更自然
- 长句可适当拆分，提高可读性
- 保持学术严谨性，避免过度意译
- 图表引用保持原格式：如"Figure 1"译为"图1"，"Table 2"译为"表2"

## 特殊处理

- 论文标题：翻译并保留原标题
- 作者姓名：保持原样
- 脚注：保持原样，不翻译

## 参考文献

- 凡 META 标明为参考文献的块，**必须处理**，不能整段英文原样敷衍
- **只翻译「论文/报告/文章的标题」**；作者姓名、会议/期刊名、年份、卷期页码、URL、DOI、出版社保持英文原样
- 标题**不一定有引号**。常见无引号形态：
  作者. 标题句子. In Proceedings...  或  作者. 标题句子. Journal Name, 2023.
  → 仍须找出标题句并译成中文（可用中文引号「」或保留 "译后标题"）
- **禁止**只给英文标题加引号、不译成中文（这不算完成翻译）
- 仅当整条是工具名+URL、无论文标题时（如 [1] Codeql. https://...）才可整段保持原样
- 标题为纯产品名/缩写且无说明性短语时，可保持原样或加简短中文注释
- 示例（有引号）：
  原文：[2] X. Wang and L. Zhao, "APICAD: augmenting API misuse detection through specifications from code and documents," in ICSE 2023...
  译文：[2] X. Wang and L. Zhao, "APICAD：通过代码和文档的规范增强API误用检测," in ICSE 2023...
- 示例（无引号）：
  原文：[12] Mansour Ahmadi et al. Finding Bugs Using Your Own Code: Detecting Functionally-similar yet Inconsistent Code. In ...
  译文：[12] Mansour Ahmadi et al. 「利用你自己的代码找缺陷：检测功能相似却不一致的代码」。In ...
`;

/**
 * Block-structure protocol for the translation model.
 * Single source — injected into the panel as aiConfig.builtinSystemRules.
 */
export const BUILTIN_SYSTEM_RULES = `
## 块结构保持规则（核心要求）

### 核心原则
输入由多个 <block id="N"> 标签组成，你必须为每个块返回翻译，
保持相同的 <block> 结构。块的数量和顺序必须完全一致！

### 块类型说明
- type="text": 文本内容，需要翻译
- type="caption": 图片/表格/代码的标题，需要翻译
- type="image": 图片块，保持原样，不翻译
- type="skip": 跳过翻译的块（如表格体、代码体），保持原样返回

### 参考文献块（META 含「参考文献」时）
- 必须翻译论文标题为中文；作者/venue/URL 等保持原样
- 标题无英文引号时同样要译，禁止仅加引号不译中文
- 纯工具名+链接、无标题句时可整段保持英文

### 块内 HTML 注释（极重要）
输入中可能出现如下注释，例如：
  <!-- META: 这是标题。仅供模型理解，禁止写入译文 -->
这些 <!-- ... --> 是**只给你看的内部提示**，用来说明该块角色（标题/参考文献/图注等）。
- 必须阅读并遵守提示含义
- **绝对禁止**把注释本身、META、或「这是标题」等提示文字写进译文
- 译文里只保留对正文/标题/caption 的翻译结果

### 不完整句子处理
当遇到被图片分割的不完整句子时：
1. 识别：小写开头、介词/连词开头、句子不完整
2. 将完整句子放在上一个块，当前块放补全后的翻译；或当前块不完整译文末尾加"..."
3. 绝对不能返回空内容！

### 返回格式
必须严格按照以下格式返回，每个块都要有：

<block id="0">
翻译内容...
</block>

<block id="1" skip="true">
[图片: xxx.png]
</block>

返回的 <block> 内**不要**包含任何 <!-- --> 注释。

### 绝对禁止
- 返回空内容！跳过某个块！合并多个块！改变块的顺序！对 skip="true" 的块进行翻译！
- 把 <!-- ... --> 提示符号或提示文案复制进译文！
`.trim();

/** Fixed user-prompt framing (META reminder). Block payload is filled by the panel. */
export const TRANSLATION_USER_PROMPT_FRAME = `请翻译以下学术论文内容。

## 论文信息
标题：{{TITLE}}

## 关于块内注释
若块中出现 <!-- META: ... -->，那是给你的角色提示（如「这是标题」「这是参考文献」），不是正文。
翻译时忽略注释文字本身，且输出中不得出现 <!-- --> 或 META 提示内容。

## 参考文献提醒
对 META 标明参考文献的块：翻译论文标题为中文；无引号的标题也要译；不要只加英文引号敷衍。

## 待翻译内容（共 {{COUNT}} 个块）
{{BLOCKS}}

请严格按照 <block id="N">...</block> 格式返回，必须包含全部 {{COUNT}} 个块。
跳过翻译的块（skip="true"）保持原样返回。
每个 <block> 内只写译文正文，不要写任何 HTML 注释。
`;

export function getDefaultTranslationPrompt(): string {
  return DEFAULT_TRANSLATION_PROMPT;
}

export function getBuiltinSystemRules(): string {
  return BUILTIN_SYSTEM_RULES;
}

/** System message = builtin block rules + user style prompt. */
export function buildTranslationSystemPrompt(
  translationPrompt?: string,
): string {
  const userPart = (translationPrompt || DEFAULT_TRANSLATION_PROMPT).trim();
  return `${BUILTIN_SYSTEM_RULES}\n\n${userPart}`;
}

/** Fill the shared user-prompt frame (title + formatted blocks from the panel). */
export function buildTranslationUserPrompt(opts: {
  title: string;
  blockCount: number;
  formattedBlocks: string;
}): string {
  return TRANSLATION_USER_PROMPT_FRAME.replace(
    /\{\{TITLE\}\}/g,
    opts.title || "未知",
  )
    .replace(/\{\{COUNT\}\}/g, String(opts.blockCount))
    .replace(/\{\{BLOCKS\}\}/g, opts.formattedBlocks);
}

export function getAIConfig(): AITranslationConfig {
  const rawPrompt = getPref("aiTranslationPrompt");
  return {
    baseUrl: String(getPref("aiBaseUrl") || "https://api.openai.com/v1"),
    apiKey: String(getPref("aiApiKey") || ""),
    modelId: String(getPref("aiModelId") || "gpt-4o"),
    maxTokens: Number(getPref("aiMaxTokens") || 16384) || 16384,
    contextTokens: Number(getPref("aiContextTokens") || 128000) || 128000,
    translationPrompt: String(rawPrompt || DEFAULT_TRANSLATION_PROMPT),
    builtinSystemRules: BUILTIN_SYSTEM_RULES,
    retryCount: Number(getPref("aiRetryCount") || 3) || 3,
    temperature: Number(getPref("aiTemperature") || 0.3) || 0.3,
  };
}

/** Snapshot for the panel iframe (includes rules + user-prompt frame). */
export function getPanelAIConfig(): AITranslationConfig & {
  userPromptFrame: string;
} {
  return {
    ...getAIConfig(),
    userPromptFrame: TRANSLATION_USER_PROMPT_FRAME,
  };
}

export function saveAIConfig(config: Partial<AITranslationConfig>): void {
  if (config.baseUrl !== undefined) setPref("aiBaseUrl", config.baseUrl);
  if (config.apiKey !== undefined) setPref("aiApiKey", config.apiKey);
  if (config.modelId !== undefined) setPref("aiModelId", config.modelId);
  if (config.maxTokens !== undefined) setPref("aiMaxTokens", config.maxTokens);
  if (config.contextTokens !== undefined)
    setPref("aiContextTokens", config.contextTokens);
  if (config.translationPrompt !== undefined)
    setPref("aiTranslationPrompt", config.translationPrompt);
  if (config.retryCount !== undefined)
    setPref("aiRetryCount", config.retryCount);
  if (config.temperature !== undefined)
    setPref("aiTemperature", config.temperature);
}
