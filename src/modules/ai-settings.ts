/**
 * AI Translation Settings Module
 * Manages configuration for AI-powered translation
 */

import { getPref, setPref } from "../utils/prefs";

export interface AITranslationConfig {
  // API Configuration
  baseUrl: string;
  apiKey: string;
  modelId: string;
  maxTokens: number;
  contextTokens: number;

  // Translation Prompt (user configurable)
  translationPrompt: string;

  // Advanced Configuration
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

- LaTeX公式保持原样，不翻译
- 行内公式：$...$
- 块级公式：$$...$$
- 数学符号保持原样：∑、∏、∫、∈、∀、∃等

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

- 参考文献需要翻译，但只翻译论文标题部分
- 作者姓名、期刊名、会议名、出版商、页码、URL、DOI等保持原样
- 只翻译能体现论文主题的标题文字
- 示例：[2] X. Wang and L. Zhao, "APICAD: augmenting API misuse detection through specifications from code and documents," in ICSE 2023...
  译文：[2] X. Wang and L. Zhao, "APICAD：通过代码和文档的规范增强API误用检测," in ICSE 2023...
- 如果标题是纯缩写或专有名词（如"Bugram"），可以保持原样或加简短中文注释`;

// 内置的块结构保持规则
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

### 块内 HTML 注释（极重要）
输入中可能出现 <!-- META: ... --> 注释（例如「这是标题」）。
这些是**只给你看的内部提示**，说明该块角色。
- 必须阅读并遵守提示含义
- **绝对禁止**把注释本身或提示文字写进译文
- 返回的 <block> 内不要包含任何 <!-- --> 注释

### 不完整句子处理

当遇到不完整的句子时（如被图片分割的段落）：

1. **识别特征**：
   - 以小写字母开头
   - 以介词、连词开头
   - 句子结构不完整

2. **处理策略**：
   - 将完整句子放在上一个块，当前块放补全后的翻译
   - 或当前块放不完整翻译，末尾加"..."
   - 绝对不能返回空内容！

### 返回格式
必须严格按照以下格式返回，每个块都要有：

<block id="0">
翻译内容...
</block>

<block id="1" skip="true">
[图片: xxx.png]
</block>

<block id="2">
翻译内容...
</block>

### 绝对禁止
- 返回空内容！
- 跳过某个块！
- 合并多个块！
- 改变块的顺序！
- 对skip="true"的块进行翻译！
- 把 <!-- ... --> 提示符号或提示文案复制进译文！
`;

export function getAIConfig(): AITranslationConfig {
  return {
    baseUrl: getPref("aiBaseUrl") || "https://api.openai.com/v1",
    apiKey: getPref("aiApiKey") || "",
    modelId: getPref("aiModelId") || "gpt-4o",
    maxTokens: getPref("aiMaxTokens") || 16384,
    contextTokens: getPref("aiContextTokens") || 128000,
    translationPrompt:
      getPref("aiTranslationPrompt") || DEFAULT_TRANSLATION_PROMPT,
    retryCount: getPref("aiRetryCount") || 3,
    temperature: getPref("aiTemperature") || 0.3,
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

export function getDefaultTranslationPrompt(): string {
  return DEFAULT_TRANSLATION_PROMPT;
}
