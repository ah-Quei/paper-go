/**
 * Regenerate `userscript/demo/data.json` (+ `paper.pdf`) from a local MinerU
 * cache directory.
 *
 *   node userscript/demo/make-demo.mjs ~/Zotero/mineru-viewer-cache/<hash>
 *
 * Images are inlined as data: URLs so the demo folder is self-contained: it
 * works from any static server and inside headless screenshots.
 *
 * The block transform is imported from the plugin (`src/modules/build-data.ts`)
 * rather than re-implemented — the demo must render exactly what Zotero renders.
 */

import { build } from "esbuild";
import { readFile, writeFile, readdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cacheDir = process.argv[2];
if (!cacheDir) {
  console.error("usage: node userscript/demo/make-demo.mjs <mineru-cache-dir>");
  process.exit(1);
}

const files = await readdir(cacheDir);
const clName = files.find(
  (f) => f.endsWith("_content_list.json") && !f.includes("_v2"),
);
const pdfName = files.find((f) => f.endsWith("_origin.pdf"));
if (!clName) throw new Error(`content_list.json not found in ${cacheDir}`);

// Compile the plugin's builder to a temp ESM module and import it.
const tmp = await mkdtemp(join(tmpdir(), "papergo-demo-"));
const bundleFile = join(tmp, "build-data.mjs");
await build({
  entryPoints: [join(here, "../../src/modules/build-data.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: bundleFile,
  logLevel: "warning",
});

const { buildPaperData } = await import(pathToFileURL(bundleFile).href);

const contentList = JSON.parse(await readFile(join(cacheDir, clName), "utf8"));
const layout = JSON.parse(
  await readFile(join(cacheDir, "layout.json"), "utf8"),
);
const data = buildPaperData(contentList, layout, {
  dataDir: "images",
  pdfPath: "paper.pdf",
});

let inlined = 0;
for (const block of data.blocks) {
  if (!block.html.includes("<img")) continue;
  const chunks = block.html.split(/(src='[^']+')/g);
  for (let i = 0; i < chunks.length; i++) {
    const m = chunks[i].match(/^src='([^']+)'$/);
    if (!m) continue;
    const name = basename(m[1].replace(/\\/g, "/"));
    try {
      const bytes = await readFile(join(cacheDir, "images", name));
      chunks[i] = `src='data:image/jpeg;base64,${bytes.toString("base64")}'`;
      inlined++;
    } catch {
      chunks[i] = "src=''";
    }
  }
  block.html = chunks.join("");
}

await writeFile(join(here, "data.json"), JSON.stringify(data));
if (pdfName) {
  await writeFile(
    join(here, "paper.pdf"),
    await readFile(join(cacheDir, pdfName)),
  );
}
await rm(tmp, { recursive: true, force: true });

console.log(
  `pages=${data.numPages} blocks=${data.blocks.length} mergePairs=${data.mergePairs.length} images=${inlined}`,
);
