/**
 * MinerU cloud API client (https://mineru.net/api/v4).
 *
 * Flow for a local PDF:
 *   1. POST /file-urls/batch  → pre-signed upload URL + batch_id
 *   2. PUT binary to the upload URL (no extra headers — signature requirement)
 *   3. poll GET /extract-results/batch/{batch_id} → full_zip_url
 */

import { getPref } from "../utils/prefs";

const API_BASE = "https://mineru.net/api/v4";

export interface ExtractOptions {
  modelVersion?: string;
  enableTable?: boolean;
  enableFormula?: boolean;
  isOcr?: boolean;
  language?: string;
  pageRanges?: string;
}

export function getToken(): string {
  const key = getPref("apiKey");
  if (!key) {
    throw new Error("No MinerU API key configured");
  }
  return key;
}

/** Request a pre-signed upload URL, then PUT the PDF binary. Returns batch_id. */
export async function uploadPdf(
  pdfPath: string,
  opts: ExtractOptions,
): Promise<string> {
  const token = getToken();
  const fileName = PathUtils.filename(pdfPath);

  const res = await Zotero.HTTP.request("POST", `${API_BASE}/file-urls/batch`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      // Per-file options go inside files[] (API doc: file.is_ocr,
      // file.page_ranges, file.data_id). Top-level fields are defaults
      // shared across all files in the batch.
      files: [
        {
          name: fileName,
          is_ocr: opts.isOcr ?? false,
          data_id: fileName,
          ...(opts.pageRanges ? { page_ranges: opts.pageRanges } : {}),
        },
      ],
      model_version: opts.modelVersion || "vlm",
      // language: default "ch" covers Chinese + English.
      language: opts.language || "ch",
      // Formula recognition (default true). For VLM, only affects inline
      // formulas.
      enable_formula: opts.enableFormula ?? true,
      // Table recognition (default true). When off, tables are captured as
      // images instead of parsed to HTML.
      enable_table: opts.enableTable ?? true,
    }),
    responseType: "json",
  });

  const data = (res.response as any).data;
  const batchId: string = data.batch_id;
  const uploadUrl: string = data.file_urls[0];

  // Upload binary via fetch (not Zotero.HTTP.request, which auto-adds
  // Content-Type: application/x-www-form-urlencoded — that breaks the OSS
  // pre-signed signature and returns 403). fetch with no headers sends a
  // clean PUT with just the raw body.
  const bytes = await IOUtils.read(pdfPath);
  // Convert Uint8Array to a fresh ArrayBuffer (fetch's BodyInit type needs it;
  // sharing the Uint8Array's underlying buffer can cause type/runtime issues).
  const ab = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(ab).set(bytes);
  const putRes = await fetch(uploadUrl, {
    method: "PUT",
    body: ab,
    // No headers — any extra header mismatches the S3 signature.
  });
  if (!putRes.ok) {
    throw new Error(
      `Upload failed: HTTP ${putRes.status} ${putRes.statusText}`,
    );
  }

  return batchId;
}

/** Poll the batch result until the first file is done; returns full_zip_url. */
export async function pollBatchResult(batchId: string): Promise<string> {
  const token = getToken();
  while (true) {
    await Zotero.Promise.delay(3000);
    const res = await Zotero.HTTP.request(
      "GET",
      `${API_BASE}/extract-results/batch/${batchId}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        responseType: "json",
      },
    );
    const result = (res.response as any).data.extract_result[0];
    if (result.state === "done") return result.full_zip_url;
    if (result.state === "failed") {
      throw new Error(result.err_msg || "MinerU parse failed");
    }
    // pending / running / converting → keep polling
  }
}

/** Full flow: upload + poll → full_zip_url. */
export async function extractPdf(
  pdfPath: string,
  opts: ExtractOptions = {},
): Promise<string> {
  const batchId = await uploadPdf(pdfPath, opts);
  return pollBatchResult(batchId);
}
