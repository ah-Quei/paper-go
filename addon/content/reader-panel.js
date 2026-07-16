/* ============================================================
   MinerU translation sidebar panel (Plan A — native reader)
   Renders extracted content blocks + AI translation. Communicates
   with the chrome host via postMessage for:
     - file I/O (translation cache)
     - block click → scroll native PDF to block bbox
     - PDF bbox click → highlight block here
   ============================================================ */

const $ = (s) => document.querySelector(s);

/* Set HTML content safely: sanitize with DOMPurify, then attach via DOMParser. */
function setHTML(el, html) {
  const clean = window.DOMPurify.sanitize(html);
  const doc = new DOMParser().parseFromString(clean, "text/html");
  el.replaceChildren();
  el.append(...doc.body.childNodes);
}

function scrollInstant(el, block) {
  el?.scrollIntoView({ behavior: "instant", block });
}

const state = {
  data: null,
  blocks: [], // {block, el}
  byId: new Map(), // id -> {block, el}
  blocksByPage: new Map(),
  activeId: null,
};

const translationState = {
  isTranslating: false,
  translatedMarkdown: null,
  translatedBlocks: null,
  showOriginal: true,
  customRequirements: "",
};

let _appliedBlockIds = new Set();
const _translationCache = new Map(); // in-memory fallback
const _imgBlobCache = new Map();

/* ---------- ready / init ---------- */
function onReady(cb) {
  const check = () => {
    if (
      document.readyState !== "loading" &&
      window.renderMathInElement &&
      window.DOMPurify
    )
      cb();
    else setTimeout(check, 40);
  };
  check();
}
onReady(() => waitForPaperData().then(init));

/* The host injects window.PAPER_DATA from chrome code. It may arrive after the
   panel scripts have finished loading (the iframe can still be at about:blank
   when onAsyncRender fires), so poll for it instead of failing immediately. */
function waitForPaperData(timeoutMs = 15000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      if (window.PAPER_DATA) return resolve();
      if (Date.now() - start > timeoutMs) return resolve();
      setTimeout(check, 60);
    };
    check();
  });
}

function init() {
  state.data = window.PAPER_DATA;
  if (!state.data) {
    $("#contentBody").textContent = "数据加载失败（PAPER_DATA 未注入）。";
    return;
  }
  $("#paperTitle").textContent = state.data.title || "Untitled";
  renderContentPreview();
  bindTranslationControls();
  checkAndLoadCachedTranslation();
  // Listen for messages from the chrome host (PDF overlay ↔ panel)
  window.addEventListener("message", onHostMessage);
}

/* ---------- content rendering ---------- */
function renderContentPreview() {
  const body = $("#contentBody");
  body.className = "content-body";
  body.replaceChildren();
  state.blocks = [];
  state.byId.clear();
  state.blocksByPage.clear();

  for (const b of state.data.blocks) {
    const isEmpty =
      b.type === "text" && !b.html.replace(/<[^>]+>/g, "").trim();
    let div = null;
    if (!isEmpty) {
      div = document.createElement("div");
      div.className = `block block-${b.type}`;
      div.dataset.id = b.id;
      div.dataset.page = b.page;
      div.dataset.type = b.type;
      div.dataset.blockId = b.id;
      setHTML(div, b.html);
      body.append(div);
    }
    const rec = { block: b, el: div };
    state.blocks.push(rec);
    state.byId.set(b.id, rec);
    if (!state.blocksByPage.has(b.page))
      state.blocksByPage.set(b.page, []);
    state.blocksByPage.get(b.page).push(rec);
  }
  renderMath(body);
  bindBlockEvents();
  void resolveImages(body);
}

function renderMath(el) {
  if (window.renderMathInElement) {
    try {
      renderMathInElement(el, {
        delimiters: [
          { left: "$$", right: "$$", display: true },
          { left: "$", right: "$", display: false },
        ],
        throwOnError: false,
      });
    } catch {}
  }
}

