/**
 * Ported from build_data.py — converts MinerU output (content_list.json v1 +
 * layout.json) into a PAPER_DATA object for the viewer.
 *
 * This is a pure data-processing module: no file I/O, no directory scanning.
 * The caller provides the parsed JSON objects and path options.
 */

import { ensureFencedCodeBody, stripCodeFence } from "./code-lang";

// ---------- types ----------

export interface Block {
  id: number;
  type: string;
  page: number;
  bbox: number[];
  html: string;
}

export interface PAPERData {
  title: string;
  numPages: number;
  pageSizes: number[][];
  pdfPath: string;
  dataDir: string;
  blocks: Block[];
  mergePairs: number[][];
}

export interface BuildOptions {
  /** Local directory name for images etc. (used in img src relative paths). */
  dataDir: string;
  /** Local PDF path (URL-encoded by the caller). */
  pdfPath: string;
  /** Parsed block_list.json (optional; contains mergeConnections). */
  blockList?: any | null;
}

// ---------- helpers ----------

/** URL-encode a relative path, keeping '/' separators. */
function qpath(s: string): string {
  return encodeURIComponent(s).replace(/%2F/g, "/");
}

/**
 * Escape HTML entities.
 * @param quote If true, also escape " and ' (matches Python html.escape default).
 */
function escapeHtml(text: string, quote: boolean = false): string {
  let out = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  if (quote) {
    out = out.replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
  }
  return out;
}

/** Safe integer conversion, returning default on failure. */
function safeInt(v: any, defaultValue: number = 0): number {
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? defaultValue : n;
}

// ---------- text sanitization ----------

/** MinerU sometimes leaves raw underscores inside \text{...}; KaTeX rejects
 *  them even though they are meant as literal identifier characters. */
function escapeTextCommandUnderscores(math: string): string {
  return math.replace(
    /\\text\s*\{([^{}]*)\}/g,
    (_match, body: string) =>
      `\\text{${body.replace(/\\?_/g, (m) => (m === "\\_" ? m : "\\_"))}}`,
  );
}

/**
 * Escape HTML but preserve intended <sup>/<sub> tags and $...$ math (for KaTeX).
 * Uses a placeholder stash-and-restore strategy identical to the Python version.
 */
