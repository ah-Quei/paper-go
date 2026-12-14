/* ============================================================
   MinerU reader sidenav panel — translate.js
   Loaded as classic scripts (shared global scope). See docs/architecture.md.
   ============================================================ */

/* ---------- AI config + prompts ---------- */
/**
 * AI config is injected by chrome (ai-settings.getPanelAIConfig).
 * Rules + default prompt live only in src/modules/ai-settings.ts.
 */
function getAIConfig() {
  const config = state.data?.aiConfig || {};
  return {
    baseUrl: config.baseUrl || "https://api.openai.com/v1",
    apiKey: config.apiKey || "",
    modelId: config.modelId || "gpt-4o",
    maxTokens: parseInt(config.maxTokens, 10) || 16384,
    contextTokens: parseInt(config.contextTokens, 10) || 128000,
    translationPrompt: config.translationPrompt || "",
    builtinSystemRules: config.builtinSystemRules || "",
    userPromptFrame: config.userPromptFrame || "",
    retryCount: parseInt(config.retryCount, 10) || 3,
    temperature: parseFloat(config.temperature) || 0.3,
    thinkingEnabled: !!config.thinkingEnabled,
    thinkingLevel: config.thinkingLevel || "medium",
  };
}

/** Mirror chrome applyThinkingToChatBody for panel-side fetch. */
function applyThinkingToChatBody(body, thinkingLevel, thinkingEnabled) {
  if (thinkingEnabled !== true) return;
  const level = String(thinkingLevel || "")
    .trim()
    .toLowerCase();
  if (!level || level === "off" || level === "none" || level === "disabled") {
    return;
  }
  if (/^\d+$/.test(level)) {
    const budget = parseInt(level, 10);
    if (budget > 0) body.thinking = { type: "enabled", budget_tokens: budget };
    return;
  }
  body.reasoning_effort = level;
}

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
  if (figcaption) return figcaption.textContent || figcaption.innerText || "";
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
            originalId: Number(b.id),
            type: "text",
            paperType: blockType,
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
            originalId: Number(b.id),
            type: "text",
            paperType: blockType,
            content: text.trim(),
            // META for the model only — must not appear in output.
            context:
              "这是参考文献。请将论文/报告标题译成中文（标题常无引号，夹在作者与 In/Journal/年份之间）；" +
              "作者名、会议/期刊、页码、URL、DOI 保持原样；" +
              "禁止只给英文标题加引号而不译中文；" +
              "若整条仅为工具名+链接、没有论文标题，可整段保持英文",
          });
        break;
      }
      case "image":
      case "chart": {
        const captionText = extractCaptionFromHtml(html);
        if (captionText.trim())
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "caption",
            paperType: blockType,
            content: captionText.trim(),
            context: `这是${blockType === "image" ? "图片" : "图表"}的标题`,
          });
        else
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "image",
            paperType: blockType,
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
            originalId: Number(b.id),
            type: "caption",
            paperType: blockType,
            content: captionText.trim(),
            context: "这是表格的标题",
          });
        else
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "skip",
            paperType: blockType,
            content: "[表格]",
            skipTranslation: true,
          });
        break;
      }
      case "code": {
        const captionText = extractCaptionFromHtml(html);
        if (captionText.trim())
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "caption",
            paperType: blockType,
            content: captionText.trim(),
            context: "这是代码块的标题",
          });
        else
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "skip",
            paperType: blockType,
            content: "[代码]",
            skipTranslation: true,
          });
        break;
      }
      // Standalone equations are already structured LaTeX. Keep the original
      // formula HTML instead of sending raw LaTeX through the text translator.
      case "equation":
      case "interline_equation":
      case "inline_equation":
        break;
      default: {
        const text = extractTextFromHtml(html);
        if (text.trim())
          result.push({
            id: result.length,
            originalId: Number(b.id),
            type: "text",
            paperType: blockType,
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
      // META comment is model-only guidance. Never part of the source text to translate.
      const contextStr = block.context
        ? `\n<!-- META: ${block.context}。仅供模型理解本块角色，禁止写入译文 -->`
        : "";
      return `<block id="${block.id}" type="${block.type}">${contextStr}\n${block.content}\n</block>`;
    })
    .join("\n\n");
}

