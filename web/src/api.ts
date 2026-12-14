/**
 * Server API client for the PaperGo web app.
 *
 * Replaces the userscript's env.ts (GM storage / GM_xmlhttpRequest): everything
 * the app needs lives on the server now — MinerU orchestration, the AI key, and
 * the caches. The only browser-side storage left is none.
 */

import type { JobState, PaperMeta } from "../server/jobs";
import type {
  TranslationJobState,
  TranslationStartPayload,
} from "../server/translation";
import type { RepairRecord, RepairRequest } from "../server/repair";

export interface PapersResponse {
  papers: PaperMeta[];
  jobs: JobState[];
}

export interface ServerSettings {
  mineruToken: string;
  mineruTokenSet: boolean;
  mineruModelVersion: "vlm" | "pipeline";
  mineruLanguage: string;
  mineruOcr: boolean;
  mineruTable: boolean;
  mineruFormula: boolean;
  aiBaseUrl: string;
  aiApiKey: string;
  aiApiKeySet: boolean;
  aiModelId: string;
  aiMaxTokens: number;
  aiTemperature: number;
  aiReasoningEffort: "default" | "low" | "medium" | "high" | "xhigh" | "max";
  aiContextWindow: number;
  aiTranslationPrompt: string;
}

async function json<T>(res: Response): Promise<T> {
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok)
    throw new Error(body?.error || `HTTP ${res.status} ${text.slice(0, 120)}`);
  return body as T;
}

/**
 * API base. In the browser this is the page origin; tests (and future
 * sub-path deployments) can inject `globalThis.__PAPERGO_API_BASE__`.
 */
const API_BASE: string =
  (globalThis as any).__PAPERGO_API_BASE__ ||
  (typeof location !== "undefined" ? location.origin : "");

function apiUrl(path: string): string {
  return API_BASE ? `${API_BASE.replace(/\/$/, "")}${path}` : path;
}

/** Upload with real progress (XHR — fetch cannot report upload progress). */
export function uploadPdf(
  file: File,
  onProgress?: (pct: number) => void,
): Promise<{ id: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", apiUrl("/api/papers"));
    xhr.setRequestHeader("Content-Type", "application/pdf");
    xhr.setRequestHeader("X-Filename", encodeURIComponent(file.name));
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable)
        onProgress?.(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText));
        } catch {
          reject(new Error("服务器响应解析失败"));
        }
      } else {
        let msg = `HTTP ${xhr.status}`;
        try {
          msg = JSON.parse(xhr.responseText)?.error || msg;
        } catch {
          /* keep status */
        }
        reject(new Error(msg));
      }
    };
    xhr.onerror = () => reject(new Error("网络错误（上传失败）"));
    xhr.send(file);
  });
}

export async function listPapers(): Promise<PapersResponse> {
  return json<PapersResponse>(await fetch(apiUrl("/api/papers")));
}

export async function getJob(id: string): Promise<JobState> {
  return json<JobState>(await fetch(apiUrl(`/api/papers/${id}`)));
}

export async function deletePaper(id: string): Promise<void> {
  await json(await fetch(apiUrl(`/api/papers/${id}`), { method: "DELETE" }));
}

export async function downloadResultZip(id: string): Promise<ArrayBuffer> {
  const res = await fetch(apiUrl(`/api/papers/${id}/result.zip`));
  if (!res.ok) throw new Error(`结果下载失败：HTTP ${res.status}`);
  return res.arrayBuffer();
}

export async function getSettings(): Promise<ServerSettings> {
  return json<ServerSettings>(await fetch(apiUrl("/api/settings")));
}

export async function saveSettings(
  patch: Partial<ServerSettings>,
): Promise<ServerSettings> {
  return json<ServerSettings>(
    await fetch(apiUrl("/api/settings"), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }),
  );
}

/** Discover OpenAI-compatible models through the server (AI key stays there). */
export async function fetchModels(
  baseUrl: string,
  apiKey?: string,
): Promise<string[]> {
  const result = await json<{ models: string[] }>(
    await fetch(apiUrl("/api/models"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseUrl, apiKey }),
    }),
  );
  return result.models || [];
}

/* ---------------- translation ---------------- */

export async function getTranslation(id: string): Promise<any | null> {
  return json<any | null>(await fetch(apiUrl(`/api/papers/${id}/translation`)));
}

/** Start (or attach to) a durable server-side translation job. */
export async function startTranslation(
  id: string,
  payload: TranslationStartPayload,
): Promise<TranslationJobState> {
  return json<TranslationJobState>(
    await fetch(apiUrl(`/api/papers/${id}/translate`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
}

export async function getTranslationJob(
  id: string,
): Promise<TranslationJobState | null> {
  const res = await fetch(apiUrl(`/api/papers/${id}/translate`));
  if (res.status === 404) return null;
  return json<TranslationJobState>(res);
}

export async function getRepairs(id: string): Promise<RepairRecord[]> {
  return json<RepairRecord[]>(await fetch(apiUrl(`/api/papers/${id}/repairs`)));
}

export async function repairBlock(
  id: string,
  payload: RepairRequest,
): Promise<RepairRecord> {
  return json<RepairRecord>(
    await fetch(apiUrl(`/api/papers/${id}/repair`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
}

export async function saveTranslation(
  id: string,
  record: unknown,
): Promise<void> {
  await json(
    await fetch(apiUrl(`/api/papers/${id}/translation`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(record),
    }),
  );
}

/**
 * Stream a translation from the server SSE proxy. The server holds the AI key
 * and forwards the provider's SSE bytes verbatim; parsing happens here with the
 * shared block accumulator (userscript/src/translate.ts).
 */
export async function translateViaServer(
  body: { system: string; user: string; maxTokens?: number },
  onDelta: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(apiUrl("/api/translate"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    let msg = `HTTP ${res.status}`;
    try {
      msg = JSON.parse(text)?.error || msg;
    } catch {
      msg = text.slice(0, 200) || msg;
    }
    throw new Error(msg);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onDelta(decoder.decode(value, { stream: true }));
  }
}
