/**
 * Job manager: PDF in, MinerU result out, cached forever on disk.
 *
 * Cache layout under web/data/:
 *
 *   cache/<sha256>/result.zip      the MinerU archive, verbatim
 *   cache/<sha256>/meta.json       { fileName, fileSize, title, numPages, … }
 *   cache/<sha256>/translation.json  AI translation (single entry, keyed)
 *   jobs/<sha256>.json             last known job state (survives restarts)
 *   tmp/                           in-flight uploads / downloads
 *
 * The paper id is the SHA-256 of the uploaded bytes, so re-uploading the same
 * PDF is free — exactly the guarantee the Zotero plugin gives via
 * <size>_<mtime>, minus the mtime false-miss.
 */

import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { getConfig } from "./config";
import {
  downloadZip,
  pollBatchTask,
  submitFileTask,
  type MinerUProgress,
} from "./mineru";
import { decodeJson, findEntry, readZip } from "./unzip";
import {
  runTranslationTask,
  type TranslationJobState,
  type TranslationRecord,
  type TranslationStartPayload,
} from "./translation";
import type { RepairRecord } from "./repair";

export interface PaperMeta {
  id: string;
  fileName: string;
  fileSize: number;
  title: string;
  numPages: number;
  createdAt: number;
  zipSize: number;
}

export interface JobState {
  id: string;
  fileName: string;
  fileSize: number;
  status: "queued" | "running" | "done" | "error";
  phase: string;
  pct?: number;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export class JobManager {
  private dataDir: string;
  private jobs = new Map<string, JobState>();
  private translationJobs = new Map<string, TranslationJobState>();
  private queue: string[] = [];
  private running = false;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  /* ---------------- paths ---------------- */

  private get cacheDir() {
    return join(this.dataDir, "cache");
  }
  private get jobsDir() {
    return join(this.dataDir, "jobs");
  }
  private get tmpDir() {
    return join(this.dataDir, "tmp");
  }
  paperDir(id: string) {
    return join(this.cacheDir, id);
  }
  private zipPath(id: string) {
    return join(this.paperDir(id), "result.zip");
  }
  private metaPath(id: string) {
    return join(this.paperDir(id), "meta.json");
  }
  private jobPath(id: string) {
    return join(this.jobsDir, `${id}.json`);
  }
  private translationPath(id: string) {
    return join(this.paperDir(id), "translation.json");
  }
  private translationJobPath(id: string) {
    return join(this.paperDir(id), "translation_job.json");
  }
  private repairsPath(id: string) {
    return join(this.paperDir(id), "repairs.json");
  }

  async init(): Promise<void> {
    await mkdir(this.cacheDir, { recursive: true });
    await mkdir(this.jobsDir, { recursive: true });
    await mkdir(this.tmpDir, { recursive: true });
    // Anything mid-flight when the server stopped cannot be resumed: MinerU
    // batch state is not durable across our restarts.
    let entries: string[] = [];
    try {
      entries = await readdir(this.jobsDir);
    } catch {
      /* empty */
    }
    for (const f of entries) {
      if (!f.endsWith(".json")) continue;
      try {
        const job = JSON.parse(await readFile(join(this.jobsDir, f), "utf8"));
        if (job.status === "queued" || job.status === "running") {
          job.status = "error";
          job.error = "服务重启导致任务中断，请重新上传";
          job.updatedAt = Date.now();
          await writeFile(join(this.jobsDir, f), JSON.stringify(job));
        }
        this.jobs.set(job.id, job);
      } catch {
        /* unreadable job file — ignore */
      }
    }

    // Translation jobs are durable too. A provider request cannot be resumed
    // after a server restart, so surface an explicit retryable error instead
    // of leaving the UI spinning forever.
    let paperDirs: string[] = [];
    try {
      paperDirs = await readdir(this.cacheDir);
    } catch {
      /* empty */
    }
    for (const id of paperDirs) {
      try {
        const job = JSON.parse(
          await readFile(this.translationJobPath(id), "utf8"),
        ) as TranslationJobState;
        if (job.status === "queued" || job.status === "running") {
          job.status = "error";
          job.error = "服务重启导致后台翻译中断，请重试";
          job.phase = "翻译中断";
          job.updatedAt = Date.now();
          await writeFile(this.translationJobPath(id), JSON.stringify(job));
        }
        this.translationJobs.set(id, job);
      } catch {
        /* no translation job for this paper */
      }
    }
  }

  /* ---------------- submit ---------------- */

  /**
   * Stage an uploaded PDF (already written to tmpPath by the HTTP layer),
   * hash it, and start (or shortcut) its job. Returns the paper id.
   */
  async submit(tmpPath: string, fileName: string): Promise<string> {
    const bytes = await readFile(tmpPath);
    const id = createHash("sha256").update(bytes).digest("hex");
    const fileSize = bytes.byteLength;

    // Take ownership of the HTTP layer's temp file under the paper id so the
    // pipeline (and a restart-sweep) can find it deterministically.
    const staged = join(this.tmpDir, `${id}.upload`);
    await copyFile(tmpPath, staged);
    await rm(tmpPath, { force: true });

    const existing = await this.readJob(id);
    const job: JobState =
      existing && existing.status !== "error"
        ? { ...existing, updatedAt: Date.now() }
        : {
            id,
            fileName,
            fileSize,
            status: "queued",
            phase: "排队中",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
    this.jobs.set(id, job);
    await this.writeJob(job);

    // Cache hit: nothing to upload, nothing to pay for.
    if (await this.isCached(id)) {
      await this.finish(id, job);
      return id;
    }
    if (!this.queue.includes(id)) this.queue.push(id);
    void this.drain();
    return id;
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const id = this.queue.shift();
        if (!id) break;
        await this.process(id);
      }
    } finally {
      this.running = false;
    }
  }

