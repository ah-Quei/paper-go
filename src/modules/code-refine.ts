/**
 * Post-MinerU code-block refinement + full artifact sync.
 *
 * After MinerU finishes, OCR code blocks are often broken (indent, line
 * numbers, tables mislabeled as code). When an AI API key is set we clean /
 * reclassify those blocks, then write the result back so the cache looks as
 * if MinerU had produced the cleaned data:
 *
 *   - *_content_list.json      (v1, primary for the plugin)
 *   - *_content_list_v2.json   (per-page structure, when present)
 *   - full.md                  (regenerated from refined v1 list)
 *   - layout.json              (type field when code → table)
 *
 * Raw MinerU files are snapshotted once under `.mineru_orig/` so each refine
 * always starts from the true original dump (not already-cleaned text).
 *
 * Policy: every extract-pipeline run with an AI key → always call the model.
 * No "already refined, skip" short-circuit. No key → leave MinerU output as-is.
 *
 * Only invoked from the extract pipeline — not on reader open.
 */

import { applyThinkingToChatBody, getAIConfig } from "./ai-settings";
import { ensureFencedCodeBody, normalizeLangId } from "./code-lang";

const ORIG_DIR = ".mineru_orig";

export interface CodeRefineProgress {
  (message: string, progress?: number): void;
}

export interface CodeRefineResult {
  contentList: any[];
  changed: number;
  total: number;
  skipped: boolean;
  reason?: string;
  /** True when disk artifacts were rewritten to match. */
  synced?: boolean;
}

interface CodeCandidate {
  index: number;
  subType: string;
  caption: string;
  body: string;
  page: number;
  bbox: number[];
}

interface RefinePatch {
  index: number;
  kind: "code" | "table" | "keep";
  code_body?: string;
  table_body?: string;
  lang?: string;
}

// ---------- filesystem helpers ----------

async function listFiles(dir: string): Promise<string[]> {
  let kids: string[];
  try {
    kids = await IOUtils.getChildren(dir);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const k of kids) {
    let isDir = false;
    try {
      isDir = await IOUtils.hasChildren(k);
    } catch {
      /* file */
    }
    if (isDir) files.push(...(await listFiles(k)));
    else files.push(k);
  }
  return files;
}

function isUnderOrig(path: string): boolean {
  // Never call PathUtils.filename on a bare relative name — it can throw in Gecko.
  return (
    path.includes(`/${ORIG_DIR}/`) ||
    path.includes(`\\${ORIG_DIR}\\`) ||
    path.endsWith(`/${ORIG_DIR}`) ||
    path.endsWith(`\\${ORIG_DIR}`)
  );
}

async function findFilesEnding(
  cacheDir: string,
  suffix: string,
): Promise<string[]> {
  const all = await listFiles(cacheDir);
  return all.filter((f) => f.endsWith(suffix) && !isUnderOrig(f));
}

