/**
 * Local demo harness — same bundle as the userscript, minus Tampermonkey.
 *
 * It loads `data.json` + `paper.pdf` produced by `make-demo.mjs` and mounts the
 * viewer, so the rendering path can be reviewed without spending MinerU quota.
 */

import { STYLES } from "../src/styles";
import { Viewer } from "../src/viewer";
import type { PaperData } from "../src/paper-data";

async function main() {
  const style = document.createElement("style");
  style.textContent = STYLES;
  document.head.append(style);

  const data = (await fetch("data.json").then((r) => r.json())) as PaperData;
  const root = document.getElementById("root")!;
  const viewer = new Viewer(root, data);
  const params = new URLSearchParams(location.search);

  const pdf = await fetch("paper.pdf").then((r) => r.arrayBuffer());
  await viewer.loadPdf(pdf);

  // Auto-pin a block so a screenshot shows the bbox ↔ block linkage.
  const pinId = params.get("pin");
  if (pinId !== null) {
    const id = Number(pinId);
    if (Number.isFinite(id)) viewer.pin(id, { scrollPdf: false });
  }
  const page = params.get("page");
  if (page !== null) {
    const idx = Number(page);
    const el = document.querySelector(`.pg-page[data-page="${idx}"]`);
    el?.scrollIntoView({ block: "start" });
  }
  (window as any).__VIEWER__ = viewer;
}

void main().catch((e) => {
  document.title = `ERR: ${e?.message || e}`;
  console.error("[demo]", e);
});
