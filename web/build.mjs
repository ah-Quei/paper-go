/**
 * Build the PaperGo web service.
 *
 *   node web/build.mjs          # → web/dist/{server.cjs, public/}
 *
 * Two bundles from one command:
 *   server  (node:cjs)    everything under web/server/
 *   client  (browser:iife) web/src/main.ts, which imports the userscript's
 *                         Viewer / assemblePaper / translation protocol
 *                         verbatim, so the reading experience is byte-identical
 *                         to the Tampermonkey build.
 *
 * Third-party libs (pdf.js, KaTeX, DOMPurify) are copied next to the bundle —
 * the app must not depend on a CDN when served on a LAN.
 */

import { build } from "esbuild";
import { mkdir, cp, rm, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const dist = join(here, "dist");
const pub = join(dist, "public");

await rm(dist, { recursive: true, force: true });
await mkdir(pub, { recursive: true });

/* ---- server ---- */
await build({
  entryPoints: [join(here, "server/index.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  outfile: join(dist, "server.cjs"),
  logLevel: "warning",
});
console.log("server → dist/server.cjs");

/* ---- client ---- */
await build({
  entryPoints: [join(here, "src/main.ts")],
  bundle: true,
  platform: "browser",
  format: "iife",
  target: ["chrome100", "firefox102", "safari16"],
  outfile: join(pub, "app.js"),
  minify: false,
  legalComments: "none",
  logLevel: "warning",
});
console.log("client → dist/public/app.js");

/* ---- static shell ---- */
const indexPath = join(pub, "index.html");
await cp(join(here, "public/index.html"), indexPath);
await cp(join(here, "src/app.css"), join(pub, "app.css"));
await cp(join(here, "src/reader/reader.css"), join(pub, "reader.css"));

// Cache-bust the shell assets. Even a browser that cached the old index under a
// previous deployment will request a new URL after it refreshes the document.
let html = await readFile(indexPath, "utf8");
for (const asset of ["app.js", "app.css", "reader.css"]) {
  const bytes = await readFile(join(pub, asset));
  const version = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  html = html.replaceAll(`"${asset}"`, `"${asset}?v=${version}"`);
}
await writeFile(indexPath, html);

/* ---- vendored libs ---- */
const lib = join(pub, "lib");
await mkdir(lib, { recursive: true });

// pdf.js + DOMPurify: the same files the userscript vendors.
for (const f of ["pdf.min.js", "pdf.worker.min.js", "purify.min.js"]) {
  const src = join(repo, "userscript/vendor", f);
  if (!existsSync(src)) {
    console.warn(
      `missing userscript/vendor/${f} — run: node scripts/fetch-userscript-vendor.mjs`,
    );
    continue;
  }
  await cp(src, join(lib, f));
}

// KaTeX from the root devDependency (same files the userscript demo copies).
const katexDist = join(repo, "node_modules/katex/dist");
for (const f of ["katex.min.js", "katex.min.css"]) {
  await cp(join(katexDist, f), join(lib, f));
}
await cp(
  join(katexDist, "contrib/auto-render.min.js"),
  join(lib, "auto-render.min.js"),
);
await cp(join(katexDist, "fonts"), join(lib, "fonts"), { recursive: true });

const pkg = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
console.log(`PaperGo Web build done (v${pkg.version}) → ${dist}`);