  private async isCached(id: string): Promise<boolean> {
    try {
      const s = await stat(this.zipPath(id));
      return s.size > 0;
    } catch {
      return false;
    }
  }

  /* ---------------- pipeline ---------------- */

  private async process(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    // Re-check the cache: a previous run (or another tab) may have finished it.
    if (await this.isCached(id)) {
      await this.finish(id, job);
      return;
    }
    const cfg = getConfig();
    if (!cfg.mineruToken) {
      await this.fail(id, job, "尚未配置 MinerU Token（打开右上角设置填写）");
      return;
    }

    await this.update(id, job, {
      status: "running",
      phase: "上传 PDF",
      pct: 0,
    });
    const opts = {
      token: cfg.mineruToken,
      modelVersion: cfg.mineruModelVersion,
      language: cfg.mineruLanguage,
      isOcr: cfg.mineruOcr,
      enableTable: cfg.mineruTable,
      enableFormula: cfg.mineruFormula,
    };
    const onProgress: MinerUProgress = (phase, detail) => {
      const cur = this.jobs.get(id);
      if (!cur || cur.status !== "running") return;
      void this.update(
        id,
        cur,
        { phase, pct: detail?.pct },
        /* persist */ false,
      );
    };

    const tmpZip = join(this.tmpDir, `${id}.zip.tmp`);
    try {
      const batchId = await submitFileTask(
        join(this.tmpDir, `${id}.upload`),
        job.fileName || "paper.pdf",
        opts,
        onProgress,
      );
      const zipUrl = await pollBatchTask(
        batchId,
        { token: opts.token },
        (p, d) => onProgress(p, d),
      );
      await mkdir(this.paperDir(id), { recursive: true });
      await downloadZip(zipUrl, tmpZip, onProgress);
      await this.update(id, job, { phase: "整理缓存" }, false);
      await this.writeMeta(id, job);
      await copyFile(tmpZip, this.zipPath(id));
      await rm(tmpZip, { force: true });
      await this.finish(id, job);
    } catch (e) {
      await rm(tmpZip, { force: true });
      await this.fail(id, job, (e as Error).message || String(e));
    }
  }

  /** Read title + page count out of the archive and persist meta.json. */
  private async writeMeta(id: string, job: JobState): Promise<void> {
    let title = job.fileName || "未命名论文";
    let numPages = 0;
    try {
      const entries = readZip(
        await readFile(join(this.tmpDir, `${id}.zip.tmp`)),
        {
          skipImages: true,
        },
      );
      const contentEntry = findEntry(
        entries,
        (n) => n.endsWith("_content_list.json") || n === "content_list.json",
      );
      const layoutEntry = findEntry(entries, (n) => n.endsWith("layout.json"));
      if (contentEntry) {
        const list = decodeJson<any[]>(contentEntry.data);
        // MinerU v1 marks the paper title as type:"text" with text_level:"1"
        // (some versions emit type:"title"); fall back to the first text block.
        const first =
          list.find((x) => x?.type === "title" && x?.text) ||
          list.find(
            (x) =>
              x?.type === "text" &&
              String(x?.text_level ?? "") === "1" &&
              x?.text,
          ) ||
          list.find((x) => x?.type === "text" && x?.text);
        if (first?.text) title = String(first.text).slice(0, 200);
      }
      if (layoutEntry) {
        const layout = decodeJson<any>(layoutEntry.data);
        numPages = Array.isArray(layout?.pdf_info) ? layout.pdf_info.length : 0;
      }
    } catch {
      /* metadata is best-effort; the zip is still valid */
    }
    const meta: PaperMeta = {
      id,
      fileName: job.fileName,
      fileSize: job.fileSize,
      title,
      numPages,
      createdAt: Date.now(),
      zipSize: 0,
    };
    await writeFile(this.metaPath(id), JSON.stringify(meta, null, 2));
  }