async function resolveImages(container) {
  const imgs = container.querySelectorAll("img");
  for (const img of imgs) {
    const rawSrc = img.getAttribute("src") || "";
    if (!rawSrc || rawSrc.startsWith("blob:") || rawSrc.startsWith("data:"))
      continue;
    let fileUri;
    if (rawSrc.startsWith("file:")) {
      fileUri = rawSrc;
    } else if (rawSrc.startsWith("images/")) {
      const base = state.data.dataDir.includes("://")
        ? state.data.dataDir
        : "file://" + state.data.dataDir;
      fileUri = base + "/" + rawSrc;
    } else if (rawSrc.includes("/images/")) {
      const base = state.data.dataDir.includes("://")
        ? state.data.dataDir
        : "file://" + state.data.dataDir;
      fileUri = base + "/" + rawSrc.split("/").slice(1).join("/");
    } else continue;
    if (_imgBlobCache.has(fileUri)) {
      img.src = _imgBlobCache.get(fileUri);
      continue;
    }
    if (typeof IOUtils !== "undefined") {
      try {
        const filePath = fileUri.replace(/^file:\/\//, "");
        const bytes = await IOUtils.read(filePath);
        const blob = new Blob([bytes], { type: "image/jpeg" });
        const url = URL.createObjectURL(blob);
        _imgBlobCache.set(fileUri, url);
        img.src = url;
      } catch {}
    } else {
      img.src = fileUri;
    }
  }
}

function bindBlockEvents() {
  state.blocks.forEach((rec) => {
    if (!rec.el) return;
    rec.el.addEventListener("click", (e) => {
      e.stopPropagation();
      onBlockClick(rec.block.id);
    });
  });
}

/* Click a content block → highlight it + tell native PDF to scroll there. */
function onBlockClick(id) {
  setActiveClasses(id);
  const rec = state.byId.get(id);
  if (rec?.el) scrollInstant(rec.el, "nearest");
  if (rec) {
    const b = rec.block;
    window.parent?.postMessage(
      { type: "scrollToBlock", page: b.page, bbox: b.bbox },
      "*",
      );
    window.parent?.postMessage(
      { type: "highlightBlockInPdf", blockId: b.id },
      "*",
    );
  }
}

function setActiveClasses(id) {
  state.blocks.forEach((r) => r.el?.classList.remove("active"));
  const rec = state.byId.get(id);
  if (rec) rec.el?.classList.add("active");
  state.activeId = id;
}

/* Host → panel: highlight a block (e.g. user clicked a bbox on the PDF). */
function onHostMessage(event) {
  if (event.source !== window.parent) return;
  const msg = event.data;
  if (!msg || !msg.type) return;
  if (msg.type === "highlightBlock") {
    setActiveClasses(msg.blockId);
    const rec = state.byId.get(msg.blockId);
    if (rec?.el) scrollInstant(rec.el, "center");
  } else if (msg.type === "loadTranslationCacheResult") {
    // handled inline by the cache promise
  }
}

/* ---------- AI config + prompts ---------- */
function getAIConfig() {
  const config = state.data?.aiConfig || {};
  return {
    baseUrl: config.baseUrl || "https://api.openai.com/v1",
    apiKey: config.apiKey || "",
    modelId: config.modelId || "gpt-4o",
    maxTokens: parseInt(config.maxTokens) || 16384,
    contextTokens: parseInt(config.contextTokens) || 128000,
    translationPrompt:
      config.translationPrompt || getDefaultTranslationPrompt(),
    retryCount: parseInt(config.retryCount) || 3,
    temperature: parseFloat(config.temperature) || 0.3,
  };
}

function getDefaultTranslationPrompt() {
  return `你是一位资深的学术论文翻译专家，精通中英文学术翻译，尤其擅长计算机科学、人工智能、软件工程等领域的论文翻译。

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

- 代码块保持原样，不翻译；代码注释可以翻译

## 句式规范

- 被动语态可转换为主动语态，长句可适当拆分
- 图表引用保持原格式：Figure 1 → 图1，Table 2 → 表2

## 参考文献

- 只翻译论文标题部分，作者姓名、期刊名、会议名、出版商、页码、URL、DOI等保持原样`;
}

const BUILTIN_SYSTEM_RULES = `
## 块结构保持规则（核心要求）

### 核心原则
输入由多个 <block id="N"> 标签组成，你必须为每个块返回翻译，
保持相同的 <block> 结构。块的数量和顺序必须完全一致！

### 块类型说明
- type="text": 文本内容，需要翻译
- type="caption": 图片/表格/代码的标题，需要翻译
- type="image": 图片块，保持原样，不翻译
- type="skip": 跳过翻译的块（如表格体、代码体），保持原样返回

### 不完整句子处理
当遇到被图片分割的不完整句子时，将完整句子放在上一个块，当前块放补全后的翻译，绝对不能返回空内容！

### 返回格式
必须严格按照以下格式返回，每个块都要有：

<block id="0">
翻译内容...
</block>

<block id="1" skip="true">
[图片: xxx.png]
</block>

### 绝对禁止
- 返回空内容！跳过某个块！合并多个块！改变块的顺序！对skip="true"的块进行翻译！
`;

/* ---------- block extraction ---------- */
function extractTextFromHtml(html) {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div.textContent || div.innerText || "";
}
function extractCaptionFromHtml(html) {
  const div = document.createElement("div");
  div.innerHTML = html;
  const figcaption = div.querySelector("figcaption");
  if (figcaption)
    return figcaption.textContent || figcaption.innerText || "";
  return "";
}

function extractTranslatableBlocks(contentList) {
  const result = [];
  for (let i = 0; i < contentList.length; i++) {
    const b = contentList[i];
    const blockType = b.type || "text";
    const html = b.html || "";
    if (!html.trim()) continue;
    switch (blockType) {
      case "text":
      case "title": {
        const text = extractTextFromHtml(html);
        if (text.trim())
          result.push({
            id: result.length,
            originalId: b.id,
            type: "text",
            content: text.trim(),
            context: blockType === "title" ? "这是标题" : undefined,
          });
        break;
      }
      case "header":
      case "page_footnote":
        break;
      case "ref_text": {
        const text = extractTextFromHtml(html);
        if (text.trim())
          result.push({
            id: result.length,
            originalId: b.id,
            type: "text",
            content: text.trim(),
            context:
              "这是参考文献，只需翻译论文标题部分，其他保持原样",
          });
        break;
      }
      case "image":
      case "chart": {
        const captionText = extractCaptionFromHtml(html);
        if (captionText.trim())
          result.push({
            id: result.length,
            originalId: b.id,
            type: "caption",
            content: captionText.trim(),
            context: `这是${blockType === "image" ? "图片" : "图表"}的标题`,
          });
        else
          result.push({
            id: result.length,
            originalId: b.id,
            type: "image",
            content: `[图片]`,
            skipTranslation: true,
          });
        break;
      }
      case "table": {
        const captionText = extractCaptionFromHtml(html);
        if (captionText.trim())
          result.push({
            id: result.length,
            originalId: b.id,
            type: "caption",
            content: captionText.trim(),
            context: "这是表格的标题",
          });
        else
          result.push({
            id: result.length,
            originalId: b.id,
            type: "skip",
            content: html,
            skipTranslation: true,
          });
        break;
      }
      case "code": {
        const captionText = extractCaptionFromHtml(html);
        if (captionText.trim())
          result.push({
            id: result.length,
            originalId: b.id,
            type: "caption",
            content: captionText.trim(),
            context: "这是代码块的标题",
          });
        else
          result.push({
            id: result.length,
            originalId: b.id,
            type: "skip",
            content: html,
            skipTranslation: true,
          });
        break;
      }
      default: {
        const text = extractTextFromHtml(html);
        if (text.trim())
          result.push({
            id: result.length,
            originalId: b.id,
            type: "text",
            content: text.trim(),
          });
        break;
      }
    }
  }
  return result;
}

function filterEmptyBlocks(blocks) {
  return blocks.filter((block) => {
    if (block.skipTranslation) return true;
    if (!block.content || block.content.trim() === "") return false;
    return true;
  });
}

function formatBlocksForAI(blocks) {
  return blocks
    .map((block) => {
      if (block.skipTranslation)
        return `<block id="${block.id}" type="${block.type}" skip="true">\n${block.content}\n</block>`;
      const contextStr = block.context
        ? `\n<!-- ${block.context} -->`
        : "";
      return `<block id="${block.id}" type="${block.type}">${contextStr}\n${block.content}\n</block>`;
    })
    .join("\n\n");
}

function buildSystemPrompt(config) {
  return `${BUILTIN_SYSTEM_RULES}\n\n${config.translationPrompt}`;
}
function buildUserPrompt(blocks, paperInfo) {
  return `请翻译以下学术论文内容。

## 论文信息
标题：${paperInfo.title || "未知"}

## 待翻译内容（共 ${blocks.length} 个块）
${formatBlocksForAI(blocks)}

请严格按照 <block id="N">...</block> 格式返回，必须包含全部 ${blocks.length} 个块。
跳过翻译的块（skip="true"）保持原样返回。
`;
}

/* ---------- cache (postMessage to chrome host) ---------- */
function hashString(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

async function getTranslationCache(contentHash, modelId, prompt) {
  try {
    const memKey = `${contentHash}_${modelId}_${hashString(prompt)}`;
    if (_translationCache.has(memKey)) return _translationCache.get(memKey);
    if (state.data?.translationCache?.blocks)
      return state.data.translationCache;
  } catch {}
  return null;
}

async function saveTranslationCache(contentHash, modelId, prompt, cacheData) {
  const memKey = `${contentHash}_${modelId}_${hashString(prompt)}`;
  _translationCache.set(memKey, cacheData);
  if (window.parent && window.parent !== window)
    window.parent.postMessage(
      { type: "saveTranslationCache", data: cacheData },
      "*",
    );
}

async function clearTranslationCache(contentHash, modelId, prompt) {
  const memKey = `${contentHash}_${modelId}_${hashString(prompt)}`;
  _translationCache.delete(memKey);
  if (window.parent && window.parent !== window)
    window.parent.postMessage(
      {
        type: "clearTranslationCache",
        data: { modelId, promptHash: hashString(prompt) },
      },
      "*",
    );
}

/* ---------- translation controls ---------- */
function bindTranslationControls() {
  const translateBtn = $("#translateBtn");
  const toggleBtn = $("#toggleBtn");
  const reprocessBtn = $("#reprocessBtn");
  translateBtn?.addEventListener("click", () => handleTranslate());
  toggleBtn?.addEventListener("click", () => handleToggle());
  reprocessBtn?.addEventListener("click", () => {
    if (
      confirm(
        "确定要重新用 MinerU 处理这篇论文吗？这会重新上传并解析。",
      )
    ) {
      window.parent.postMessage({ type: "reprocess" }, "*");
    }
  });
}

async function checkAndLoadCachedTranslation() {
  try {
    const config = getAIConfig();
    if (!config.apiKey) return;
    const contentList = state.data.blocks || [];
    const filteredBlocks = filterEmptyBlocks(
      extractTranslatableBlocks(contentList),
    );
    if (!filteredBlocks.length) return;
    const contentHash = filteredBlocks.map((b) => b.content).join("");
    const cached = await getTranslationCache(
      contentHash,
      config.modelId,
      config.translationPrompt,
    );
    if (cached && cached.blocks && cached.blocks.length > 0) {
      translationState.translatedBlocks = cached.blocks;
      translationState.translatedMarkdown = cached.translatedMarkdown;
      translationState.showOriginal = true;
      showToggleButton();
      showToast("已找到翻译缓存，点击切换按钮查看译文", "info");
    }
  } catch {}
}

async function handleTranslate() {
  if (translationState.isTranslating) return;
  const config = getAIConfig();
  if (!config.apiKey) {
    showToast("请先在设置中配置AI翻译的API Key", "error");
    return;
  }

  const contentList = state.data.blocks || [];
  const translatableBlocks = extractTranslatableBlocks(contentList);
  const filteredBlocks = filterEmptyBlocks(translatableBlocks);
  const contentHash = filteredBlocks.map((b) => b.content).join("");
  const cached = await getTranslationCache(
    contentHash,
    config.modelId,
    config.translationPrompt,
  );

  let userRequirements = "";
  if (cached && cached.blocks && cached.blocks.length > 0) {
    const requirements = await showRequirementsDialog("");
    if (requirements === null) return;
    userRequirements = requirements;
    await clearTranslationCache(
      contentHash,
      config.modelId,
      config.translationPrompt,
    );
    translationState.translatedBlocks = null;
    translationState.translatedMarkdown = null;
  }

  translationState.isTranslating = true;
  const translateBtn = $("#translateBtn");
  translateBtn.classList.add("loading");
  translateBtn.disabled = true;

  translationState.showOriginal = false;
  translationState.customRequirements = userRequirements;
  renderContentPreview();

  updateTranslationUI("准备翻译...", 0);
  showToggleButton();
  _appliedBlockIds = new Set();

  try {
    if (!filteredBlocks.length) {
      showToast("没有找到需要翻译的内容", "error");
      return;
    }

    window._filteredBlocksMap = new Map();
    window._filteredBlocksInfo = new Map();
    for (let i = 0; i < filteredBlocks.length; i++) {
      window._filteredBlocksMap.set(i, filteredBlocks[i].originalId);
      window._filteredBlocksInfo.set(i, filteredBlocks[i]);
    }

    const paperInfo = { title: state.data.title || "" };
    const systemPrompt = buildSystemPrompt(config);
    const userPrompt = buildUserPrompt(filteredBlocks, paperInfo);

    let lastError = null;
    for (let attempt = 1; attempt <= config.retryCount; attempt++) {
      try {
        updateTranslationUI(`翻译中 (尝试 ${attempt}/${config.retryCount})`, 0);
        await translateWithStreaming(
          systemPrompt,
          userPrompt,
          config,
          filteredBlocks,
          (blockId, translatedText, progress) => {
            replaceBlockContent(blockId, translatedText);
            updateTranslationUI(`翻译中... ${Math.round(progress)}%`, progress);
          },
        );

        const cacheBlocks = [];
        for (const block of filteredBlocks) {
          let el = null;
          const originalId = window._filteredBlocksMap.get(block.id);
          if (originalId !== undefined)
            el = document.querySelector(`[data-block-id="${originalId}"]`);
          if (!el) el = document.querySelector(`[data-block-id="${block.id}"]`);
          if (!el) el = document.querySelector(`[data-id="${block.id}"]`);
          cacheBlocks.push({
            blockId: block.id,
            originalId: block.originalId,
            type: block.type,
            translatedHtml: el ? el.innerHTML : block.content,
            translatedText: el ? el.textContent : block.content,
            skipTranslation: block.skipTranslation || false,
          });
        }
        const translatedMarkdown = reconstructTranslatedContent(filteredBlocks);
        const cacheData = {
          modelId: config.modelId,
          promptHash: hashString(config.translationPrompt),
          timestamp: Date.now(),
          translatedMarkdown,
          blocks: cacheBlocks,
        };
        await saveTranslationCache(
          filteredBlocks.map((b) => b.content).join(""),
          config.modelId,
          config.translationPrompt,
          cacheData,
        );
        translationState.translatedMarkdown = translatedMarkdown;
        translationState.translatedBlocks = cacheBlocks;

        try {
          renderMathInElement($("#contentBody"), {
            delimiters: [
              { left: "$$", right: "$$", display: true },
              { left: "$", right: "$", display: false },
            ],
          });
        } catch {}
        void resolveImages($("#contentBody"));
        showTranslationSuccess();
        return;
      } catch (error) {
        lastError = error;
      }
    }
    showToast(`翻译失败: ${lastError?.message}`, "error");
    translationState.showOriginal = true;
    renderContentPreview();
  } catch (error) {
    showToast(`翻译出错: ${error.message}`, "error");
    translationState.showOriginal = true;
    renderContentPreview();
  } finally {
    translationState.isTranslating = false;
    hideTranslationProgress();
  }
}

async function translateWithStreaming(
  systemPrompt,
  userPrompt,
  config,
  blocks,
  onBlockTranslated,
) {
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
      stream: true,
    }),
  });
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `API调用失败: ${response.status} ${response.statusText}\n${errorText}`,
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const totalBlocks = blocks.length;
  let fullText = "";
  let lastFinishReason = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      const trimmedLine = line.trim();
      if (!trimmedLine.startsWith("data: ")) continue;
      const data = trimmedLine.slice(6).trim();
      if (data === "[DONE]") continue;
      try {
        const parsed = JSON.parse(data);
        const delta = parsed.choices?.[0]?.delta;
        const finishReason = parsed.choices?.[0]?.finish_reason;
        if (finishReason) lastFinishReason = finishReason;
        if (!delta) continue;
        const content = delta.content;
        if (content) {
          fullText += content;
          parseAndApplyBlocks(fullText, blocks, onBlockTranslated, totalBlocks);
        }
      } catch {}
    }
  }

  const finalBlocks = parseAllBlocks(fullText);
  if (lastFinishReason === "length" && finalBlocks.length < totalBlocks) {
    const missing = totalBlocks - finalBlocks.length;
    throw new Error(
      `翻译被截断：AI输出达到了max_tokens上限(${config.maxTokens})，还有${missing}个块未翻译。请在设置中增大Max Output Tokens。`,
    );
  }
  if (finalBlocks.length > 0) {
    for (let i = 0; i < finalBlocks.length; i++) {
      onBlockTranslated(
        finalBlocks[i].id,
        finalBlocks[i].content,
        ((i + 1) / totalBlocks) * 100,
      );
    }
  } else {
    throw new Error(
      "AI返回格式错误：未找到 <block> 标签。请检查翻译提示词配置。",
    );
  }
}

