/**
 * AI Translation UI Module
 * Handles translation UI interactions in the viewer
 */

import { getAIConfig } from "./ai-settings";
import {
  extractTranslatableBlocks,
  filterEmptyBlocks,
  translateWithBlockPreservation,
  reconstructContent,
  type TranslationBlock,
  type PaperInfo,
} from "./ai-translator";
import {
  getTranslationCache,
  saveTranslationCache,
  clearTranslationCache,
} from "./translation-cache";

export interface TranslationUIState {
  isTranslating: boolean;
  currentStep: string;
  progress: number;
  showOriginal: boolean;
  translatedMarkdown: string | null;
  customRequirements: string;
}

/**
 * Create translation toolbar buttons
 */
export function createTranslationButtons(
  doc: Document,
  header: Element
): {
  translateBtn: HTMLButtonElement;
  toggleBtn: HTMLButtonElement;
  retranslateBtn: HTMLButtonElement;
  progressBar: HTMLDivElement;
} {
  // Translate button
  const translateBtn = doc.createElement("button");
  translateBtn.className = "tool-btn translate-btn";
  translateBtn.title = "AI翻译";
  translateBtn.innerHTML = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <path d="M12.87 15.07l-2.54-2.51.03-.03A17.52 17.52 0 0014.07 6H17V4h-7V2H8v2H1v1.99h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z"/>
    </svg>
  `;

  // Toggle button (original/translated)
  const toggleBtn = doc.createElement("button");
  toggleBtn.className = "tool-btn toggle-btn";
  toggleBtn.title = "切换原文/译文";
  toggleBtn.style.display = "none"; // Hidden until translation exists
  toggleBtn.innerHTML = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <path d="M7.5 21L3 16.5m0 0L7.5 12M3 16.5h13.5m0-9L21 12m0 0l-4.5 4.5M21 12H7.5"/>
    </svg>
  `;

  // Retranslate button
  const retranslateBtn = doc.createElement("button");
  retranslateBtn.className = "tool-btn retranslate-btn";
  retranslateBtn.title = "重新翻译";
  retranslateBtn.style.display = "none"; // Hidden until translation exists
  retranslateBtn.innerHTML = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <path d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/>
    </svg>
  `;

  // Progress bar
  const progressBar = doc.createElement("div");
  progressBar.className = "translation-progress";
  progressBar.style.cssText = `
    display: none;
    position: absolute;
    bottom: 0;
    left: 0;
    height: 3px;
    background: var(--accent-blue, #2196F3);
    transition: width 0.3s ease;
    z-index: 100;
  `;

  // Add buttons to header
  const toolGroup = doc.createElement("div");
  toolGroup.className = "tool-group";
  toolGroup.title = "AI翻译";
  toolGroup.appendChild(translateBtn);
  toolGroup.appendChild(toggleBtn);
  toolGroup.appendChild(retranslateBtn);

  header.appendChild(toolGroup);

  return { translateBtn, toggleBtn, retranslateBtn, progressBar };
}

/**
 * Show requirements dialog
 */
export function showRequirementsDialog(
  doc: Document,
  currentRequirements: string
): Promise<string | null> {
  return new Promise((resolve) => {
    const dialog = doc.createElement("div");
    dialog.className = "requirements-dialog";
    dialog.style.cssText = `
      position: fixed;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      background: rgba(0, 0, 0, 0.5);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 10000;
    `;

    dialog.innerHTML = `
      <div style="
        background: var(--material-toolbar, #fff);
        border-radius: 8px;
        padding: 20px;
        width: 90%;
        max-width: 500px;
        box-shadow: 0 4px 20px rgba(0,0,0,0.3);
      ">
        <h3 style="margin: 0 0 15px 0; color: var(--fill-primary, #333);">翻译要求</h3>
        <textarea id="requirementsInput" style="
          width: 100%;
          height: 150px;
          padding: 10px;
          border: 1px solid var(--fill-quinary, #ccc);
          border-radius: 4px;
          font-family: inherit;
          font-size: 14px;
          resize: vertical;
          box-sizing: border-box;
        " placeholder="请输入额外的翻译要求，如：&#10;- 使用更口语化的表达&#10;- 保留更多英文术语&#10;- 强调某些概念的翻译">${currentRequirements}</textarea>
        <div style="
          display: flex;
          justify-content: flex-end;
          gap: 10px;
          margin-top: 15px;
        ">
          <button id="cancelBtn" style="
            padding: 8px 16px;
            border: 1px solid var(--fill-quinary, #ccc);
            border-radius: 4px;
            background: var(--material-toolbar, #fff);
            cursor: pointer;
          ">取消</button>
          <button id="confirmBtn" style="
            padding: 8px 16px;
            border: none;
            border-radius: 4px;
            background: var(--accent-blue, #2196F3);
            color: white;
            cursor: pointer;
          ">确认翻译</button>
        </div>
      </div>
    `;

    doc.body.appendChild(dialog);

    const cancelBtn = doc.getElementById("cancelBtn")!;
    const confirmBtn = doc.getElementById("confirmBtn")!;
    const input = doc.getElementById("requirementsInput") as HTMLTextAreaElement;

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

/**
 * Main translation handler
 */
export async function handleTranslation(
  paperData: any,
  state: TranslationUIState,
  callbacks: {
    onProgress: (step: string, progress: number) => void;
    onSuccess: (translatedMarkdown: string) => void;
    onError: (error: string) => void;
    onToggle: (showOriginal: boolean) => void;
  }
): Promise<void> {
  // Check API configuration
  const config = getAIConfig();
  if (!config.apiKey) {
    callbacks.onError("请先在设置中配置AI翻译的API Key");
    return;
  }

  state.isTranslating = true;
  callbacks.onProgress("准备中...", 0);

  try {
    // Extract content list from paperData
    const contentList = paperData.blocks || [];

    // Extract translatable blocks
    const translatableBlocks = extractTranslatableBlocks(contentList);

    // Filter empty blocks
    const filteredBlocks = filterEmptyBlocks(translatableBlocks);

    if (filteredBlocks.length === 0) {
      callbacks.onError("没有找到需要翻译的内容");
      return;
    }

    // Check cache
    const contentHash = filteredBlocks.map((b) => b.content).join("");
    const cached = await getTranslationCache(
      contentHash,
      config.modelId,
      config.translationPrompt
    );

    if (cached && !state.customRequirements) {
      callbacks.onProgress("使用缓存", 100);
      state.translatedMarkdown = cached;
      callbacks.onSuccess(cached);
      return;
    }

    // Prepare paper info
    const paperInfo: PaperInfo = {
      title: paperData.title || "",
      abstract: "", // Could extract from first paragraph
      terminology: new Map(), // Could extract terminology
    };

    // Translate
    const result = await translateWithBlockPreservation(
      filteredBlocks,
      paperInfo,
      state.customRequirements,
      (step, current, total) => {
        const progress = Math.round((current / total) * 100);
        callbacks.onProgress(step, progress);
      }
    );

    if (result.success) {
      // Reconstruct content
      const translatedMarkdown = reconstructContent(
        filteredBlocks,
        result.translatedBlocks
      );

      // Save to cache
      await saveTranslationCache(
        contentHash,
        config.modelId,
        config.translationPrompt,
        translatedMarkdown
      );

      state.translatedMarkdown = translatedMarkdown;
      callbacks.onSuccess(translatedMarkdown);
    } else {
      callbacks.onError(result.error || "翻译失败");
    }
  } catch (error) {
    callbacks.onError(`翻译出错: ${(error as Error).message}`);
  } finally {
    state.isTranslating = false;
  }
}

/**
 * Update content display
 */
export function updateContentDisplay(
  doc: Document,
  contentBody: HTMLElement,
  originalHtml: string,
  translatedMarkdown: string | null,
  showOriginal: boolean
): void {
  if (!translatedMarkdown || showOriginal) {
    // Show original
    contentBody.innerHTML = originalHtml;
  } else {
    // Show translated (convert markdown to HTML)
    // Simple markdown to HTML conversion
    let html = translatedMarkdown
      .replace(/\n\n/g, "</p><p>")
      .replace(/\n/g, "<br>")
      .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
      .replace(/\*(.*?)\*/g, "<em>$1</em>")
      .replace(/`(.*?)`/g, "<code>$1</code>");

    // Wrap in paragraph if not already
    if (!html.startsWith("<")) {
      html = `<p>${html}</p>`;
    }

    contentBody.innerHTML = html;
  }
}