  /* ---------------- state helpers ---------------- */

  private async readJob(id: string): Promise<JobState | null> {
    try {
      return JSON.parse(await readFile(this.jobPath(id), "utf8"));
    } catch {
      return null;
    }
  }

  private async writeJob(job: JobState): Promise<void> {
    this.jobs.set(job.id, job);
    await writeFile(this.jobPath(job.id), JSON.stringify(job));
  }

  private async update(
    id: string,
    job: JobState,
    patch: Partial<JobState>,
    persist = true,
  ): Promise<void> {
    const next = { ...job, ...patch, updatedAt: Date.now() };
    this.jobs.set(id, next);
    if (persist) await writeFile(this.jobPath(id), JSON.stringify(next));
  }

  private async finish(id: string, job: JobState): Promise<void> {
    await rm(join(this.tmpDir, `${id}.upload`), { force: true });
    const zipSize = await stat(this.zipPath(id))
      .then((s) => s.size)
      .catch(() => 0);
    const meta = await this.readMeta(id);
    if (meta) {
      meta.zipSize = zipSize;
      await writeFile(this.metaPath(id), JSON.stringify(meta, null, 2));
    }
    await this.update(id, job, {
      status: "done",
      phase: "完成",
      pct: 100,
      error: undefined,
    });
  }

  private async fail(id: string, job: JobState, error: string): Promise<void> {
    await rm(join(this.tmpDir, `${id}.upload`), { force: true });
    await this.update(id, job, { status: "error", phase: "失败", error });
  }

  private async readMeta(id: string): Promise<PaperMeta | null> {
    try {
      return JSON.parse(await readFile(this.metaPath(id), "utf8"));
    } catch {
      return null;
    }
  }

  /* ---------------- queries ---------------- */

  /** Job status for one paper; cached papers report done even with no job file. */
  async status(id: string): Promise<JobState | null> {
    const job = this.jobs.get(id) || (await this.readJob(id));
    if (job) return job;
    if (await this.isCached(id)) {
      const meta = await this.readMeta(id);
      return {
        id,
        fileName: meta?.fileName || "",
        fileSize: meta?.fileSize || 0,
        status: "done",
        phase: "完成",
        pct: 100,
        createdAt: meta?.createdAt || 0,
        updatedAt: meta?.createdAt || 0,
      };
    }
    return null;
  }

