/**
 * ZIP reader tests — no network, no fixtures on disk.
 *
 *   node userscript/test/run.mjs zip
 *
 * A tiny ZIP writer is included so both storage methods (stored + deflate) are
 * exercised without depending on an archive committed to the repo.
 */

import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { readZip, findEntry, decodeJson } from "../src/zip.ts";

/** Build a minimal ZIP archive from [{name, data, method}] entries. */
function makeZip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const f of files) {
    const name = Buffer.from(f.name, "utf8");
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data);
    const method = f.method ?? 8;
    const body = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 10); // time+date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, body);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(0, 12);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);

    offset += local.length + name.length + body.length;
  }

  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cdBuf, eocd]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ---------------- tests ---------------- */

const json = JSON.stringify([{ type: "text", text: "你好 MinerU" }]);
const zip = makeZip([
  { name: "abc_content_list.json", data: json, method: 8 },
  { name: "abc_content_list_v2.json", data: "[]", method: 8 },
  { name: "layout.json", data: JSON.stringify({ pdf_info: [{ page_size: [612, 792] }] }), method: 0 },
  { name: "images/fig1.jpg", data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), method: 0 },
  { name: "folder/", data: "", method: 0 },
]);

const entries = await readZip(zip);
assert.equal(entries.size, 4, "directory entries are skipped");
assert.deepEqual(
  [...entries.keys()].sort(),
  ["abc_content_list.json", "abc_content_list_v2.json", "images/fig1.jpg", "layout.json"],
);

const cl = findEntry(entries, (n) => n.endsWith("content_list.json"));
assert.equal(cl.name, "abc_content_list.json", "v1 content_list wins over v2");
assert.equal(decodeJson(cl.data)[0].text, "你好 MinerU", "UTF-8 survives deflate");

const stored = decodeJson(findEntry(entries, (n) => n.endsWith("layout.json")).data);
assert.equal(stored.pdf_info[0].page_size[0], 612);

assert.deepEqual([...entries.get("images/fig1.jpg")], [0xff, 0xd8, 0xff, 0xe0]);

await assert.rejects(() => readZip(Buffer.from("not a zip at all")), /ZIP/);

// BOM handling: MinerU occasionally writes a UTF-8 BOM in front of JSON.
const bomZip = makeZip([
  {
    name: "bom_content_list.json",
    data: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("[]")]),
    method: 0,
  },
]);
assert.deepEqual(decodeJson(findEntry(await readZip(bomZip), (n) => n.endsWith(".json")).data), []);

console.log("zip tests passed");
