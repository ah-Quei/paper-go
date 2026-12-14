/**
 * MinerU cloud API client (https://mineru.net/api/v4) for the browser sandbox.
 *
 * Two entry points, mirroring the Zotero plugin's `mineru-client.ts`:
 *
 *   URL mode    POST /extract/task          { url, model_version, ... }
 *               GET  /extract/task/{id}     → data.full_zip_url
 *
 *   File mode   POST /file-urls/batch       → batch_id + pre-signed PUT URLs
 *               PUT  <pre-signed URL>       (no headers — S3 signature)
 *               GET  /extract-results/batch/{batch_id} → full_zip_url
 *
 * The difference from the plugin is transport: every request here goes through
 * GM_xmlhttpRequest, because mineru.net only sends CORS headers for its own
 * origin (`Invalid CORS request` for anyone else) and the result ZIP is served
 * from a CDN with the same restriction.
 */

import { xhr } from "./env";

const API_BASE = "https://mineru.net/api/v4";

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
  timeoutMs = 120_000,
): Promise<T> {
  const res = await xhr({
    method,
    url: `${API_BASE}${path}`,
    headers: authHeaders(token),
    body: body === undefined ? undefined : JSON.stringify(body),
    responseType: "text",
    timeoutMs,
  });
  let parsed: any = null;
  try {
    parsed = JSON.parse(res.responseText || "null");
  } catch {
    // Non-JSON error page (gateway timeout, WAF block) — keep parsed = null and
    // let the HTTP status / raw body decide the error message below.
  }
  if (res.status < 200 || res.status >= 300) {
    const msg =
      parsed?.msg || parsed?.message || res.responseText?.slice(0, 200);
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

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** POST /extract/task — MinerU downloads the PDF itself. */
export async function submitUrlTask(
  url: string,
  opts: MinerUOptions,
): Promise<string> {
  const data = await apiJson<{ task_id: string }>(
    "POST",
    "/extract/task",
    opts.token,
    {
      url,
      model_version: opts.modelVersion || "vlm",
      language: opts.language || "ch",
      is_ocr: !!opts.isOcr,
      enable_table: opts.enableTable !== false,
      enable_formula: opts.enableFormula !== false,
      ...(opts.pageRanges ? { page_ranges: opts.pageRanges } : {}),
    },
  );
  if (!data?.task_id) throw new Error("MinerU 未返回 task_id");
  return data.task_id;
}

/** GET /extract/task/{id} until done → full_zip_url. */
export async function pollUrlTask(
  taskId: string,
  opts: Pick<MinerUOptions, "token">,
  onProgress?: MinerUProgress,
): Promise<string> {
  const started = Date.now();
  for (;;) {
    await sleep(3000);
    const data = await apiJson<TaskState>(
      "GET",
      `/extract/task/${encodeURIComponent(taskId)}`,
      opts.token,
    );
    if (data.state === "done" && data.full_zip_url) return data.full_zip_url;
    if (data.state === "failed") {
      throw new Error(data.err_msg || "MinerU 解析失败");
    }
    const p = data.extract_progress;
    onProgress?.("解析中", {
      done: p?.extracted_pages,
      total: p?.total_pages,
      pct: p?.total_pages
        ? Math.round(((p.extracted_pages || 0) / p.total_pages) * 100)
        : undefined,
    });
    if (Date.now() - started > 30 * 60_000) {
      throw new Error("MinerU 解析超时（30 分钟）");
    }
  }
}

/** POST /file-urls/batch + PUT bytes — for PDFs only the browser can read. */
export async function submitFileTask(
  file: Blob,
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
  const put = await xhr({
    method: "PUT",
    // No headers at all: any extra header breaks the pre-signed signature.
    url: uploadUrl,
    body: file,
    responseType: "text",
    timeoutMs: 10 * 60_000,
    onProgress: (loaded, total) =>
      onProgress?.("上传 PDF", {
        done: loaded,
        total,
        pct: total ? Math.round((loaded / total) * 100) : undefined,
      }),
  });
  if (put.status < 200 || put.status >= 300) {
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
    if (first?.state === "failed") {
      throw new Error(first.err_msg || "MinerU 解析失败");
    }
    onProgress?.("解析中", {
      pct: first?.extract_progress ? undefined : undefined,
    });
    if (Date.now() - started > 30 * 60_000) {
      throw new Error("MinerU 解析超时（30 分钟）");
    }
  }
}

/** Download the result ZIP bytes (CDN has no CORS for third-party origins). */
export async function downloadZip(
  zipUrl: string,
  onProgress?: MinerUProgress,
): Promise<ArrayBuffer> {
  const res = await xhr({
    method: "GET",
    url: zipUrl,
    responseType: "arraybuffer",
    timeoutMs: 10 * 60_000,
    onProgress: (loaded, total) =>
      onProgress?.("下载结果", {
        done: loaded,
        total,
        pct: total ? Math.round((loaded / total) * 100) : undefined,
      }),
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`下载结果失败：HTTP ${res.status}`);
  }
  return res.response as ArrayBuffer;
}
