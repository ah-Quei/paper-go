/**
 * Settings for the userscript: MinerU token + optional AI config.
 *
 * Stored through GM_setValue when available (survives across sites and is not
 * visible to page scripts), falling back to localStorage in the demo harness.
 * The prompt text itself is imported, not duplicated — see ai-prompts.ts, the
 * same module the Zotero plugin re-exports.
 */

import { storeGet, storeSet } from "./env";
import { DEFAULT_TRANSLATION_PROMPT } from "../../src/modules/ai-prompts";

export interface Settings {
  mineruToken: string;
  modelVersion: "vlm" | "pipeline";
  language: string;
  isOcr: boolean;
  enableTable: boolean;
  enableFormula: boolean;
  pageRanges: string;

  aiBaseUrl: string;
  aiApiKey: string;
  aiModelId: string;
  aiMaxTokens: number;
  aiTemperature: number;
  aiTranslationPrompt: string;

  /** Open the reader automatically when the tab itself is a PDF. */
  autoOpen: boolean;
}

const DEFAULTS: Settings = {
  mineruToken: "",
  modelVersion: "vlm",
  language: "ch",
  isOcr: false,
  enableTable: true,
  enableFormula: true,
  pageRanges: "",

  aiBaseUrl: "https://api.openai.com/v1",
  aiApiKey: "",
  aiModelId: "gpt-4o",
  aiMaxTokens: 16384,
  aiTemperature: 0.3,
  aiTranslationPrompt: DEFAULT_TRANSLATION_PROMPT,

  autoOpen: true,
};

let cache: Settings | null = null;

export function getSettings(): Settings {
  if (!cache)
    cache = { ...DEFAULTS, ...storeGet<Partial<Settings>>("settings", {}) };
  return cache;
}

export function saveSettings(patch: Partial<Settings>): Settings {
  cache = { ...getSettings(), ...patch };
  storeSet("settings", cache);
  return cache;
}

/** Per-browser translation cache, keyed by paper hash + model + prompt hash. */
export function loadTranslationCache(key: string): any | null {
  return storeGet<any>(`tcache:${key}`, null);
}

export function saveTranslationCache(key: string, value: unknown): void {
  storeSet(`tcache:${key}`, value);
}