function sanitizeText(text: string | undefined | null): string {
  if (!text) return "";
  const placeholders: string[] = [];

  const stash = (s: string): string => {
    placeholders.push(s);
    return `\x00${placeholders.length - 1}\x00`;
  };

  // 1) protect escaped dollar signs \$ → literal $ (e.g. price "$31.00").
  //    Must happen BEFORE the $...$ math stash below, so \$ is not treated
  //    as a math delimiter by KaTeX. Stash as a placeholder so it survives
  //    HTML escaping and is restored as a literal $ (not math).
  text = text.replace(/\\\$/g, () => stash("$"));
  // 2) protect display math $$...$$ first (allow newlines)
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (m) =>
    stash(escapeTextCommandUnderscores(m)),
  );
  // 3) protect inline math $...$ (non-greedy, no nested $, no newlines)
  text = text.replace(/\$([^$\n]+?)\$/g, (m) =>
    stash(escapeTextCommandUnderscores(m)),
  );
  // 3) protect intended <sup>...</sup> and <sub>...</sub>
  text = text.replace(/<\/?su[bp]>/g, (m) => stash(m));
  // 4) remove Markdown escape backslashes that MinerU leaves in text fields
  //    (e.g. \_ → _, \* → *, \- → -, \` → `). These are Markdown escape
  //    sequences from full.md that leaked into content_list.json text fields.
  //    Only strip the backslash before common Markdown-special chars; leave
  //    other backslashes (e.g. LaTeX \frac) untouched since those are inside
  //    $...$ math already stashed above.
  //    Include list/punctuation escapes: - + . ! { } etc.
  text = text.replace(/\\([_`*#[\]()~|\\>\-+.!{}])/g, "$1");
  // 5) escape the rest (quote=false: only & < >)
  text = escapeHtml(text, false);
  // 6) restore placeholders
  // eslint-disable-next-line no-control-regex -- \x00 is an intentional sentinel
  text = text.replace(/\x00(\d+)\x00/g, (_m, idxStr: string) => {
    const idx = safeInt(idxStr, -1);
    if (idx >= 0 && idx < placeholders.length) return placeholders[idx];
    return "";
  });
  return text;
}

// ---------- caption / block rendering ----------

function captionHtml(caps: string[] | undefined | null): string {
  if (!caps || !caps.length) return "";
  return caps
    .map((c) => `<span class='cap-text'>${sanitizeText(c)}</span>`)
    .join("");
}

/**
 * Detect a markdown-style list item (MinerU often emits each bullet as its own
 * text block, e.g. "\\- item…" which becomes "- item…" after escape stripping).
 */
function matchListItem(text: string): {
  kind: "ul" | "ol";
  body: string;
  start?: number;
} | null {
  const t = String(text || "").trim();
  if (!t) return null;
  // Unordered: - * • – — －
  const ul = t.match(/^[-*•–—－]\s+(.+)$/s);
  if (ul) return { kind: "ul", body: ul[1].trim() };
  // Ordered: 1. item / 2) item
  const ol = t.match(/^(\d{1,3})[.)]\s+(.+)$/s);
  if (ol) {
    return { kind: "ol", body: ol[2].trim(), start: safeInt(ol[1], 1) };
  }
  return null;
}

function renderBlock(b: any, dataDir: string): string {
  const t: string | undefined = b.type;

  if (t === "text") {
    const level = safeInt(b.text_level, 0);
    const raw = String(b.text || "");
    // Strip md escapes before list detection so "\\- item" matches.
    const forList = raw.replace(/\\([_`*#[\]()~|\\>\-+.!{}])/g, "$1");
    const list = !level ? matchListItem(forList) : null;
    if (list) {
      const body = sanitizeText(list.body);
      if (list.kind === "ol") {
        const start =
          list.start && list.start !== 1 ? ` start='${list.start}'` : "";
        return `<ol class='md-list'${start}><li>${body}</li></ol>`;
      }
      return `<ul class='md-list'><li>${body}</li></ul>`;
    }
    const inner = sanitizeText(raw);
    if (level) {
      const clampedLevel = Math.max(1, Math.min(6, level));
      return `<h${clampedLevel}>${inner}</h${clampedLevel}>`;
    }
    return `<p>${inner}</p>`;
  }

  // Page chrome from MinerU — do not show in markdown panel.
  // (header / footer / page_number / page_header / page_footnote / aside_text)
  if (
    t === "header" ||
    t === "footer" ||
    t === "page_header" ||
    t === "page_footer" ||
    t === "page_number" ||
    t === "page_footnote" ||
    t === "aside_text"
  ) {
    return "";
  }
  if (t === "ref_text")
    return `<p class='ref-item'>${sanitizeText(b.text)}</p>`;

  if (t === "image" || t === "chart") {
    const src = qpath(`${dataDir}/${b.img_path || ""}`);
    const cap = captionHtml(b.image_caption || b.chart_caption);
    const foot = captionHtml(b.image_footnote || b.chart_footnote);
    return (
      `<figure class='fig'>` +
      `<div class='fig-media'><img src='${src}' loading='lazy' alt=''></div>` +
      `<figcaption>${cap}${foot}</figcaption></figure>`
    );
  }

  if (t === "table") {
    const body: string = b.table_body || "";
    const cap = captionHtml(b.table_caption);
    const foot = captionHtml(b.table_footnote);
    return (
      `<figure class='fig table-fig'>` +
      `<div class='table-wrap'>${body}</div>` +
      `<figcaption>${cap}${foot}</figcaption></figure>`
    );
  }

  if (t === "code") {
    const subType: string = b.sub_type || "";
    let body: string = b.code_body || "";

    // Algorithm blocks contain HTML with LaTeX ($...$) — render as formatted
    // text, not as a <pre><code> code block. KaTeX will render the math.
    if (subType === "algorithm") {
      const cap = captionHtml(b.code_caption);
      return (
        `<figure class='fig algorithm-fig'>` +
        `<div class='algorithm-body'>${body}</div>` +
        `<figcaption>${cap}</figcaption></figure>`
      );
    }

    // Normalize fence + detect language so highlight.js can color syntax.
    body = ensureFencedCodeBody(body);
    const stripped = stripCodeFence(body);
    const lang = stripped.lang;
    const codeText = escapeHtml(stripped.code, true).replace(/\s+$/, "");
    const cap = captionHtml(b.code_caption);
    const langCls = lang ? `language-${lang}` : "";
    return (
      `<figure class='fig code-fig'>` +
      `<pre><code class='${langCls}'>${codeText}</code></pre>` +
      `<figcaption>${cap}</figcaption></figure>`
    );
  }

  if (t === "equation") {
    // Display math: preserve the $$...$$ format for KaTeX
    const text = escapeTextCommandUnderscores(b.text || "");
    return `<div class="equation">${text}</div>`;
  }

  return "";
}

// ---------- merge pair detection ----------

/**
 * Detect paragraph merges using MinerU's own mergeConnections data.
 *
 * block_list.json contains a `mergeConnections` array that explicitly lists
 * which layout blocks were merged. Each entry has `blocks: ["page-idx", ...]`
 * referencing pdfData[page][idx] (layout-level para_blocks).
 *
 * We map those layout blocks to content_list entries by matching page_idx +
 * bbox, then return [[clIdxA, clIdxB], ...] pairs.
 *
 * Falls back to the lines_deleted heuristic if block_list.json is absent.
 */
function buildMergePairs(
  layout: any,
  contentList: any[],
  blockList?: any | null,
): number[][] {
  if (blockList?.mergeConnections && blockList?.pdfData) {
    return buildMergePairsFromConnections(layout, contentList, blockList);
  }
  return buildMergePairsFallback(layout, contentList);
}

function buildMergePairsFromConnections(
  layout: any,
  contentList: any[],
  blockList: any,
): number[][] {
  const pi: any[] = layout.pdf_info;
  const pd: any[] = blockList.pdfData;
  const mc: any[] = blockList.mergeConnections;

  function norm(bb: number[], ps: number[]): number[] {
    const [pw, ph] = ps;
    return [
      (bb[0] / pw) * 1000,
      (bb[1] / ph) * 1000,
      (bb[2] / pw) * 1000,
      (bb[3] / ph) * 1000,
    ];
  }

  function findClIdx(page: number, bboxPdf: number[]): number | null {
    const ps: number[] = page < pi.length ? pi[page].page_size : [612, 792];
    const target = norm(bboxPdf, ps);
    for (let idx = 0; idx < contentList.length; idx++) {
      const cb = contentList[idx];
      if (safeInt(cb.page_idx, 0) !== page) continue;
      const cbb: number[] = cb.bbox || [0, 0, 0, 0];
      if (
        Math.abs(cbb[0] - target[0]) < 14 &&
        Math.abs(cbb[1] - target[1]) < 14
      ) {
        return idx;
      }
    }
    return null;
  }

  const pairs: number[][] = [];
  for (const c of mc) {
    const blocks: string[] = c.blocks || [];
    if (blocks.length < 2) continue;
    const clIds: number[] = [];
    for (const bk of blocks) {
      const parts = bk.split("-");
      if (parts.length !== 2) continue;
      const pidx = safeInt(parts[0], -1);
      const bidx = safeInt(parts[1], -1);
      if (pidx < 0 || pidx >= pd.length || bidx < 0 || bidx >= pd[pidx].length)
        continue;
      const pdb = pd[pidx][bidx];
      const bbox: number[] = pdb.bbox || [0, 0, 0, 0];
      const ci = findClIdx(pidx, bbox);
      if (ci !== null) {
        clIds.push(ci);
      } else {
        // Fragment not in content_list — create a synthetic entry so
        // the viewer can still render a PDF box for this region.
        const synthIdx = contentList.length;
        contentList.push({
          page_idx: pidx,
          type: "text",
          text: "",
          bbox: norm(bbox, pi[pidx]?.page_size || [612, 792]),
          text_level: 0,
        });
        clIds.push(synthIdx);
      }
    }
    for (let x = 0; x < clIds.length; x++) {
      for (let y = x + 1; y < clIds.length; y++) {
        if (clIds[x] !== clIds[y]) pairs.push([clIds[x], clIds[y]]);
      }
    }
  }
  return pairs;
}

function buildMergePairsFallback(layout: any, contentList: any[]): number[][] {
  const pi: any[] = layout.pdf_info;

  // MinerU type classification (from para_block_utils.py)
  const BARRIER = new Set([
    "title",
    "doc_title",
    "paragraph_title",
    "interline_equation",
    "list",
  ]);
  const TRANSPARENT = new Set(["image", "table", "chart", "code"]);

  // Build flat ordered list of all para_blocks across all pages
  const ordered: [number, number, any][] = [];
  for (let pidx = 0; pidx < pi.length; pidx++) {
    const pbs: any[] = pi[pidx].para_blocks || [];
    for (let bidx = 0; bidx < pbs.length; bidx++) {
      ordered.push([pidx, bidx, pbs[bidx]]);
    }
  }

  function norm(bb: number[], ps: number[]): number[] {
    const [pw, ph] = ps;
    return [
      (bb[0] / pw) * 1000,
      (bb[1] / ph) * 1000,
      (bb[2] / pw) * 1000,
      (bb[3] / ph) * 1000,
    ];
  }

  function findClIdx(page: number, bboxNorm: number[]): number | null {
    for (let idx = 0; idx < contentList.length; idx++) {
      const cb = contentList[idx];
      if (safeInt(cb.page_idx, 0) !== page) continue;
      const cbb: number[] = cb.bbox || [0, 0, 0, 0];
      if (
        Math.abs(cbb[0] - bboxNorm[0]) < 14 &&
        Math.abs(cbb[1] - bboxNorm[1]) < 14
      ) {
        return idx;
      }
    }
    return null;
  }

  const pairs: number[][] = [];

  for (let ci = 0; ci < ordered.length; ci++) {
    const [pidx, _bidx, pb] = ordered[ci];
    if (!pb.lines_deleted) continue;

    // Search backwards for the previous non-deleted text block
    // (replicates MinerU's _find_previous_text_block logic)
    let owner: [number, any] | null = null;
    for (let pi2 = ci - 1; pi2 >= 0; pi2--) {
      const [pp, _pb2, blk] = ordered[pi2];
      const bt: string = blk.type || "";
      if (BARRIER.has(bt)) break;
      if (bt !== "text") {
        if (!TRANSPARENT.has(bt)) break;
        continue;
      }
      if (blk.lines_deleted) continue;
      owner = [pp, blk];
      break;
    }

    if (!owner) continue;
    const [ownerPidx, ownerBlk] = owner;
    const ps: number[] = pi[pidx].page_size;
    const fragCi = findClIdx(pidx, norm(pb.bbox, ps));
    const ops: number[] = pi[ownerPidx].page_size;
    const ownerCi = findClIdx(ownerPidx, norm(ownerBlk.bbox, ops));
    if (fragCi !== null && ownerCi !== null && fragCi !== ownerCi) {
      pairs.push([fragCi, ownerCi]);
    }
  }

  return pairs;
}

// ---------- main builder ----------

/**
 * Build a PAPER_DATA object from parsed MinerU JSON.
 *
 * @param contentList  parsed content_list.json (v1)
 * @param layout       parsed layout.json
 * @param opts         paths (pdfPath is pre-URL-encoded by caller)
 */
export function buildPaperData(
  contentList: any[],
  layout: any,
  opts: BuildOptions,
): PAPERData {
  const pdfInfo: any[] = layout.pdf_info;
  const pageSizes: number[][] = pdfInfo.map((p) => p.page_size);
  const numPages = pageSizes.length;
  const mergePairs = buildMergePairs(layout, contentList, opts.blockList);

  const blocks: Block[] = [];
  let title = "";

  for (let i = 0; i < contentList.length; i++) {
    const b = contentList[i];
    const htmlStr = renderBlock(b, opts.dataDir);
    if (!htmlStr) continue;

    const page = safeInt(b.page_idx, 0);
    let dispType: string = b.type || "text";
    if (dispType === "text" && safeInt(b.text_level, 0) > 0) {
      dispType = "title";
    }
    if (b.type === "text" && safeInt(b.text_level, 0) === 1 && !title) {
      title = b.text || "";
    }

    blocks.push({
      id: i,
      type: dispType,
      page,
      bbox: b.bbox || [0, 0, 0, 0],
      html: htmlStr,
    });
  }

  return {
    title,
    numPages,
    pageSizes,
    pdfPath: opts.pdfPath,
    dataDir: opts.dataDir,
    blocks,
    mergePairs,
  };
}
