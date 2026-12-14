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
import {
  BUILTIN_SYSTEM_RULES,
  DEFAULT_TRANSLATION_PROMPT,
  TRANSLATION_USER_PROMPT_FRAME,
} from "./ai-prompts";

export {
  BUILTIN_SYSTEM_RULES,
  DEFAULT_TRANSLATION_PROMPT,
  TRANSLATION_USER_PROMPT_FRAME,
};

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
  /** When false, no thinking/reasoning fields are sent (default). */
  thinkingEnabled: boolean;
  /**
   * Reasoning / thinking effort when `thinkingEnabled` is true.
   * `low` | `medium` | `high` | numeric budget (e.g. `8000`).
   */
  thinkingLevel: string;
}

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
    thinkingEnabled: !!getPref("aiThinkingEnabled"),
    thinkingLevel:
      String(getPref("aiThinkingLevel") || "medium").trim() || "medium",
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
  if (config.thinkingEnabled !== undefined)
    setPref("aiThinkingEnabled", config.thinkingEnabled);
  if (config.thinkingLevel !== undefined)
    setPref("aiThinkingLevel", config.thinkingLevel);
}

/**
 * Attach provider-agnostic reasoning / thinking fields to a chat-completions body.
 * - Named levels → `reasoning_effort` (OpenAI o-series & many proxies)
 * - Pure number → `thinking.budget_tokens` style (Claude/some gateways)
 * - `off` / empty → no change
 */
export function applyThinkingToChatBody(
  body: Record<string, unknown>,
  thinkingLevel?: string,
  thinkingEnabled?: boolean,
): void {
  // Master switch must be explicitly on; default is off (no thinking params).
  if (thinkingEnabled !== true) return;
  const level = String(thinkingLevel ?? "")
    .trim()
    .toLowerCase();
  if (!level || level === "off" || level === "none" || level === "disabled") {
    return;
  }
  if (/^\d+$/.test(level)) {
    const budget = parseInt(level, 10);
    if (budget > 0) {
      body.thinking = { type: "enabled", budget_tokens: budget };
    }
    return;
  }
  // low | medium | high | xhigh | minimal | …
  body.reasoning_effort = level;
}

/**
 * GET {baseUrl}/models — OpenAI-compatible model list.
 * Returns sorted unique model ids (empty array on failure).
 */
export async function fetchAIModelIds(
  baseUrl?: string,
  apiKey?: string,
): Promise<string[]> {
  const base = String(baseUrl || getPref("aiBaseUrl") || "")
    .replace(/\/$/, "")
    .trim();
  const key = String(apiKey ?? getPref("aiApiKey") ?? "").trim();
  if (!base) throw new Error("API Base URL 为空");
  if (!key) throw new Error("API Key 为空");

  const url = `${base}/models`;
  const resp = await Zotero.HTTP.request("GET", url, {
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
    },
    responseType: "json",
    timeout: 30000,
  });
  const data = resp.response as any;
  const raw: any[] = Array.isArray(data?.data)
    ? data.data
    : Array.isArray(data?.models)
      ? data.models
      : Array.isArray(data)
        ? data
        : [];

  const ids = new Set<string>();
  for (const m of raw) {
    if (typeof m === "string" && m.trim()) ids.add(m.trim());
    else if (m && typeof m === "object") {
      const id = m.id || m.name || m.model;
      if (typeof id === "string" && id.trim()) ids.add(id.trim());
    }
  }
  return Array.from(ids).sort((a, b) => a.localeCompare(b));
}
