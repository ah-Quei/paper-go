/**
 * PAPER_DATA assembly for the browser build.
 *
 * Reuses the plugin's block renderer verbatim (`src/modules/build-data.ts`) so
 * the HTML/KaTeX/table/code output is byte-identical to what Zotero shows. The
 * only browser-specific work is turning MinerU's `images/*.jpg` entries into
 * blob: URLs, since a userscript has no privileged filesystem access.
 */

import { buildPaperData, type PAPERData } from "../../src/modules/build-data";
import { readZip, findEntry, decodeJson, type ZipEntries } from "./zip";

export type PaperBlock = PAPERData["blocks"][number];
export type PaperData = PAPERData & {
  /** blob: URLs keyed by "images/<name>". */
  imageUrls?: Record<string, string>;
  pdfWorkerUrl?: string;
};

export interface AssembledPaper {
  data: PaperData;
  pdfBytes: ArrayBuffer;
  imageCount: number;
  rawFileNames: string[];
}

function mimeFor(name: string): string {
  const n = name.toLowerCase();
  if (n.endsWith(".png")) return "image/png";
  if (n.endsWith(".gif")) return "image/gif";
  if (n.endsWith(".webp")) return "image/webp";
  if (n.endsWith(".svg")) return "image/svg+xml";
  return "image/jpeg";
}

/**
 * Register every image in the archive as a blob: URL and rewrite the block HTML
 * to point at them. build-data emits `src='<dataDir>/images/<file>'`, and the
 * dataDir is ours to choose, so we pass "" and match on the `images/` prefix.
 */
function rewriteImages(data: PaperData, entries: ZipEntries): number {
  const urls: Record<string, string> = {};
  for (const [name, bytes] of entries) {
    if (!name.startsWith("images/") && !name.includes("/images/")) continue;
    const base = name.slice(name.lastIndexOf("images/"));
    const blob = new Blob([bytes as BlobPart], { type: mimeFor(base) });
    urls[base] = URL.createObjectURL(blob);
  }
  data.imageUrls = urls;

  let replaced = 0;
  for (const b of data.blocks) {
    if (!b.html.includes("<img")) continue;
    b.html = b.html.replace(/src='([^']*)'/g, (whole, src: string) => {
      const normalized = String(src).replace(/\\/g, "/");
      const idx = normalized.lastIndexOf("images/");
      if (idx < 0) return whole;
      const key = normalized.slice(idx);
      const url = urls[key];
      if (!url) return whole;
      replaced++;
      return `src='${url}'`;
    });
  }
  return replaced;
}

export async function assemblePaper(
  zipBytes: ArrayBuffer,
  opts: { pdfWorkerUrl?: string } = {},
): Promise<AssembledPaper> {
  const entries = await readZip(zipBytes);

  const contentEntry = findEntry(
    entries,
    (n) => n.endsWith("_content_list.json") || n === "content_list.json",
  );
  if (!contentEntry) throw new Error("结果包里没有 content_list.json");
  const layoutEntry = findEntry(entries, (n) => n.endsWith("layout.json"));
  if (!layoutEntry) throw new Error("结果包里没有 layout.json（bbox 数据）");

  const contentList = decodeJson<any[]>(contentEntry.data);
  const layout = decodeJson<any>(layoutEntry.data);

  // block_list.json carries MinerU's authoritative mergeConnections; optional.
  const blockListEntry = findEntry(entries, (n) =>
    n.endsWith("block_list.json"),
  );
  const blockList = blockListEntry
    ? decodeJson<any>(blockListEntry.data)
    : null;

  const pdfEntry = findEntry(
    entries,
    (n) => n.endsWith("_origin.pdf") || n.endsWith(".pdf"),
  );
  const pdfBytes = pdfEntry
    ? (pdfEntry.data.slice().buffer as ArrayBuffer)
    : new ArrayBuffer(0);

  // dataDir "" → build-data emits src='images/<file>' which rewriteImages maps
  // onto the blob: URLs registered above.
  const data = buildPaperData(contentList, layout, {
    dataDir: "",
    pdfPath: "",
    blockList,
  }) as PaperData;
  data.pdfWorkerUrl = opts.pdfWorkerUrl;

  const imageCount = rewriteImages(data, entries);

  return {
    data,
    pdfBytes,
    imageCount,
    rawFileNames: [...entries.keys()],
  };
}