function parseAllBlocks(text) {
  const blocks = [];
  const regex = /<block\s+id="(\d+)"[^>]*>([\s\S]*?)<\/block>/g;
  let match;
  let lastEnd = 0;
  while ((match = regex.exec(text)) !== null) {
    blocks.push({ id: parseInt(match[1]), content: match[2].trim() });
    lastEnd = regex.lastIndex;
  }
  const afterComplete = text.substring(lastEnd);
  const incompleteMatch = afterComplete.match(
    /<block\s+id="(\d+)"[^>]*>([\s\S]*)/,
  );
  if (incompleteMatch) {
    const blockId = parseInt(incompleteMatch[1]);
    if (!blocks.find((b) => b.id === blockId))
      blocks.push({ id: blockId, content: incompleteMatch[2].trim() });
  }
  return blocks;
}

function parseAndApplyBlocks(fullText, _blocks, onBlockTranslated, totalBlocks) {
  const regex = /<block\s+id="(\d+)"[^>]*>([\s\S]*?)<\/block>/g;
  let match;
  while ((match = regex.exec(fullText)) !== null) {
    const blockId = parseInt(match[1]);
    const content = match[2].trim();
    if (!_appliedBlockIds.has(blockId)) {
      _appliedBlockIds.add(blockId);
      const progress = (_appliedBlockIds.size / totalBlocks) * 100;
      onBlockTranslated(blockId, content, progress);
    }
  }
}