function buildSystemPrompt(config) {
  const rules = (config.builtinSystemRules || "").trim();
  const style = (config.translationPrompt || "").trim();
  if (!rules) {
    console.warn(
      "[Panel] aiConfig.builtinSystemRules missing — chrome inject incomplete",
    );
  }
  return rules
    ? `${rules}

${style}`
    : style;
}

function buildUserPrompt(blocks, paperInfo) {
  const formatted = formatBlocksForAI(blocks);
  const frame = (getAIConfig().userPromptFrame || "").trim();
  if (frame) {
    return frame
      .replace(/\{\{TITLE\}\}/g, paperInfo.title || "未知")
      .replace(/\{\{COUNT\}\}/g, String(blocks.length))
      .replace(/\{\{BLOCKS\}\}/g, formatted);
  }
  // Minimal fallback if chrome did not inject the frame (should not happen).
  console.warn(
    "[Panel] aiConfig.userPromptFrame missing — using minimal fallback",
  );
  return (
    `请翻译以下学术论文内容。

标题：${paperInfo.title || "未知"}

` +
    `共 ${blocks.length} 个块：
${formatted}

` +
    `请按 <block id="N">...</block> 返回全部块；勿输出 HTML 注释。`
  );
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

/**
 * Whether a disk/memory cache can be *shown* for this paper.
 *
 * Only contentHash is required. Model / prompt are NOT required to match:
 * changing Model ID or thinking settings must not hide an existing translation.
 * (Those keys still matter when deciding to skip a paid re-translate.)
 */
function cacheMatchesForDisplay(cache, contentHash) {
  if (!cache || !cache.blocks || !cache.blocks.length) return false;
  // Legacy caches without contentHash: refuse (cross-paper contamination risk).
  if (!cache.contentHash) return false;
  if (cache.contentHash !== contentHash) return false;
  return true;
}

/** Same paper + same model + same user prompt → safe to skip re-billing. */
function cacheMatchesForReuse(cache, contentHash, modelId, prompt) {
  if (!cacheMatchesForDisplay(cache, contentHash)) return false;
  if (modelId && cache.modelId && cache.modelId !== modelId) return false;
  if (prompt) {
    const ph = hashString(prompt);
    if (cache.promptHash && cache.promptHash !== ph) return false;
  }
  return true;
}

async function getTranslationCache(contentHash, modelId, prompt, opts) {
  const forDisplay = !opts || opts.forDisplay !== false;
  try {
    const memKey = `${contentHash}_${modelId}_${hashString(prompt || "")}`;
    if (_translationCache.has(memKey)) return _translationCache.get(memKey);

    // Any in-memory entry for this content (different model key) still OK to show.
    if (forDisplay) {
      for (const [k, v] of _translationCache.entries()) {
        if (
          k.startsWith(contentHash + "_") &&
          cacheMatchesForDisplay(v, contentHash)
        )
          return v;
      }
    }

    const disk = state.data?.translationCache;
    if (forDisplay) {
      if (cacheMatchesForDisplay(disk, contentHash)) return disk;
    } else if (cacheMatchesForReuse(disk, contentHash, modelId, prompt)) {
      return disk;
    }

    if (disk?.blocks?.length) {
      console.warn(
        "[Panel] ignoring translationCache",
        forDisplay
          ? {
              reason: "contentHash mismatch",
              have: disk.contentHash?.slice?.(0, 24),
            }
          : {
              reason: "reuse key mismatch",
              model: disk.modelId,
              wantModel: modelId,
            },
      );
    }
  } catch {}
  return null;
}

async function saveTranslationCache(contentHash, modelId, prompt, cacheData) {
  const promptHash = hashString(prompt);
  const payload = {
    ...cacheData,
    contentHash,
    modelId,
    promptHash,
    timestamp: cacheData.timestamp || Date.now(),
  };
  const memKey = `${contentHash}_${modelId}_${promptHash}`;
  _translationCache.set(memKey, payload);
  // Keep in-memory PAPER_DATA in sync so re-open of same iframe is consistent.
  if (state.data) state.data.translationCache = payload;
  postToHost({
    type: "saveTranslationCache",
    data: payload,
    itemID: state.data?.itemID,
  });
}

async function clearTranslationCache(contentHash, modelId, prompt) {
  const memKey = `${contentHash}_${modelId}_${hashString(prompt)}`;
  _translationCache.delete(memKey);
  if (state.data) state.data.translationCache = null;
  postToHost({
    type: "clearTranslationCache",
    data: { modelId, promptHash: hashString(prompt), contentHash },
    itemID: state.data?.itemID,
  });
}

/** postMessage to host; try parent and top (item-pane nesting varies). */
/* ---------- translation controls ---------- */
function bindTranslationControls() {
  const translateBtn = $("#translateBtn");
  const toggleBtn = $("#toggleBtn");
  const reprocessBtn = $("#reprocessBtn");
  translateBtn?.addEventListener("click", () => handleTranslate());
  toggleBtn?.addEventListener("click", () => handleToggle());
  reprocessBtn?.addEventListener("click", () => {
    console.log("[Panel] reprocessBtn clicked");
    if (
      !confirm(
        "确定要重新用 MinerU 处理这篇论文吗？\n将清除本地缓存、重新上传解析，并（若已配置 AI）重新整理代码块。",
      )
    ) {
      console.log("[Panel] reprocess cancelled by user");
      return;
    }
    showToast("正在重新处理：清缓存 → MinerU → 整理代码块…", "info");
    updateTranslationUI("重新处理中…", 5);
    $("#translationProgress").style.display = "block";
    postToHost({ type: "reprocess", itemID: state.data?.itemID });
  });
}

async function checkAndLoadCachedTranslation() {
  try {
    const config = getAIConfig();
    // Showing an existing cache does not need API key (only re-translate does).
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
      { forDisplay: true },
    );
    if (cached && cached.blocks && cached.blocks.length > 0) {
      // Keep originalId from cache; only attach current metadata by originalId.
      translationState.translatedBlocks = normalizeCachedTranslations(
        cached.blocks,
        filteredBlocks,
      );
      translationState.translatedMarkdown = cached.translatedMarkdown;
      translationState.showOriginal = true;
      showToggleButton();
      const modelNote =
        cached.modelId && cached.modelId !== config.modelId
          ? `（由 ${cached.modelId} 译出，当前模型 ${config.modelId}）`
          : "";
      showToast(`已找到翻译缓存${modelNote}，点击切换按钮查看译文`, "info");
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
  // Authoritative stream map: filteredId → raw translated text from the model.
  // Never re-read from DOM (KaTeX / partial HTML pollutes textContent).
  const streamTranslations = new Map();

  try {
    if (!filteredBlocks.length) {
      showToast("没有找到需要翻译的内容", "error");
      return;
    }

    window._filteredBlocksMap = new Map();
    window._filteredBlocksInfo = new Map();
    for (let i = 0; i < filteredBlocks.length; i++) {
      window._filteredBlocksMap.set(i, Number(filteredBlocks[i].originalId));
      window._filteredBlocksInfo.set(i, filteredBlocks[i]);
    }

    const paperInfo = { title: state.data.title || "" };
    const systemPrompt = buildSystemPrompt(config);
    const userPrompt = buildUserPrompt(filteredBlocks, paperInfo);

    let lastError = null;
    for (let attempt = 1; attempt <= config.retryCount; attempt++) {
      try {
        updateTranslationUI(`翻译中 (尝试 ${attempt}/${config.retryCount})`, 0);
        streamTranslations.clear();
        _appliedBlockIds = new Set();
        await translateWithStreaming(
          systemPrompt,
          userPrompt,
          config,
          filteredBlocks,
          (blockId, translatedText, progress) => {
            streamTranslations.set(Number(blockId), translatedText);
            replaceBlockContent(blockId, translatedText);
            updateTranslationUI(`翻译中... ${Math.round(progress)}%`, progress);
          },
        );

        // Cache from the stream map only — plain text + ids. Structure is always
        // re-applied from original HTML at render time.
        const cacheBlocks = filteredBlocks.map((block) => {
          const skip = !!block.skipTranslation;
          const streamed = streamTranslations.get(Number(block.id));
          const translatedText = skip
            ? ""
            : normalizeTranslatedText(streamed !== undefined ? streamed : "");
          const hasTranslation =
            skip || (!!translatedText && translatedText !== block.content);
          return {
            blockId: Number(block.id),
            originalId: Number(block.originalId),
            type: block.type,
            paperType: block.paperType || block.type,
            translatedText,
            skipTranslation: skip,
            hasTranslation,
          };
        });

        const translatedMarkdown = cacheBlocks
          .map((b) => b.translatedText || "")
          .filter(Boolean)
          .join("\n\n");
        const contentHash = filteredBlocks.map((b) => b.content).join("");
        const cacheData = {
          contentHash,
          modelId: config.modelId,
          promptHash: hashString(config.translationPrompt),
          timestamp: Date.now(),
          translatedMarkdown,
          blocks: cacheBlocks,
        };
        await saveTranslationCache(
          contentHash,
          config.modelId,
          config.translationPrompt,
          cacheData,
        );
        translationState.translatedMarkdown = translatedMarkdown;
        translationState.translatedBlocks = normalizeCachedTranslations(
          cacheBlocks,
          filteredBlocks,
        );
        translationState.showOriginal = false;

        // Final clean re-render via the shared path (drops streaming accents,
        // re-resolves images from original file paths, re-binds events).
        renderContentPreview();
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
    body: JSON.stringify(
      (() => {
        const body = {
          model: config.modelId,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          max_tokens: config.maxTokens,
          temperature: config.temperature,
          stream: true,
        };
        applyThinkingToChatBody(
          body,
          config.thinkingLevel,
          config.thinkingEnabled,
        );
        return body;
      })(),
    ),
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

function parseAndApplyBlocks(
  fullText,
  _blocks,
  onBlockTranslated,
  totalBlocks,
) {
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
  let originalId = blockId;
  if (window._filteredBlocksMap) {
    const mapped = window._filteredBlocksMap.get(Number(blockId));
    if (mapped !== undefined) originalId = mapped;
  }
  originalId = Number(originalId);
  const blockEl =
    document.querySelector(`[data-block-id="${originalId}"]`) ||
    document.querySelector(`[data-id="${originalId}"]`);
  if (!blockEl) return;

  const filteredBlock = window._filteredBlocksInfo?.get(Number(blockId));
  const blockType = filteredBlock?.type || "text";
  if (blockType === "image" || blockType === "skip") return;

  const origRec = state.byId.get(originalId);
  const paperBlock = origRec?.block || {
    type: filteredBlock?.paperType || blockType,
    html: "",
  };
  const origHtml = paperBlock.html || origRec?.block?.html || "";
  const newHtml = applyTranslationToHtml(
    origHtml,
    {
      type: blockType,
      paperType: filteredBlock?.paperType || blockType,
      translatedText,
      skipTranslation: false,
      hasTranslation: true,
    },
    paperBlock,
  );

  setHTML(blockEl, newHtml);

  try {
    renderMathInElement(blockEl, {
      delimiters: [
        { left: "$$", right: "$$", display: true },
        { left: "$", right: "$", display: false },
      ],
      throwOnError: false,
    });
  } catch {}
  highlightCode(blockEl);
  void resolveImages(blockEl);
  blockEl.classList.add("typing");
  setTimeout(() => blockEl.classList.remove("typing"), 300);
}

/* ---------- toggle / UI ---------- */
function showToggleButton() {
  $("#toggleBtn").style.display = "inline-flex";
}

function handleToggle() {
  if (translationState.isTranslating) {
    showToast("翻译进行中，请等待翻译完成", "info");
    return;
  }
  if (
    !translationState.translatedBlocks ||
    !translationState.translatedBlocks.length
  ) {
    showToast("暂无译文可切换", "info");
    return;
  }
  // Same render pipeline for EN/ZH — only the text content differs.
  // Scroll position is preserved via block-anchor restore in renderBlocks.
  translationState.showOriginal = !translationState.showOriginal;
  renderContentPreview({ preserveScroll: true });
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