  async listPapers(): Promise<PaperMeta[]> {
    let dirs: string[];
    try {
      dirs = await readdir(this.cacheDir);
    } catch {
      return [];
    }
    const out: PaperMeta[] = [];
    for (const id of dirs) {
      const meta = await this.readMeta(id);
      if (meta) out.push(meta);
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    return out;
  }

  /**
   * Jobs the home page still cares about: in-flight ones, plus failures from
   * the last 10 minutes so a refreshed tab can show "重试" instead of silence.
   */
  async recentJobs(): Promise<JobState[]> {
    const cutoff = Date.now() - 10 * 60_000;
    return [...this.jobs.values()]
      .filter(
        (j) =>
          j.status === "queued" ||
          j.status === "running" ||
          (j.status === "error" && j.updatedAt > cutoff),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async deletePaper(id: string): Promise<void> {
    this.jobs.delete(id);
    this.translationJobs.delete(id);
    this.queue = this.queue.filter((x) => x !== id);
    await rm(this.paperDir(id), { recursive: true, force: true });
    await rm(this.jobPath(id), { force: true });
  }

  async zipFilePath(id: string): Promise<string | null> {
    return (await this.isCached(id)) ? this.zipPath(id) : null;
  }

  /* ---------------- background translation ---------------- */

  async startTranslation(
    id: string,
    payload: TranslationStartPayload,
  ): Promise<TranslationJobState> {
    if (!(await this.isCached(id))) throw new Error("论文尚未解析完成");
    const existing =
      this.translationJobs.get(id) || (await this.readTranslationJob(id));
    if (
      existing &&
      (existing.status === "queued" ||
        existing.status === "running" ||
        (existing.status === "done" && existing.key === payload.cache.key))
    )
      return existing;

    const job: TranslationJobState = {
      paperId: id,
      status: "queued",
      key: payload.cache.key,
      modelId: payload.cache.modelId,
      totalBlocks: payload.totalBlocks,
      completedBlocks: 0,
      phase: "等待开始",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.translationJobs.set(id, job);
    await this.writeTranslationJob(job);
    void this.runTranslationJob(id, job, payload);
    return job;
  }

  async getTranslationJob(id: string): Promise<TranslationJobState | null> {
    return this.translationJobs.get(id) || this.readTranslationJob(id);
  }

  async recentTranslationJobs(): Promise<TranslationJobState[]> {
    const cutoff = Date.now() - 10 * 60_000;
    return [...this.translationJobs.values()]
      .filter(
        (job) =>
          job.status === "queued" ||
          job.status === "running" ||
          (job.status === "error" && job.updatedAt > cutoff),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private async readTranslationJob(
    id: string,
  ): Promise<TranslationJobState | null> {
    try {
      return JSON.parse(
        await readFile(this.translationJobPath(id), "utf8"),
      ) as TranslationJobState;
    } catch {
      return null;
    }
  }

  private async writeTranslationJob(job: TranslationJobState): Promise<void> {
    this.translationJobs.set(job.paperId, job);
    await writeFile(this.translationJobPath(job.paperId), JSON.stringify(job));
  }

  private async updateTranslationJob(
    id: string,
    patch: Partial<TranslationJobState>,
    persist = true,
  ): Promise<void> {
    const current = this.translationJobs.get(id);
    if (!current) return;
    const next = { ...current, ...patch, updatedAt: Date.now() };
    this.translationJobs.set(id, next);
    if (persist)
      await writeFile(this.translationJobPath(id), JSON.stringify(next));
  }

  private async runTranslationJob(
    id: string,
    job: TranslationJobState,
    payload: TranslationStartPayload,
  ): Promise<void> {
    await this.updateTranslationJob(id, {
      status: "running",
      phase: "正在翻译",
      completedBlocks: 0,
      error: undefined,
    });
    try {
      const record = await runTranslationTask(
        payload,
        (completedBlocks, totalBlocks) => {
          void this.updateTranslationJob(
            id,
            { completedBlocks, totalBlocks, phase: "正在翻译" },
            false,
          );
        },
      );
      await this.saveTranslation(id, record);
      await this.updateTranslationJob(id, {
        status: "done",
        phase: "翻译完成",
        completedBlocks: job.totalBlocks,
        error: undefined,
      });
    } catch (e) {
      await this.updateTranslationJob(id, {
        status: "error",
        phase: "翻译失败",
        error: (e as Error).message || String(e),
      });
    }
  }

  /* ---------------- vision repair cache ---------------- */

  async getRepairs(id: string): Promise<RepairRecord[]> {
    try {
      const parsed = JSON.parse(await readFile(this.repairsPath(id), "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async saveRepair(id: string, record: RepairRecord): Promise<void> {
    const repairs = await this.getRepairs(id);
    const next = [
      ...repairs.filter((item) => item.blockId !== record.blockId),
      record,
    ];
    await mkdir(this.paperDir(id), { recursive: true });
    await writeFile(this.repairsPath(id), JSON.stringify(next));
  }

  /* ---------------- translation cache ---------------- */

  async getTranslation(id: string): Promise<TranslationRecord | null> {
    try {
      return JSON.parse(await readFile(this.translationPath(id), "utf8"));
    } catch {
      return null;
    }
  }

  async saveTranslation(id: string, record: TranslationRecord): Promise<void> {
    await mkdir(this.paperDir(id), { recursive: true });
    await writeFile(this.translationPath(id), JSON.stringify(record));
  }

  async clearTranslation(id: string): Promise<void> {
    this.translationJobs.delete(id);
    await rm(this.translationPath(id), { force: true });
    await rm(this.translationJobPath(id), { force: true });
  }

  /** Remove stale upload temp files (called on boot + lazily). */
  async sweepTmp(maxAgeMs = 6 * 3600_000): Promise<void> {
    let files: string[];
    try {
      files = await readdir(this.tmpDir);
    } catch {
      return;
    }
    const now = Date.now();
    for (const f of files) {
      try {
        const s = await stat(join(this.tmpDir, f));
        if (now - s.mtimeMs > maxAgeMs)
          await rm(join(this.tmpDir, f), { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}