function replaceBlockContent(blockId, translatedText) {
  let blockEl = null;
  let originalId = blockId;
  if (window._filteredBlocksMap) {
    originalId = window._filteredBlocksMap.get(blockId);
    if (originalId !== undefined)
      blockEl = document.querySelector(`[data-block-id="${originalId}"]`);
  }
  if (!blockEl) blockEl = document.querySelector(`[data-block-id="${blockId}"]`);
  if (!blockEl) blockEl = document.querySelector(`[data-id="${blockId}"]`);
  if (!blockEl) return;

  const filteredBlock = window._filteredBlocksInfo?.get(blockId);
  const blockType = filteredBlock?.type || "text";
  const origRec = state.byId.get(originalId);
  const origHtml = origRec ? origRec.block.html : "";
  const origType = origRec ? origRec.block.type : "text";

  if (blockType === "image" || blockType === "skip") return;

  if (origType === "title" || origType === "text") {
    const tempDiv = document.createElement("div");
    tempDiv.innerHTML = origHtml;
    const rootEl = tempDiv.firstElementChild;
    let newHtml;
    if (rootEl) {
      rootEl.innerHTML = translatedText;
      newHtml = rootEl.outerHTML;
    } else {
      newHtml = `<p>${translatedText}</p>`;
    }
    blockEl.classList.add("translating");
    blockEl.classList.remove("original");
    setHTML(blockEl, newHtml);
  } else if (blockType === "caption") {
    const tempDiv = document.createElement("div");
    tempDiv.innerHTML = origHtml;
    const figcaption = tempDiv.querySelector("figcaption");
    if (figcaption) {
      figcaption.innerHTML = translatedText;
      blockEl.classList.add("translating");
      blockEl.classList.remove("original");
      setHTML(blockEl, tempDiv.innerHTML);
    } else {
      blockEl.classList.add("translating");
      setHTML(blockEl, translatedText);
    }
  } else {
    blockEl.classList.add("translating");
    setHTML(blockEl, translatedText);
  }

  try {
    renderMathInElement(blockEl, {
      delimiters: [
        { left: "$$", right: "$$", display: true },
        { left: "$", right: "$", display: false },
      ],
    });
  } catch {}
  void resolveImages(blockEl);
  blockEl.classList.add("typing");
  setTimeout(() => blockEl.classList.remove("typing"), 300);
}

