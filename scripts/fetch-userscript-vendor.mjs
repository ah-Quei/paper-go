/**
 * Download the demo's third-party assets into `userscript/vendor/`.
 *
 * The userscript itself pulls these through `@require` at install time, but the
 * local demo must run offline (and inside headless screenshots), so the files
 * are cached on disk once and reused by `build.mjs --demo`.
 *
 *   node scripts/fetch-userscript-vendor.mjs
 */

import { mkdir, writeFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const vendor = join(here, "../userscript/vendor");

const ASSETS = [
  [
    "pdf.min.js",
    "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js",
  ],
  [
    "pdf.worker.min.js",
    "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js",
  ],
  [
    "purify.min.js",
    "https://cdnjs.cloudflare.com/ajax/libs/dompurify/3.1.7/purify.min.js",
  ],
];

await mkdir(vendor, { recursive: true });

for (const [name, url] of ASSETS) {
  const dest = join(vendor, name);
  try {
    const s = await stat(dest);
    if (s.size > 10_000) {
      console.log(`skip ${name} (${s.size} bytes)`);
      continue;
    }
  } catch {
    /* not cached yet */
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(dest, buf);
  console.log(`saved ${name} (${buf.length} bytes)`);
}

console.log(`vendor → ${vendor}`);
