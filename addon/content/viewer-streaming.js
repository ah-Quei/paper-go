// Streaming translation functions to add to viewer.js

// Replace the existing handleTranslate function with this streaming version
async function handleTranslate() {
  if (translationState.isTranslating) return;

  // Get API config from preferences
  const config = getAIConfig();
  if (!config.apiKey) {
    showToast("请先在设置中配置AI翻译的API Key", "error");
    return;
  }

  translationState.isTranslating = true;

  // Add loading state to button
  const translateBtn = $("#translateBtn");
  translateBtn.classList.add("loading");
  translateBtn.disabled = true;

  // Switch to translation view immediately
  translationState.showOriginal = false;
  
  // Show progress bar
  updateTranslationUI("准备翻译...", 0);
  showToggleButton();

  try {
    // Extract translatable blocks
    const contentList = state.data.blocks || [];
    const translatableBlocks = extractTranslatableBlocks(contentList);
    const filteredBlocks = filterEmptyBlocks(translatableBlocks);

    if (filteredBlocks.length === 0) {
      showToast("没有找到需要翻译的内容", "error");
      return;
    }

    // Check cache
    const contentHash = filteredBlocks.map((b) => b.content).join("");
    const cached = await getTranslationCache(
      contentHash,
      config.modelId,
      config.translationPrompt,
    );

    if (cached && !translationState.customRequirements) {
      // Animate cached translation
      await animateTranslation(filteredBlocks, cached);
      showTranslationSuccess();
      return;
    }

    // Prepare paper info
    const paperInfo = {
      title: state.data.title || "",
      abstract: "",
      terminology: new Map(),
    };

    // Build system prompt
    const systemPrompt = buildSystemPrompt(config);
    const userPrompt = buildUserPrompt(filteredBlocks, paperInfo);

    // Translate with streaming
    let lastError = null;
    for (let attempt = 1; attempt <= config.retryCount; attempt++) {
      try {
        updateTranslationUI(`翻译中 (尝试 ${attempt}/${config.retryCount})`, 0);

        // Use streaming API
        await translateWithStreaming(
          systemPrompt,
          userPrompt,
          config,
          filteredBlocks,
          (blockId, translatedText, progress) => {
            // Replace block content in real-time
            replaceBlockContent(blockId, translatedText);
            updateTranslationUI(`翻译中... ${Math.round(progress)}%`, progress);
          }
        );

        // Save to cache after successful translation
        const translatedMarkdown = reconstructTranslatedContent(filteredBlocks);
        await saveTranslationCache(
          contentHash,
          config.modelId,
          config.translationPrompt,
          translatedMarkdown
        );

        translationState.translatedMarkdown = translatedMarkdown;
        showTranslationSuccess();
        return;
      } catch (error) {
        lastError = error;
        console.error(`翻译失败 (尝试 ${attempt}):`, error);
      }
    }

    showToast(`翻译失败: ${lastError?.message}`, "error");
    // Revert to original view on failure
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

// Streaming translation with real-time block replacement
async function translateWithStreaming(systemPrompt, userPrompt, config, blocks, onBlockTranslated) {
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
      stream: true, // Enable streaming
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`API调用失败: ${response.status} ${response.statusText}\n${errorText}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentBlockId = -1;
  let currentBlockContent = "";
  let totalBlocks = blocks.length;
  let completedBlocks = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });

    // Process complete lines
    const lines = buffer.split("\n");
    buffer = lines.pop() || ""; // Keep incomplete line in buffer

    for (const line of lines) {
      if (line.startsWith("data: ")) {
        const data = line.slice(6).trim();
        if (data === "[DONE]") continue;

        try {
          const parsed = JSON.parse(data);
          const content = parsed.choices?.[0]?.delta?.content || "";

          if (content) {
            // Parse block tags from streaming content
            const blockMatch = content.match(/<block id="(\d+)">/);
            const closeMatch = content.match(/<\/block>/);

            if (blockMatch) {
              // Starting a new block
              currentBlockId = parseInt(blockMatch[1]);
              currentBlockContent = "";
            } else if (closeMatch && currentBlockId >= 0) {
              // Block completed
              completedBlocks++;
              const progress = (completedBlocks / totalBlocks) * 100;
              onBlockTranslated(currentBlockId, currentBlockContent, progress);
              currentBlockId = -1;
              currentBlockContent = "";
            } else if (currentBlockId >= 0) {
              // Accumulate content for current block
              currentBlockContent += content;

              // Update block in real-time with partial content
              replaceBlockContent(currentBlockId, currentBlockContent);
            }
          }
        } catch (e) {
          // Ignore parsing errors in streaming
        }
      }
    }
  }
}

// Replace block content in the viewer
function replaceBlockContent(blockId, translatedText) {
  const blockEl = document.querySelector(`[data-block-id="${blockId}"]`);
  if (blockEl) {
    // Add translation class for styling
    blockEl.classList.add("translating");
    blockEl.classList.remove("original");

    // Update content with markdown rendering
    let html = translatedText
      .replace(/\n\n/g, "</p><p>")
      .replace(/\n/g, "<br>")
      .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
      .replace(/\*(.*?)\*/g, "<em>$1</em>")
      .replace(/`(.*?)`/g, "<code>$1</code>");

    if (!html.startsWith("<")) {
      html = `<p>${html}</p>`;
    }

    blockEl.innerHTML = html;

    // Add typing animation effect
    blockEl.classList.add("typing");
    setTimeout(() => {
      blockEl.classList.remove("typing");
    }, 300);
  }
}

// Reconstruct translated content from blocks
function reconstructTranslatedContent(blocks) {
  const parts = [];
  for (const block of blocks) {
    const el = document.querySelector(`[data-block-id="${block.id}"]`);
    if (el) {
      parts.push(el.textContent);
    } else {
      parts.push(block.content);
    }
  }
  return parts.join("\n\n");
}

// Animate cached translation (simulate streaming effect)
async function animateTranslation(blocks, translatedMarkdown) {
  const translatedBlocks = translatedMarkdown.split("\n\n");

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const translated = translatedBlocks[i] || block.content;

    // Replace with typing effect
    replaceBlockContent(block.id, translated);

    // Small delay for animation effect
    await new Promise(resolve => setTimeout(resolve, 50));

    const progress = ((i + 1) / blocks.length) * 100;
    updateTranslationUI(`加载中... ${Math.round(progress)}%`, progress);
  }
}

// Show toggle button
function showToggleButton() {
  const toggleBtn = $("#toggleBtn");
  const retranslateBtn = $("#retranslateBtn");
  toggleBtn.style.display = "inline-block";
  retranslateBtn.style.display = "inline-block";
}

// Render content with block IDs for targeting
function renderContentWithBlockIds() {
  const body = $("#contentBody");
  const blocks = state.data.blocks || [];
  
  let html = "";
  for (const block of blocks) {
    if (block.html) {
      html += `<div class="content-block original" data-block-id="${block.id}">${block.html}</div>`;
    }
  }
  
  body.innerHTML = html;
}

// CSS for streaming animation
const streamingCSS = `
.content-block {
  transition: all 0.3s ease;
  border-left: 3px solid transparent;
  padding-left: 10px;
  margin: 10px 0;
}

.content-block.original {
  border-left-color: #e5e7eb;
}

.content-block.translating {
  border-left-color: #2563eb;
  background: rgba(37, 99, 235, 0.05);
}

.content-block.typing {
  animation: typing 0.3s ease;
}

@keyframes typing {
  0% { opacity: 0.7; }
  100% { opacity: 1; }
}

.translation-progress {
  position: sticky;
  bottom: 0;
  background: white;
  padding: 10px;
  border-top: 1px solid #e5e7eb;
  z-index: 100;
}

.progress-bar {
  height: 4px;
  background: #e5e7eb;
  border-radius: 2px;
  overflow: hidden;
}

.progress-bar-fill {
  height: 100%;
  background: linear-gradient(90deg, #2563eb, #7c3aed);
  transition: width 0.3s ease;
}

.translate-btn.loading {
  position: relative;
  pointer-events: none;
  opacity: 0.7;
}

.translate-btn.loading::after {
  content: "";
  position: absolute;
  top: 50%;
  left: 50%;
  width: 16px;
  height: 16px;
  margin: -8px 0 0 -8px;
  border: 2px solid rgba(255,255,255,0.3);
  border-top-color: white;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}
`;