function reconstructTranslatedContent(blocks) {
  const parts = [];
  for (const block of blocks) {
    let el = null;
    const originalId = window._filteredBlocksMap.get(block.id);
    if (originalId !== undefined)
      el = document.querySelector(`[data-block-id="${originalId}"]`);
    if (!el) el = document.querySelector(`[data-block-id="${block.id}"]`);
    if (!el) el = document.querySelector(`[data-id="${block.id}"]`);
    parts.push(el ? el.textContent : block.content);
  }
  return parts.join("\n\n");
}

/* ---------- toggle / UI ---------- */
function showToggleButton() {
  $("#toggleBtn").style.display = "inline-flex";
}

function handleToggle() {
  if (translationState.isTranslating) {
    showToast("翻译进行中，请等待翻译完成", "info");
    translationState.showOriginal = false;
    return;
  }
  translationState.showOriginal = !translationState.showOriginal;
  if (translationState.showOriginal) {
    renderContentPreview();
  } else {
    if (
      translationState.translatedBlocks &&
      translationState.translatedBlocks.length > 0
    ) {
      _appliedBlockIds = new Set();
      for (const block of translationState.translatedBlocks) {
        if (!block.skipTranslation)
          replaceBlockContent(block.blockId, block.translatedHtml);
      }
      try {
        renderMathInElement($("#contentBody"), {
          delimiters: [
            { left: "$$", right: "$$", display: true },
            { left: "$", right: "$", display: false },
          ],
        });
      } catch {}
      void resolveImages($("#contentBody"));
    } else {
      renderContentPreview();
      translationState.showOriginal = true;
    }
  }
  updateToggleButtonText();
}

