/**
 * Test runner for the userscript modules.
 *
 *   node userscript/test/run.mjs            # all *.test.mjs
 *   node userscript/test/run.mjs translate  # one file (substring match)
 *
 * Tests import TypeScript sources directly, and those sources use extensionless
 * relative imports (bundler resolution). Node's type-stripping loader needs real
 * extensions, so each test is bundled with esbuild into a temp file first — that
 * also verifies the exact bundle graph the userscript build uses.
 */

import { build } from "esbuild";
import { readdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const filter = process.argv[2];

const files = (await readdir(here))
  .filter((f) => f.endsWith(".test.mjs"))
  .filter((f) => !filter || f.includes(filter))
  .sort();

if (!files.length) {
  console.error(`no test files matched "${filter ?? "*"}"`);
  process.exit(1);
}

const tmp = await mkdtemp(join(tmpdir(), "papergo-tests-"));
let failed = 0;

for (const file of files) {
  const outfile = join(tmp, file.replace(/\.mjs$/, ".bundle.mjs"));
  await build({
    entryPoints: [join(here, file)],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    logLevel: "warning",
    external: ["node:*"],
  });
  try {
    await import(pathToFileURL(outfile).href);
    console.log(`✓ ${file}`);
  } catch (e) {
    failed++;
    console.error(`✗ ${file}`);
    console.error(e?.stack || e);
  }
}

await rm(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