function errText(e: any): string {
  if (e == null) return String(e);
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message || e.name || String(e);
  if (e.message) return String(e.message);
  if (e.name) return String(e.name);
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

async function readJsonFile(path: string): Promise<any | null> {
  try {
    if (!(await IOUtils.exists(path))) return null;
    const bytes = await IOUtils.read(path);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

async function writeJsonFile(path: string, data: any): Promise<void> {
  await IOUtils.writeUTF8(path, JSON.stringify(data, null, 2));
}

async function copyFile(src: string, dest: string): Promise<void> {
  const bytes = await IOUtils.read(src);
  await IOUtils.write(dest, bytes);
}

/**
 * First refine: snapshot raw MinerU artifacts into `.mineru_orig/`.
 * Later runs always re-read from that snapshot so re-refining is possible.
 */
async function ensureDir(path: string): Promise<void> {
  try {
    await IOUtils.makeDirectory(path, {
      createAncestors: true,
      ignoreExisting: true,
    } as any);
  } catch {
    try {
      // Older IOUtils: path only
      await (IOUtils as any).makeDirectory(path);
    } catch {
      /* may already exist */
    }
  }
}

async function ensureMineruOrigBackup(cacheDir: string): Promise<string> {
  const origRoot = PathUtils.join(cacheDir, ORIG_DIR);
  const marker = PathUtils.join(origRoot, ".ok");
  if (await IOUtils.exists(marker)) return origRoot;

  await ensureDir(origRoot);

  const suffixes = [
    "_content_list.json",
    "_content_list_v2.json",
    "full.md",
    "layout.json",
  ];
  for (const suf of suffixes) {
    if (suf === "full.md" || suf === "layout.json") {
      const p = PathUtils.join(cacheDir, suf);
      if (await IOUtils.exists(p)) {
        await copyFile(p, PathUtils.join(origRoot, suf));
      }
      continue;
    }
    const matches = await findFilesEnding(cacheDir, suf);
    for (const m of matches) {
      if (isUnderOrig(m)) continue;
      const base = PathUtils.filename(m);
      await copyFile(m, PathUtils.join(origRoot, base));
    }
  }
  await IOUtils.write(marker, new Uint8Array([1]));
  ztoolkit.log("[MinerU] code-refine: backed up raw MinerU files →", origRoot);
  return origRoot;
}

async function loadOrigContentList(
  cacheDir: string,
  fallback: any[],
): Promise<any[]> {
  const origRoot = PathUtils.join(cacheDir, ORIG_DIR);
  try {
    const kids = await IOUtils.getChildren(origRoot);
    const cl = kids.find(
      (k) =>
        k.endsWith("_content_list.json") && !k.includes("_content_list_v2"),
    );
    if (cl) {
      const data = await readJsonFile(cl);
      if (Array.isArray(data)) return data;
    }
  } catch {
    /* fall through */
  }
  return JSON.parse(JSON.stringify(fallback));
}

// ---------- content_list → full.md ----------

function captionLines(cap: any): string {
  if (!cap) return "";
  if (typeof cap === "string") return cap;
  if (Array.isArray(cap)) {
    return cap
      .map((c) => (typeof c === "string" ? c : c?.text || ""))
      .filter(Boolean)
      .join("\n");
  }
  return String(cap?.text || "");
}

/** Rebuild MinerU-style full.md from a v1 content_list (1:1 with JSON). */
export function contentListToMarkdown(contentList: any[]): string {
  const parts: string[] = [];
  for (const b of contentList || []) {
    if (!b || !b.type) continue;
    const t = b.type;
    // Page chrome — omit from full.md (same policy as markdown panel).
    if (
      t === "header" ||
      t === "footer" ||
      t === "page_header" ||
      t === "page_footer" ||
      t === "page_number" ||
      t === "page_footnote" ||
      t === "aside_text"
    ) {
      continue;
    }
    if (t === "text" || t === "ref_text") {
      const text = b.text || "";
      if (!String(text).trim()) continue;
      const level = parseInt(b.text_level, 10) || 0;
      if (level > 0) {
        const n = Math.max(1, Math.min(6, level));
        parts.push(`${"#".repeat(n)} ${text}`);
      } else {
        parts.push(String(text));
      }
      parts.push("");
      continue;
    }
    if (t === "equation") {
      const text = b.text || "";
      if (text) {
        parts.push(text);
        parts.push("");
      }
      continue;
    }
    if (t === "image" || t === "chart") {
      const path = b.img_path || "";
      if (path) parts.push(`![](${path})`);
      const cap = captionLines(b.image_caption || b.chart_caption);
      if (cap) parts.push(cap);
      const foot = captionLines(b.image_footnote || b.chart_footnote);
      if (foot) parts.push(foot);
      parts.push("");
      continue;
    }
    if (t === "table") {
      const body = b.table_body || "";
      if (body) parts.push(String(body).trim());
      const cap = captionLines(b.table_caption);
      if (cap) parts.push(cap);
      const foot = captionLines(b.table_footnote);
      if (foot) parts.push(foot);
      parts.push("");
      continue;
    }
    if (t === "code") {
      let body = String(b.code_body || "").trim();
      if (body) {
        // Prefer ```java / ```python etc. for markdown + highlighters.
        body = ensureFencedCodeBody(body);
        parts.push(body);
      }
      const cap = captionLines(b.code_caption);
      if (cap) parts.push(cap);
      parts.push("");
      continue;
    }
    // unknown: skip
  }
  return parts.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

// ---------- sync refined list to all artifacts ----------

function bboxKey(page: number, bbox: number[] | undefined): string {
  if (!bbox || bbox.length < 4) return `${page}:`;
  return `${page}:${bbox.map((n) => Math.round(Number(n))).join(",")}`;
}

function stripFence(body: string): { lang: string; code: string } {
  let code = body.trim();
  let lang = "";
  const m = code.match(/^```([\w+-]*)\s*\n?/);
  if (m) {
    lang = m[1] || "";
    code = code.slice(m[0].length);
  }
  if (code.endsWith("```")) code = code.slice(0, -3);
  return { lang, code: code.replace(/\s+$/, "") };
}

/** Update content_list_v2 in place (page-grouped) from refined v1 patches. */
function syncContentListV2(
  v2: any,
  refinedV1: any[],
  patches: RefinePatch[],
): boolean {
  if (!Array.isArray(v2)) return false;
  // Build lookup: page+bbox → refined v1 item
  const byKey = new Map<string, any>();
  for (const item of refinedV1) {
    if (!item) continue;
    const page = Number(item.page_idx ?? item.page ?? 0);
    byKey.set(bboxKey(page, item.bbox), item);
  }
  const patchByIndex = new Map(patches.map((p) => [p.index, p]));
  // Also map original indices that became tables
  let touched = false;

  for (const pageBlocks of v2) {
    if (!Array.isArray(pageBlocks)) continue;
    for (const block of pageBlocks) {
      if (!block || typeof block !== "object") continue;
      if (block.type !== "code") continue;
      const page =
        // v2 is per-page array; page index = outer index. Caller should pass
        // page via closure — we recompute by scanning.
        0;
      // We don't know page here easily without outer index — handle below.
      void page;
    }
  }

  for (let pageIdx = 0; pageIdx < v2.length; pageIdx++) {
    const pageBlocks = v2[pageIdx];
    if (!Array.isArray(pageBlocks)) continue;
    for (let bi = 0; bi < pageBlocks.length; bi++) {
      const block = pageBlocks[bi];
      if (!block || block.type !== "code") continue;
      const key = bboxKey(pageIdx, block.bbox);
      const v1 = byKey.get(key);
      if (!v1) continue;

      if (v1.type === "table") {
        // Reclassify in v2
        block.type = "table";
        block.content = {
          table_caption: (v1.table_caption || []).map((t: any) =>
            typeof t === "string" ? { type: "text", content: t } : t,
          ),
          table_content: [
            {
              type: "html",
              content: v1.table_body || "",
            },
          ],
          table_footnote: v1.table_footnote || [],
        };
        // drop code-shaped fields if any
        touched = true;
        continue;
      }

      if (v1.type === "code" && v1.code_body) {
        const { lang, code } = stripFence(String(v1.code_body));
        const content = block.content || (block.content = {});
        content.code_content = [{ type: "text", content: code }];
        if (lang) content.code_language = lang;
        if (v1.code_caption) {
          content.code_caption = (Array.isArray(v1.code_caption)
            ? v1.code_caption
            : [v1.code_caption]
          ).map((t: any) =>
            typeof t === "string" ? { type: "text", content: t } : t,
          );
        }
        touched = true;
      }
      void patchByIndex;
    }
  }
  return touched;
}

/** Update layout.json para_blocks type when code was reclassified to table. */
function syncLayout(
  layout: any,
  refinedV1: any[],
  originalV1: any[],
): boolean {
  if (!layout || !Array.isArray(layout.pdf_info)) return false;
  // Map original code blocks that became tables: page+bbox
  const reclass = new Map<string, "table" | "code">();
  for (let i = 0; i < originalV1.length; i++) {
    const o = originalV1[i];
    const r = refinedV1[i];
    if (!o || !r) continue;
    if (o.type === "code" && r.type === "table") {
      reclass.set(bboxKey(Number(o.page_idx || 0), o.bbox), "table");
    } else if (o.type === "code" && r.type === "code") {
      // still code — maybe update guess_lang only; skip
    }
  }
  if (!reclass.size) return false;

  let touched = false;
  for (let p = 0; p < layout.pdf_info.length; p++) {
    const page = layout.pdf_info[p];
    const blocks = page?.para_blocks || [];
    for (const b of blocks) {
      if (!b || b.type !== "code") continue;
      const key = bboxKey(p, b.bbox);
      const next = reclass.get(key);
      if (next === "table") {
        b.type = "table";
        touched = true;
      }
    }
  }
  return touched;
}

/**
 * Write refined content_list (+ derived full.md / v2 / layout) into cacheDir
 * so every MinerU artifact stays 1:1 consistent.
 */
async function persistRefinedArtifacts(
  cacheDir: string,
  refinedList: any[],
  originalList: any[],
  patches: RefinePatch[],
): Promise<void> {
  await ensureMineruOrigBackup(cacheDir);

  // 1) content_list v1 — overwrite live file(s)
  const clFiles = (await findFilesEnding(cacheDir, "_content_list.json")).filter(
    (f) => !f.includes("_content_list_v2"),
  );
  for (const f of clFiles) {
    await writeJsonFile(f, refinedList);
    ztoolkit.log("[MinerU] code-refine: wrote", PathUtils.filename(f));
  }

  // 2) full.md — regenerate from refined list
  const mdPath = PathUtils.join(cacheDir, "full.md");
  try {
    await IOUtils.writeUTF8(mdPath, contentListToMarkdown(refinedList));
    ztoolkit.log("[MinerU] code-refine: regenerated full.md");
  } catch (e) {
    ztoolkit.log("[MinerU] code-refine: failed to write full.md", e);
  }

  // 3) content_list_v2
  const v2Files = await findFilesEnding(cacheDir, "_content_list_v2.json");
  for (const f of v2Files) {
    try {
      const v2 = await readJsonFile(f);
      if (v2 && syncContentListV2(v2, refinedList, patches)) {
        await writeJsonFile(f, v2);
        ztoolkit.log("[MinerU] code-refine: wrote", PathUtils.filename(f));
      }
    } catch (e) {
      ztoolkit.log("[MinerU] code-refine: v2 sync failed", e);
    }
  }

  // 4) layout.json type reclass
  const layoutPath = PathUtils.join(cacheDir, "layout.json");
  try {
    if (await IOUtils.exists(layoutPath)) {
      const layout = await readJsonFile(layoutPath);
      if (layout && syncLayout(layout, refinedList, originalList)) {
        await writeJsonFile(layoutPath, layout);
        ztoolkit.log("[MinerU] code-refine: updated layout.json types");
      }
    }
  } catch (e) {
    ztoolkit.log("[MinerU] code-refine: layout sync failed", e);
  }
}

// ---------- collect / apply ----------

function captionToText(cap: any): string {
  return captionLines(cap);
}

function collectCodeCandidates(contentList: any[]): CodeCandidate[] {
  const out: CodeCandidate[] = [];
  for (let i = 0; i < contentList.length; i++) {
    const b = contentList[i];
    if (!b || b.type !== "code") continue;
    const body = String(b.code_body || "");
    if (!body.trim() || body.trim().length < 24) continue;
    out.push({
      index: i,
      subType: String(b.sub_type || "code"),
      caption: captionToText(b.code_caption),
      body,
      page: Number(b.page_idx ?? 0),
      bbox: Array.isArray(b.bbox) ? b.bbox : [],
    });
  }
  return out;
}

function applyPatches(contentList: any[], patches: RefinePatch[]): number {
  const byIndex = new Map(patches.map((p) => [p.index, p]));
  let changed = 0;
  for (const [index, patch] of byIndex) {
    if (index < 0 || index >= contentList.length) continue;
    const item = contentList[index];
    if (!item || item.type !== "code") continue;
    if (patch.kind === "keep") continue;

    if (patch.kind === "table" && patch.table_body) {
      const caption = item.code_caption;
      item.type = "table";
      item.table_body = patch.table_body;
      item.table_caption = caption || [];
      item.table_footnote = item.table_footnote || [];
      delete item.code_body;
      delete item.code_caption;
      delete item.sub_type;
      changed++;
      continue;
    }

    if (patch.kind === "code" && patch.code_body) {
      const next = ensureFencedCodeBody(patch.code_body, patch.lang);
      if (next !== String(item.code_body || "")) {
        item.code_body = next;
        changed++;
      }
    }
  }

  // Even "keep" blocks: ensure language fence for syntax highlighting.
  for (let i = 0; i < contentList.length; i++) {
    const item = contentList[i];
    if (!item || item.type !== "code" || item.sub_type === "algorithm") continue;
    const before = String(item.code_body || "");
    if (!before.trim()) continue;
    const next = ensureFencedCodeBody(before);
    if (next !== before) {
      item.code_body = next;
      if (!byIndex.has(i) || byIndex.get(i)!.kind === "keep") changed++;
    }
  }
  return changed;
}

// ---------- prompts / API ----------

const SYSTEM_PROMPT = `你是学术 PDF OCR 后处理专家。输入是 MinerU 识别出的「代码块」。OCR 常见问题：
1. 行号被嵌进源码（如 "01 public class"、"1: def foo"、左侧单独一列数字）
2. 缩进丢失或错乱
3. diff 标记（+ / -）或页眉页脚混入
4. **表格 / 伪代码步骤表被误标为 code**（极常见！）
   - 若 caption 含 "TABLE 2" / "表1" / "Table I" 等，**必须** kind="table"，不要 keep/code
   - 若正文第一行像 "Variables … Operations … Normalization" 多列表头，**必须** kind="table"
   - 列被空格压成一行时，请按表头拆成 HTML <table>
5. 算法伪代码行号（"1:" "2:"）残留

对每个 <code id="N"> 你必须返回一个结果块，数量与顺序一致。

## 返回格式（严格）

<code id="N" kind="code|table|keep" lang="可选语言">
内容
</code>

### kind 含义
- **code**：仍是代码/算法。内容 = 清理后的源码（或伪代码）。
  - 去掉行号、行号分隔符、无意义 diff 前缀
  - 恢复合理缩进（按语法推断，2 或 4 空格）
  - 不要包 markdown 围栏（不要 \`\`\`）
  - algorithm 伪代码可保留数学符号与 ← 等
  - **必须**在标签上写 lang 属性，供语法高亮使用。常见值：
    java / python / javascript / typescript / c / cpp / csharp / go / rust /
    bash / sql / html / xml / json / yaml / kotlin / scala
  - 能从语法判断就写准（例如 public class → java，def foo → python）
  - 仅当完全无法判断时才写 lang="txt"
- **table**：其实是表格（含多列表格、对照表）。内容 = 完整 HTML <table>...</table>
  - 不要用 markdown 表格
  - 表头用 <th>，单元格用 <td>
- **keep**：已经够干净，无需修改。内容可空（但若你能判断语言，仍请用 kind="code" 并填 lang）。

## 绝对禁止
- 编造原文没有的逻辑/API
- 合并或拆分输入块
- 跳过某个 id
- 输出解释性文字（只能输出 <code> 块）
`;

function buildUserPrompt(batch: CodeCandidate[]): string {
  const parts = batch.map((c) => {
    const cap = c.caption ? `\ncaption: ${c.caption}` : "";
    return `<code id="${c.index}" sub_type="${c.subType}">${cap}\n${c.body}\n</code>`;
  });
  return `请整理以下 ${batch.length} 个 OCR 代码块。对每个 id 返回一个 <code id kind lang=...> 结果。
kind=code 时务必填写准确的 lang（如 java、python），以便语法高亮。

${parts.join("\n\n")}`;
}

async function callChat(
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
  const config = getAIConfig();
  const base = String(config.baseUrl || "").replace(/\/$/, "");
  if (!base) throw new Error("code-refine: aiBaseUrl is empty");
  if (!config.apiKey) throw new Error("code-refine: aiApiKey is empty");
  const url = `${base}/chat/completions`;
  const body: Record<string, unknown> = {
    model: config.modelId || "gpt-4o",
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    temperature: Math.min(Number(config.temperature) || 0.3, 0.2),
    max_tokens: Number(config.maxTokens) || 16384,
  };
  applyThinkingToChatBody(body, config.thinkingLevel, config.thinkingEnabled);
  ztoolkit.log(
    "[MinerU] code-refine API →", url, "model=", body.model,
    "thinking=",
    config.thinkingEnabled ? config.thinkingLevel || "medium" : "off",
  );

  // Prefer Zotero.HTTP in chrome (more reliable than fetch for some hosts).
  try {
    const resp = await Zotero.HTTP.request("POST", url, {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
      responseType: "json",
      timeout: 300000,
    });
    const data = resp.response as any;
    const content = data?.choices?.[0]?.message?.content;
    if (!content || typeof content !== "string") {
      throw new Error(
        `code-refine: empty model response: ${JSON.stringify(data).slice(0, 200)}`,
      );
    }
    return content;
  } catch (httpErr: any) {
    // Fallback to fetch if Zotero.HTTP path fails oddly.
    ztoolkit.log(
      "[MinerU] code-refine Zotero.HTTP failed, trying fetch:",
      errText(httpErr),
    );
    if (typeof fetch !== "function") throw httpErr;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const t = await response.text().catch(() => "");
      throw new Error(
        `code-refine API ${response.status}: ${t.slice(0, 300)}`,
      );
    }
    const data = (await response.json()) as any;
    const content = data?.choices?.[0]?.message?.content;
    if (!content || typeof content !== "string") {
      throw new Error("code-refine: empty model response (fetch)");
    }
    return content;
  }
}

function parseRefineResponse(text: string): RefinePatch[] {
  const patches: RefinePatch[] = [];
  const re = /<code\s+id="(\d+)"([^>]*)>([\s\S]*?)<\/code>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const index = parseInt(m[1], 10);
    const attrs = m[2] || "";
    const body = (m[3] || "").trim();
    const kindMatch = attrs.match(/\bkind\s*=\s*"([^"]+)"/i);
    const langMatch = attrs.match(/\blang\s*=\s*"([^"]+)"/i);
    let kind = (kindMatch?.[1] || "code").toLowerCase();
    if (kind !== "code" && kind !== "table" && kind !== "keep") kind = "code";

    if (kind === "keep") {
      patches.push({ index, kind: "keep" });
      continue;
    }
    if (kind === "table") {
      let tableBody = body;
      if (!/<\s*table[\s>]/i.test(tableBody)) {
        if (!tableBody.includes("|") && !tableBody.includes("\t")) {
          patches.push({ index, kind: "keep" });
          continue;
        }
        tableBody = `<table><tbody><tr><td>${escapeHtmlCell(tableBody)}</td></tr></tbody></table>`;
      }
      patches.push({ index, kind: "table", table_body: tableBody });
      continue;
    }

    let codeBody = body
      .replace(/^```[\w+-]*\s*\n?/, "")
      .replace(/\n?```\s*$/, "");
    const modelLang = normalizeLangId(langMatch?.[1] || "");
    const wrapped = ensureFencedCodeBody(codeBody, modelLang);
    patches.push({
      index,
      kind: "code",
      code_body: wrapped,
      lang: modelLang || undefined,
    });
  }
  return patches;
}

function escapeHtmlCell(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\n/g, "<br>");
}