function updateToggleButtonText() {
  const toggleBtn = $("#toggleBtn");
  toggleBtn.title = translationState.showOriginal ? "显示译文" : "显示原文";
}

function updateTranslationUI(step, progress) {
  $("#translationProgress").style.display = "block";
  $("#progressBar").style.width = `${progress}%`;
  $("#progressText").textContent = step;
}

function hideTranslationProgress() {
  $("#translationProgress").style.display = "none";
  const translateBtn = $("#translateBtn");
  translateBtn.classList.remove("loading");
  translateBtn.disabled = false;
}

function showTranslationSuccess() {
  const toggleBtn = $("#toggleBtn");
  const translationStatus = $("#translationStatus");
  const translateBtn = $("#translateBtn");
  translateBtn.classList.remove("loading");
  translateBtn.disabled = false;
  toggleBtn.style.display = "inline-flex";
  translationStatus.style.display = "inline";
  translationStatus.textContent = "翻译完成";
  translationStatus.style.color = "var(--accent-green)";
  showToast("翻译完成！", "success");
}

/* ---------- toast / dialog ---------- */
function showToast(message, type = "info") {
  document.querySelector(".toast")?.remove();
  const toast = document.createElement("div");
  toast.className = `toast ${type}`;
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 3000);
}

function showRequirementsDialog(currentRequirements) {
  return new Promise((resolve) => {
    const dialog = document.createElement("div");
    dialog.className = "requirements-dialog";
    const content = document.createElement("div");
    content.className = "dialog-content";
    const title = document.createElement("h3");
    title.textContent = "翻译要求";
    const input = document.createElement("textarea");
    input.placeholder =
      "请输入额外的翻译要求，如：\n- 使用更口语化的表达\n- 保留更多英文术语";
    input.value = currentRequirements || "";
    const btnRow = document.createElement("div");
    btnRow.className = "btn-row";
    const cancelBtn = document.createElement("button");
    cancelBtn.textContent = "取消";
    const confirmBtn = document.createElement("button");
    confirmBtn.className = "confirm";
    confirmBtn.textContent = "确认翻译";
    btnRow.appendChild(cancelBtn);
    btnRow.appendChild(confirmBtn);
    content.appendChild(title);
    content.appendChild(input);
    content.appendChild(btnRow);
    dialog.appendChild(content);
    document.body.appendChild(dialog);
    cancelBtn.addEventListener("click", () => {
      dialog.remove();
      resolve(null);
    });
    confirmBtn.addEventListener("click", () => {
      dialog.remove();
      resolve(input.value);
    });
  });
}
