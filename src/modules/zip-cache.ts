/**
 * Download + unzip MinerU results, with a per-PDF cache keyed on file
 * size+mtime so we don't re-parse on every open (MinerU free tier: 2000 pp/day).
 */

const CACHE_DIR_NAME = "mineru-viewer-cache";

function getCacheRoot(): string {
  return PathUtils.join(Zotero.DataDirectory.dir, CACHE_DIR_NAME);
}

async function ensureDir(path: string): Promise<void> {
  try {
    await IOUtils.makeDirectory(path, {
      createAncestors: true,
      ignoreExisting: true,
    });
  } catch {
    /* dir may already exist */
  }
}

/** Cache key: size + mtime (seconds). Stronger than mtime alone so two
 *  different PDFs that share the same second don't collide. */
async function pdfHash(pdfPath: string): Promise<string> {
  const stat = (await IOUtils.stat(pdfPath)) as {
    size?: number;
    lastModified?: number;
  };
  const size = Number(stat.size ?? 0);
  const mtimeSec = Math.floor((stat.lastModified || 0) / 1000);
  return `${size}_${mtimeSec}`;
}

/** Extract a zip (nsIZipReader) into destDir. All needed subdirs are created
 *  (asynchronously) BEFORE the synchronous extract loop, because nsIZipReader
 *  .extract requires the parent directory to already exist. */
async function unzip(zipPath: string, destDir: string): Promise<void> {
  const zipReader = Components.classes[
    "@mozilla.org/libjar/zip-reader;1"
  ].createInstance(Components.interfaces.nsIZipReader);
  zipReader.open(Zotero.File.pathToFile(zipPath));
  zipReader.test(null);

  const entries: string[] = [];
  const dirs = new Set<string>();
  const it = zipReader.findEntries("*");
  while (it.hasMore()) {
    const entry: string = it.getNext();
    if (entry.endsWith("/")) continue; // directory entry
    entries.push(entry);
    const parts = entry.split("/");
    for (let i = 1; i < parts.length; i++) {
      dirs.add(PathUtils.join(destDir, ...parts.slice(0, i)));
    }
  }

  // create all subdirectories first (async)
  for (const d of dirs) {
    await ensureDir(d);
  }

  // extract files (sync — dirs now exist)
  for (const entry of entries) {
    const target = PathUtils.join(destDir, ...entry.split("/"));
    zipReader.extract(entry, Zotero.File.pathToFile(target));
  }
  zipReader.close();
}

/** Download the result zip and extract it into the cache dir. */
export async function downloadAndUnzip(
  zipUrl: string,
  destDir: string,
): Promise<void> {
  const resp = await Zotero.HTTP.request("GET", zipUrl, {
    responseType: "arraybuffer",
  });
  const zipBytes = new Uint8Array(resp.response as ArrayBuffer);
  const tmpZip = PathUtils.join(
    Zotero.getTempDirectory().path,
    `mineru_${Date.now()}.zip`,
  );
  await IOUtils.write(tmpZip, zipBytes);
  await ensureDir(destDir);
  await unzip(tmpZip, destDir);
  await IOUtils.remove(tmpZip);
}

export interface ExtractedData {
  cacheDir: string;
  contentList: any[];
  layout: any;
  blockList: any | null;
  originPdfPath: string;
  dataDirName: string;
}

/** Recursively list all files under dir. */
async function listFiles(dir: string): Promise<string[]> {
  let kids: string[];
  try {
    kids = await IOUtils.getChildren(dir);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const k of kids) {
    // FileInfo has no `type` field; detect directories by checking children.
    let isDir = false;
    try {
      isDir = await IOUtils.hasChildren(k);
    } catch {
      /* not a directory or inaccessible */
    }
    if (isDir) files.push(...(await listFiles(k)));
    else files.push(k);
  }
  return files;
}

/** Find a file under cacheDir whose path ends with the given suffix.
 *  Prefers v1 content_list over _v2. */
async function findFile(
  cacheDir: string,
  suffix: string,
): Promise<string | null> {
  const all = await listFiles(cacheDir);
  const matches = all.filter((f) => f.endsWith(suffix));
  // sort: _v2 entries last
  matches.sort((a, b) => {
    const av = a.includes("_v2") ? 1 : 0;
    const bv = b.includes("_v2") ? 1 : 0;
    return av - bv;
  });
  return matches[0] || null;
}

export async function readExtractedData(
  cacheDir: string,
): Promise<ExtractedData> {
  const clPath = await findFile(cacheDir, "_content_list.json");
  if (!clPath) throw new Error("content_list.json not found in MinerU output");
  const layoutPath = await findFile(cacheDir, "layout.json");
  if (!layoutPath) throw new Error("layout.json not found in MinerU output");
  const pdfPath = await findFile(cacheDir, "_origin.pdf");

  const clBytes = await IOUtils.read(clPath);
  const layoutBytes = await IOUtils.read(layoutPath);
  const contentList = JSON.parse(new TextDecoder().decode(clBytes));
  const layout = JSON.parse(new TextDecoder().decode(layoutBytes));

  // block_list.json contains MinerU's mergeConnections — the authoritative
  // merge-pair data. Optional; falls back to heuristic if absent.
  let blockList: any | null = null;
  const blPath = await findFile(cacheDir, "block_list.json");
  if (blPath) {
    try {
      const blBytes = await IOUtils.read(blPath);
      blockList = JSON.parse(new TextDecoder().decode(blBytes));
    } catch {
      blockList = null;
    }
  }

  const dataDirName = PathUtils.filename(cacheDir);

  return {
    cacheDir,
    contentList,
    layout,
    blockList,
    originPdfPath: pdfPath || "",
    dataDirName,
  };
}

export async function getCachedExtract(
  pdfPath: string,
): Promise<ExtractedData | null> {
  const hash = await pdfHash(pdfPath);
  const cacheDir = PathUtils.join(getCacheRoot(), hash);
  if (!(await IOUtils.exists(PathUtils.join(cacheDir, ".done")))) return null;
  return readExtractedData(cacheDir);
}

/** Remove a directory and all its contents. No-op if it doesn't exist. */
async function removeDir(path: string): Promise<void> {
  try {
    // IOUtils.remove accepts { recursive: true } at runtime (Firefox 102+),
    // but the zotero-types declaration omits the second arg.
    await (IOUtils.remove as any)(path, { recursive: true });
  } catch {
    /* dir may not exist yet */
  }
}

/** Wipe the on-disk MinerU cache for a PDF (force re-parse). */
export async function clearExtractCache(pdfPath: string): Promise<void> {
  const hash = await pdfHash(pdfPath);
  const cacheDir = PathUtils.join(getCacheRoot(), hash);
  ztoolkit.log("[MinerU] clearExtractCache:", cacheDir);
  await removeDir(cacheDir);
}

export async function extractAndCache(
  pdfPath: string,
  zipUrl: string,
): Promise<ExtractedData> {
  const hash = await pdfHash(pdfPath);
  const cacheDir = PathUtils.join(getCacheRoot(), hash);
  // Clean any previous extraction in this cache slot. MinerU zip files
  // contain UUID-prefixed names (e.g. abc123_content_list.json); a re-parse
  // produces different UUIDs, so stale files would shadow the new results
  // in findFile() if left in place.
  await removeDir(cacheDir);
  await ensureDir(cacheDir);
  await downloadAndUnzip(zipUrl, cacheDir);
  await IOUtils.write(PathUtils.join(cacheDir, ".done"), new Uint8Array([1]));
  return readExtractedData(cacheDir);
}