const BATCH_CHAR_BUDGET = 24000;

function chunkCandidates(all: CodeCandidate[]): CodeCandidate[][] {
  const batches: CodeCandidate[][] = [];
  let cur: CodeCandidate[] = [];
  let size = 0;
  for (const c of all) {
    const n = c.body.length + c.caption.length + 64;
    if (cur.length && size + n > BATCH_CHAR_BUDGET) {
      batches.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(c);
    size += n;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

// ---------- public API ----------

/**
 * Refine code blocks and sync MinerU cache artifacts (pipeline only).
 *
 * - No AI key → no-op, return input list.
 * - Has AI key → always call the model (every MinerU process run).
 * - Starts from `.mineru_orig` raw dump when available, then writes back.
 */
export async function refineCodeBlocks(
  contentList: any[],
  options: {
    cacheDir?: string;
    onProgress?: CodeRefineProgress;
  } = {},
): Promise<CodeRefineResult> {
  try {
    const config = getAIConfig();
    ztoolkit.log(
      "[MinerU] code-refine start, key?",
      !!(config.apiKey && String(config.apiKey).trim()),
      "model=",
      config.modelId,
      "base=",
      config.baseUrl,
      "cacheDir=",
      options.cacheDir || "(none)",
      "blocks=",
      contentList?.length,
    );
    if (!config.apiKey || !String(config.apiKey).trim()) {
      return {
        contentList,
        changed: 0,
        total: 0,
        skipped: true,
        reason: "no-ai-api-key",
      };
    }

    const cacheDir = options.cacheDir;
    const onProgress = options.onProgress || (() => {});

    // Always refine from raw MinerU snapshot (not previously cleaned output).
    if (cacheDir) {
      await ensureMineruOrigBackup(cacheDir);
    }
    const originalList = cacheDir
      ? await loadOrigContentList(cacheDir, contentList)
      : JSON.parse(JSON.stringify(contentList));
    const list: any[] = JSON.parse(JSON.stringify(originalList));

    const candidates = collectCodeCandidates(list);
    ztoolkit.log("[MinerU] code-refine candidates=", candidates.length);
    if (!candidates.length) {
      return {
        contentList: list,
        changed: 0,
        total: 0,
        skipped: true,
        reason: "no-code-blocks",
      };
    }

    onProgress(`整理代码块 0/${candidates.length}…`, 5);
    const batches = chunkCandidates(candidates);
    const allPatches: RefinePatch[] = [];

    for (let bi = 0; bi < batches.length; bi++) {
      const batch = batches[bi];
      onProgress(
        `整理代码块 ${allPatches.length}/${candidates.length}（批 ${bi + 1}/${batches.length}）…`,
        Math.round(10 + (bi / Math.max(batches.length, 1)) * 80),
      );
      try {
        const raw = await callChat(SYSTEM_PROMPT, buildUserPrompt(batch));
        const parsed = parseRefineResponse(raw);
        const got = new Set(parsed.map((p) => p.index));
        for (const c of batch) {
          if (!got.has(c.index)) parsed.push({ index: c.index, kind: "keep" });
        }
        allPatches.push(...parsed);
      } catch (e: any) {
        ztoolkit.log("[MinerU] code-refine batch failed:", errText(e));
        for (const c of batch) allPatches.push({ index: c.index, kind: "keep" });
        onProgress(
          `代码整理批 ${bi + 1} 失败，已跳过：${errText(e)}`,
          undefined,
        );
      }
    }

    const changed = applyPatches(list, allPatches);

    if (cacheDir) {
      onProgress(`同步写入 content_list / full.md / layout…`, 95);
      await persistRefinedArtifacts(cacheDir, list, originalList, allPatches);
    }

    onProgress(`代码块整理完成（修改 ${changed}/${candidates.length}）`, 100);
    ztoolkit.log(
      "[MinerU] code-refine: done changed=",
      changed,
      "total=",
      candidates.length,
      "synced=",
      !!cacheDir,
    );

    return {
      contentList: list,
      changed,
      total: candidates.length,
      skipped: false,
      synced: !!cacheDir,
    };
  } catch (e: any) {
    // Re-throw with a readable message so pipeline logs are useful.
    const msg = errText(e);
    ztoolkit.log("[MinerU] code-refine fatal:", msg);
    throw new Error(`code-refine: ${msg}`);
  }
}
