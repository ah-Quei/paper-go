pref("apiKey", "");
pref("modelVersion", "vlm");
pref("enableTable", true);
pref("enableFormula", true);
pref("isOcr", false);
pref("language", "ch");
pref("pageRanges", "");

// AI Translation settings
pref("aiBaseUrl", "https://api.openai.com/v1");
pref("aiApiKey", "");
pref("aiModelId", "gpt-4o");
pref("aiMaxTokens", 16384);
pref("aiContextTokens", 128000);
pref(
  "aiTranslationPrompt",
  `你是一位资深的学术论文翻译专家，精通中英文学术翻译，尤其擅长计算机科学、人工智能、软件工程等领域的论文翻译。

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
- 如果标题是纯缩写或专有名词（如"Bugram"），可以保持原样或加简短中文注释`,
);
pref("aiRetryCount", 3);
pref("aiTemperature", 0.3);
// When false, thinking params are not sent (default). Level is only used if true.
pref("aiThinkingEnabled", false);
// Model reasoning / thinking: low | medium | high | or token budget number
pref("aiThinkingLevel", "medium");
// Block hover/click highlight in the reader panel. Default on (legacy).
// When off, only click highlights the block (no hover highlight, no hover→PDF mirror).
pref("blockHighlightEnabled", true);
