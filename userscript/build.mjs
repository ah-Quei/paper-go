/**
 * Build the single-file userscript.
 *
 *   node userscript/build.mjs           # → userscript/build/papergo.user.js
 *   node userscript/build.mjs --demo    # + userscript/build/demo/index.html
 *
 * The bundle reuses the plugin's pure modules (src/modules/build-data.ts,
 * code-lang.ts, ai-prompts.ts) so block rendering and prompts stay identical.
 */

import { build } from "esbuild";
import { mkdir, readFile, writeFile, cp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const outDir = join(here, "build");
const wantsDemo = process.argv.includes("--demo");

const pkg = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));

/**
 * @require is for JS only: Tampermonkey happens to accept a CSS @require, but
 * Violentmonkey/ScriptCat do not, so the KaTeX stylesheet is injected as a
 * <link> at runtime instead (see katexStylesheet() in main.ts).
 */
const REQUIRE = [
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/katex.min.js",
  "https://cdnjs.cloudflare.com/ajax/libs/KaTeX/0.16.11/contrib/auto-render.min.js",
  "https://cdnjs.cloudflare.com/ajax/libs/dompurify/3.1.7/purify.min.js",
];

const RESOURCE = [
  "(pdfWorker) https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js",
];

const CONNECT = [
  "mineru.net",
  "*.mineru.net",
  "cdn-mineru.openxlab.org.cn",
  "cdnjs.cloudflare.com",
  "api.openai.com",
  "api.deepseek.com",
  "api.siliconflow.cn",
  "openrouter.ai",
  "*.openai.azure.com",
  "localhost",
];

/**
 * Landing pages we inject the read button into. Deliberately an allow-list: a
 * userscript that matches every site asks for far more permission than this
 * needs, and a paid MinerU job must never fire by accident.
 */
const MATCH = [
  "https://arxiv.org/*",
  "https://www.arxiv.org/*",
  "https://openreview.net/*",
  "https://dl.acm.org/*",
  "https://ieeexplore.ieee.org/*",
  "https://link.springer.com/*",
  "https://www.sciencedirect.com/*",
  "https://www.usenix.org/*",
  "https://www.semanticscholar.org/*",
  "https://scholar.google.com/*",
  "https://www.nature.com/*",
  "https://journals.plos.org/*",
  "https://www.mdpi.com/*",
  "https://aclanthology.org/*",
  "https://proceedings.mlr.press/*",
  "https://papers.nips.cc/*",
  "https://openaccess.thecvf.com/*",
];

/** Direct PDF URLs anywhere: `…/paper.pdf` or `…/paper.pdf?v=2`. */
const INCLUDE = ["/^https?:\/\/.*\.pdf([?#].*)?$/"];

const header = `// ==UserScript==
// @name         PaperGo · 浏览器里读 PDF 论文（MinerU 结构化 + AI 翻译）
// @namespace    https://github.com/paper-go/zotero-mineru-viewer
// @version      ${pkg.version}
// @description  用 MinerU 解析 PDF，左边原文 PDF + bbox 高亮，右边结构化正文，可一键 AI 翻译。复用 zotero-mineru-viewer 的数据处理与提示词。
// @author       paper-go
// @license      AGPL-3.0-or-later
// @homepageURL  https://github.com/paper-go/zotero-mineru-viewer
// @supportURL   https://github.com/paper-go/zotero-mineru-viewer/issues
${MATCH.map((m) => `// @match        ${m}`).join("\n")}
// @exclude      https://*.google.com/*
// @exclude      https://*.youtube.com/*
// @exclude      https://mail.google.com/*
// @exclude      https://*.bank*
${REQUIRE.map((u) => `// @require      ${u}`).join("\n")}
${RESOURCE.map((r) => `// @resource     ${r}`).join("\n")}
${CONNECT.map((c) => `// @connect      ${c}`).join("\n")}
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_getResourceURL
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-idle
// @noframes
// ==/UserScript==
`;

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const result = await build({
  entryPoints: [join(here, "src/main.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["chrome100", "firefox102", "safari16"],
  outfile: join(outDir, "papergo.user.js"),
  minify: false,
  legalComments: "none",
  logLevel: "warning",
  banner: { js: header },
  define: { __VERSION__: JSON.stringify(pkg.version) },
});

if (result.errors.length) process.exit(1);

const scriptPath = join(outDir, "papergo.user.js");
console.log(`userscript → ${scriptPath}`);

if (wantsDemo) {
  const demoDir = join(outDir, "demo");
  await mkdir(demoDir, { recursive: true });
  await cp(join(here, "demo/index.html"), join(demoDir, "index.html"));
  // A slim host harness: same bundle, no GM APIs, data from a JSON file.
  await build({
    entryPoints: [join(here, "demo/harness.ts")],
    bundle: true,
    format: "iife",
    platform: "browser",
    outfile: join(demoDir, "harness.js"),
    logLevel: "warning",
  });
  for (const asset of ["data.json", "paper.pdf"]) {
    const src = join(here, "demo", asset);
    if (existsSync(src)) await cp(src, join(demoDir, asset));
  }
  // Vendored libs keep the demo offline-capable (and headless-screenshot-safe).
  const demoLibs = join(demoDir, "lib");
  await mkdir(demoLibs, { recursive: true });
  await cp(
    join(repo, "node_modules/katex/dist/katex.min.js"),
    join(demoLibs, "katex.min.js"),
  );
  await cp(
    join(repo, "node_modules/katex/dist/katex.min.css"),
    join(demoLibs, "katex.min.css"),
  );
  await cp(
    join(repo, "node_modules/katex/dist/contrib/auto-render.min.js"),
    join(demoLibs, "auto-render.min.js"),
  );
  await cp(
    join(repo, "node_modules/katex/dist/fonts"),
    join(demoLibs, "fonts"),
    { recursive: true },
  );
  for (const lib of ["pdf.min.js", "pdf.worker.min.js", "purify.min.js"]) {
    const src = join(here, "vendor", lib);
    if (!existsSync(src)) {
      console.warn(
        `missing userscript/vendor/${lib} — run: node scripts/fetch-userscript-vendor.mjs`,
      );
      continue;
    }
    await cp(src, join(demoLibs, lib));
  }
  console.log(`demo      → ${join(demoDir, "index.html")}`);
}

// Also keep a copy of KaTeX/DOMPurify notes next to the build for offline users.
await writeFile(
  join(outDir, "README.md"),
  `# userscript build

- \`papergo.user.js\` — 单文件油猴脚本（已构建），直接拖进 Tampermonkey。
- \`demo/index.html\` — 本地演示：用真实 MinerU 结果渲染，不需要 token。

重新构建：

\`\`\`bash
node userscript/build.mjs --demo
\`\`\`

依赖（安装脚本时由 @require 拉取一次并缓存）：
${REQUIRE.map((u) => `- ${u}`).join("\n")}
`,
);

console.log("done");
