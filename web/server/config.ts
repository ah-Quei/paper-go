/**
 * Server configuration — web/config.json.
 *
 * The MinerU token and the AI key live here (server-side only): the browser
 * never sees them. Secrets are returned masked by GET /api/settings, and a
 * blank value in a PUT means "keep the stored one", so the settings UI can
 * round-trip without ever handling raw keys.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DEFAULT_TRANSLATION_PROMPT } from "../../src/modules/ai-prompts";

export interface ServerConfig {
  /* MinerU cloud (https://mineru.net) */
  mineruToken: string;
  mineruModelVersion: "vlm" | "pipeline";
  mineruLanguage: string;
  mineruOcr: boolean;
  mineruTable: boolean;
  mineruFormula: boolean;

  /* AI translation (OpenAI-compatible chat completions) */
  aiBaseUrl: string;
  aiApiKey: string;
  aiModelId: string;
  aiMaxTokens: number;
  aiTemperature: number;
  aiReasoningEffort: "default" | "low" | "medium" | "high" | "xhigh" | "max";
  aiContextWindow: number;
  aiTranslationPrompt: string;
}

const DEFAULTS: ServerConfig = {
  mineruToken: "",
  mineruModelVersion: "vlm",
  mineruLanguage: "ch",
  mineruOcr: false,
  mineruTable: true,
  mineruFormula: true,

  // DeepSeek is the default: cheap, and one of the few providers whose API
  // answers browser preflight (see docs/userscript-feasibility.md §2.3).
  aiBaseUrl: "https://api.deepseek.com/v1",
  aiApiKey: "",
  aiModelId: "deepseek-chat",
  aiMaxTokens: 16384,
  aiTemperature: 0.3,
  aiReasoningEffort: "default",
  aiContextWindow: 0,
  aiTranslationPrompt: DEFAULT_TRANSLATION_PROMPT,
};

/** Fields a PUT may touch. Blank secrets are ignored (see file header). */
export type ConfigPatch = Partial<ServerConfig>;

let configPath = "";
let cache: ServerConfig = { ...DEFAULTS };

export function initConfig(path: string): void {
  configPath = path;
}

export async function loadConfig(): Promise<ServerConfig> {
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw);
    cache = { ...DEFAULTS, ...parsed };
  } catch {
    // Missing or broken file: defaults are fine, nothing is written yet.
    cache = { ...DEFAULTS };
  }
  return cache;
}

export function getConfig(): ServerConfig {
  return cache;
}

export async function saveConfig(patch: ConfigPatch): Promise<ServerConfig> {
  const next: ServerConfig = { ...cache };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    // Blank secret = "unchanged"; everything else overwrites.
    if (
      (key === "mineruToken" || key === "aiApiKey") &&
      String(value).trim() === ""
    )
      continue;
    (next as unknown as Record<string, unknown>)[key] = value;
  }
  cache = next;
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
  return cache;
}

function mask(secret: string): string {
  const s = String(secret || "");
  if (!s) return "";
  return s.length <= 4 ? "****" : `****${s.slice(-4)}`;
}

/** Safe for the browser: booleans/numbers as-is, secrets masked. */
export function publicConfig(): Omit<
  ServerConfig,
  "mineruToken" | "aiApiKey"
> & {
  mineruToken: string;
  aiApiKey: string;
  mineruTokenSet: boolean;
  aiApiKeySet: boolean;
} {
  const c = cache;
  return {
    mineruModelVersion: c.mineruModelVersion,
    mineruLanguage: c.mineruLanguage,
    mineruOcr: c.mineruOcr,
    mineruTable: c.mineruTable,
    mineruFormula: c.mineruFormula,
    aiBaseUrl: c.aiBaseUrl,
    aiModelId: c.aiModelId,
    aiMaxTokens: c.aiMaxTokens,
    aiTemperature: c.aiTemperature,
    aiReasoningEffort: c.aiReasoningEffort,
    aiContextWindow: c.aiContextWindow,
    aiTranslationPrompt: c.aiTranslationPrompt,
    mineruToken: mask(c.mineruToken),
    aiApiKey: mask(c.aiApiKey),
    mineruTokenSet: !!c.mineruToken,
    aiApiKeySet: !!c.aiApiKey,
  };
}
