/**
 * ZIP reader for Node — port of userscript/src/zip.ts.
 *
 * Same central-directory walk; only the inflate backend changes
 * (zlib.inflateRawSync instead of DecompressionStream). The server only needs
 * the two JSON files inside a MinerU result archive to build library metadata,
 * so image entries can be skipped to keep memory flat.
 */

import { inflateRawSync } from "node:zlib";

export type ZipEntries = Map<string, Uint8Array>;

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;

function findEocd(dv: DataView, len: number): number {
  const min = Math.max(0, len - 65558); // 22-byte record + max 64KiB comment
  for (let i = len - 22; i >= min; i--) {
    if (dv.getUint32(i, true) === EOCD_SIG) return i;
  }
  return -1;
}

export interface ReadZipOptions {
  /** Skip image/* payloads (kept as names only) — metadata reads don't need them. */
  skipImages?: boolean;
}

function isImageName(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(name);
}

export function readZip(
  input: Uint8Array,
  opts: ReadZipOptions = {},
): ZipEntries {
  const u8 = input;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const eocd = findEocd(dv, u8.byteLength);
  if (eocd < 0) throw new Error("不是有效的 ZIP：找不到中央目录");

  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const out: ZipEntries = new Map();

  for (let n = 0; n < count; n++) {
    if (dv.getUint32(off, true) !== CD_SIG) throw new Error("ZIP 中央目录损坏");
    const method = dv.getUint16(off + 10, true);
    const compSize = dv.getUint32(off + 20, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    const localOff = dv.getUint32(off + 42, true);
    const name = new TextDecoder().decode(
      u8.subarray(off + 46, off + 46 + nameLen),
    );
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;

    // Re-read sizes from the local header: some writers leave the
    // central-directory values zeroed when a data descriptor is used.
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = u8.subarray(dataStart, dataStart + compSize);

    if (method === 0) out.set(name, raw);
    else if (method === 8) {
      if (opts.skipImages && isImageName(name)) continue;
      out.set(name, inflateRawSync(raw));
    } else throw new Error(`不支持的 ZIP 压缩方式 ${method}（${name}）`);
  }
  return out;
}

/** Pick the v1 content_list (MinerU writes `<uuid>_content_list.json`). */
export function findEntry(
  entries: ZipEntries,
  predicate: (name: string) => boolean,
): { name: string; data: Uint8Array } | null {
  // Prefer v1 over v2 when both match.
  const names = [...entries.keys()].filter(predicate);
  names.sort((a, b) => Number(a.includes("_v2")) - Number(b.includes("_v2")));
  const name = names[0];
  return name ? { name, data: entries.get(name)! } : null;
}

export function decodeJson<T = any>(data: Uint8Array): T {
  // Strip a UTF-8 BOM if present.
  const bytes =
    data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf
      ? data.subarray(3)
      : data;
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}
