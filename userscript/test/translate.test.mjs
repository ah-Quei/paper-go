/**
 * Translation block packing tests — the contract with the model must stay
 * identical to the plugin's `panel/translate.js`.
 *
 *   node userscript/test/run.mjs translate
 */

import assert from "node:assert/strict";
import {
  contentHashOf,
  extractTranslatableBlocks,
  filterEmptyBlocks,
  hashString,
} from "../src/translate.ts";

// Minimal DOM shim: translate.ts uses document.createElement to strip HTML.
globalThis.document = {
  createElement() {
    let html = "";
    const el = {
      set innerHTML(v) {
        html = v;
      },
      get textContent() {
        return html.replace(/<[^>]+>/g, "");
      },
      querySelector() {
        const m = html.match(/<figcaption[^>]*>([\s\S]*?)<\/figcaption>/);
        if (!m) return null;
        return { textContent: m[1].replace(/<[^>]+>/g, "") };
      },
    };
    return el;
  },
};

const blocks = [
  {
    id: 0,
    type: "title",
    page: 0,
    bbox: [0, 0, 1, 1],
    html: "<h1>Paper Title</h1>",
  },
  {
    id: 1,
    type: "text",
    page: 0,
    bbox: [0, 0, 1, 1],
    html: "<p>Body text.</p>",
  },
  { id: 2, type: "text", page: 0, bbox: [0, 0, 1, 1], html: "<p> </p>" },
  {
    id: 3,
    type: "image",
    page: 0,
    bbox: [0, 0, 1, 1],
    html: "<figure><img src='x.jpg'><figcaption>Fig. 1: Pipeline</figcaption></figure>",
  },
  {
    id: 4,
    type: "image",
    page: 0,
    bbox: [0, 0, 1, 1],
    html: "<figure><img src='y.jpg'></figure>",
  },
  {
    id: 5,
    type: "table",
    page: 0,
    bbox: [0, 0, 1, 1],
    html: "<figure><table><tr><td>1</td></tr></table></figure>",
  },
  {
    id: 6,
    type: "ref_text",
    page: 0,
    bbox: [0, 0, 1, 1],
    html: "<p>[1] A. Author. A Paper.</p>",
  },
  {
    id: 7,
    type: "header",
    page: 0,
    bbox: [0, 0, 1, 1],
    html: "<p>IEEE 2024</p>",
  },
  {
    id: 8,
    type: "equation",
    page: 0,
    bbox: [0, 0, 1, 1],
    html: '<div class="equation">$$\\frac{a}{b}$$</div>',
  },
];

const out = extractTranslatableBlocks(blocks);
const byOriginal = new Map(out.map((b) => [b.originalId, b]));

assert.ok(byOriginal.has(0), "title is translatable");
assert.equal(byOriginal.get(0).type, "text");
assert.equal(byOriginal.get(0).context, "这是标题");
assert.equal(byOriginal.get(0).content, "Paper Title");

assert.ok(!byOriginal.has(2), "empty text block is dropped");
assert.ok(
  byOriginal.has(3) && byOriginal.get(3).type === "caption",
  "image caption only",
);
assert.equal(byOriginal.get(3).content, "Fig. 1: Pipeline");
assert.ok(
  byOriginal.has(4) && byOriginal.get(4).type === "image",
  "captionless image is skipped",
);
assert.equal(byOriginal.get(4).skipTranslation, true);
assert.ok(
  byOriginal.has(5) && byOriginal.get(5).type === "skip",
  "captionless table is skipped",
);
assert.ok(
  byOriginal.get(6).context.includes("参考文献"),
  "ref_text gets the reference META",
);
assert.ok(!byOriginal.has(7), "page chrome is not translated");
assert.ok(
  !byOriginal.has(8),
  "standalone equations are never sent to the translator",
);

const filtered = filterEmptyBlocks(out);
assert.equal(filtered.length, out.length, "skip blocks survive filtering");
assert.equal(contentHashOf(filtered), filtered.map((b) => b.content).join(""));

assert.equal(hashString("abc"), hashString("abc"));
assert.notEqual(hashString("abc"), hashString("abd"));

console.log("translate tests passed");
