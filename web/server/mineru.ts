/**
 * MinerU cloud API client (https://mineru.net/api/v4) — server-side port.
 *
 * Logic is a 1:1 port of userscript/src/mineru.ts; only the transport changes:
 * plain fetch instead of GM_xmlhttpRequest. A server has no CORS problem, so
 * the userscript's sandbox dance (and its CDN restrictions) disappears here.
 *
 * File mode is the only mode the web service needs — the PDF arrives as an
 * upload, not as a public URL MinerU could fetch itself.
 */

import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

const API_BASE = process.env.MINERU_API_BASE || "https://mineru.net/api/v4";

export interface MinerUOptions {
  token: string;
  modelVersion: string;
  language: string;
  isOcr: boolean;
  enableTable: boolean;
  enableFormula: boolean;
  pageRanges?: string;
}

export interface MinerUProgress {
  (
    phase: string,
    detail?: { done?: number; total?: number; pct?: number },
  ): void;
}

interface TaskState {
  state: string;
  full_zip_url?: string;
  err_msg?: string;
  extract_progress?: { extracted_pages?: number; total_pages?: number };
}

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

async function apiJson<T>(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: authHeaders(token),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Gateway/WAF HTML error page — fall through to the status-based message.
  }
  if (!res.ok) {
    const msg = parsed?.msg || parsed?.message || text.slice(0, 200);
    throw new Error(
      `MinerU ${method} ${path} → HTTP ${res.status}: ${msg || "未知错误"}`,
    );
  }
  // MinerU wraps payloads in { code, msg, data }; code 0 means success.
  if (parsed && typeof parsed.code === "number" && parsed.code !== 0) {
    throw new Error(parsed.msg || `MinerU 返回错误码 ${parsed.code}`);
  }
  return (parsed?.data ?? parsed) as T;
}

export const sleep = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms));

/** POST /file-urls/batch + PUT bytes → batch_id. */
export async function submitFileTask(
  filePath: string,
  fileName: string,
  opts: MinerUOptions,
  onProgress?: MinerUProgress,
): Promise<string> {
  const data = await apiJson<{ batch_id: string; file_urls: string[] }>(
    "POST",
    "/file-urls/batch",
    opts.token,
    {
      files: [
        {
          name: fileName,
          is_ocr: !!opts.isOcr,
          data_id: fileName.slice(0, 120),
          ...(opts.pageRanges ? { page_ranges: opts.pageRanges } : {}),
        },
      ],
      model_version: opts.modelVersion || "vlm",
      language: opts.language || "ch",
      enable_formula: opts.enableFormula !== false,
      enable_table: opts.enableTable !== false,
    },
  );
  const uploadUrl = data?.file_urls?.[0];
  if (!data?.batch_id || !uploadUrl) throw new Error("MinerU 未返回上传地址");

  onProgress?.("上传 PDF", { pct: 0 });
  // undici accepts a Node Readable plus duplex:"half", but the DOM typings do
  // not describe that combination.
  const init = {
    method: "PUT",
    // No headers at all: any extra header breaks the pre-signed signature.
    body: createReadStream(filePath),
    duplex: "half",
  } as unknown as RequestInit;
  const put = await fetch(uploadUrl, init);
  if (!put.ok) {
    throw new Error(`上传失败：HTTP ${put.status} ${put.statusText}`);
  }
  return data.batch_id;
}

/** GET /extract-results/batch/{id} until the first file is done. */
export async function pollBatchTask(
  batchId: string,
  opts: Pick<MinerUOptions, "token">,
  onProgress?: MinerUProgress,
): Promise<string> {
  const started = Date.now();
  for (;;) {
    await sleep(3000);
    const data = await apiJson<{ extract_result: TaskState[] }>(
      "GET",
      `/extract-results/batch/${encodeURIComponent(batchId)}`,
      opts.token,
    );
    const first = data?.extract_result?.[0];
    if (first?.state === "done" && first.full_zip_url)
      return first.full_zip_url;
    if (first?.state === "failed")
      throw new Error(first.err_msg || "MinerU 解析失败");
    const p = first?.extract_progress;
    onProgress?.("解析中", {
      done: p?.extracted_pages,
      total: p?.total_pages,
      pct: p?.total_pages
        ? Math.round(((p.extracted_pages || 0) / p.total_pages) * 100)
        : undefined,
    });
    if (Date.now() - started > 30 * 60_000)
      throw new Error("MinerU 解析超时（30 分钟）");
  }
}

/** Stream the result ZIP to disk (progress from content-length). */
export async function downloadZip(
  zipUrl: string,
  destPath: string,
  onProgress?: MinerUProgress,
): Promise<number> {
  const res = await fetch(zipUrl);
  if (!res.ok || !res.body) throw new Error(`下载结果失败：HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length") || 0);
  let loaded = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      loaded += chunk.length;
      onProgress?.("下载结果", {
        done: loaded,
        total,
        pct: total ? Math.round((loaded / total) * 100) : undefined,
      });
      cb(null, chunk);
    },
  });
  await pipeline(res.body, counter, createWriteStream(destPath));
  return loaded;
}
