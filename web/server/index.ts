/**
 * PaperGo Web — HTTP server (zero runtime dependencies).
 *
 * Routes
 *   POST   /api/papers                     upload a PDF (raw body + x-filename)
 *   GET    /api/papers                     { papers, jobs } for the home page
 *   GET    /api/papers/:id                 job status
 *   DELETE /api/papers/:id                 drop from cache
 *   GET    /api/papers/:id/result.zip      the MinerU archive
 *   GET    /api/papers/:id/translation     cached AI translation
 *   PUT    /api/papers/:id/translation     save AI translation
 *   DELETE /api/papers/:id/translation     drop it
 *   GET    /api/settings                   config with secrets masked
 *   PUT    /api/settings                   update config
 *   POST   /api/translate                  SSE proxy → LLM (key stays server-side)
 *   GET    /*                              static app from dist/public
 */

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";

import {
  getConfig,
  initConfig,
  loadConfig,
  publicConfig,
  saveConfig,
} from "./config";
import { JobManager } from "./jobs";
import { runVisionRepair } from "./repair";

const __dir = __dirname;
const DATA_DIR = process.env.DATA_DIR || join(__dir, "..", "data");
const PUBLIC_DIR = join(__dir, "public");
const PORT = Number(process.env.PORT || 8780);
const HOST = process.env.HOST || "0.0.0.0";
const MAX_UPLOAD = 300 * 1024 * 1024; // 300 MB is far above any real paper

const jobs = new JobManager(DATA_DIR);
initConfig(process.env.CONFIG_PATH || join(__dir, "..", "config.json"));

/* ---------------- helpers ---------------- */

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": buf.length,
  });
  res.end(buf);
}

async function readJson(
  req: IncomingMessage,
  limitBytes = 1024 * 1024,
): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limitBytes) throw new Error("请求体过大");
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".zip": "application/zip",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
};

/* ---------------- API ---------------- */

async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<void> {
  const method = req.method || "GET";

  // ---- upload ----
  if (method === "POST" && path === "/api/papers") {
    const fileName = decodeURIComponent(
      String(req.headers["x-filename"] || "paper.pdf"),
    );
    const tmp = join(DATA_DIR, "tmp", `upload-${randomUUID()}`);
    await mkdir(dirname(tmp), { recursive: true });
    let size = 0;
    try {
      await pipeline(
        req,
        async function* (source) {
          for await (const chunk of source) {
            size += (chunk as Buffer).length;
            if (size > MAX_UPLOAD) throw new Error("文件超过 300MB 上限");
            yield chunk as Buffer;
          }
        },
        createWriteStream(tmp),
      );
    } catch (e) {
      await rm(tmp, { force: true });
      if (String((e as Error).message).includes("300MB"))
        return sendJson(res, 413, { error: "文件超过 300MB 上限" });
      return sendJson(res, 400, { error: "上传失败" });
    }
    if (size === 0) {
      await rm(tmp, { force: true });
      return sendJson(res, 400, { error: "空文件" });
    }
    const id = await jobs.submit(tmp, fileName);
    return sendJson(res, 200, { id });
  }

  // ---- list (papers + in-flight jobs) ----
  if (method === "GET" && path === "/api/papers") {
    const papers = await jobs.listPapers();
    const active = await jobs.recentJobs();
    return sendJson(res, 200, { papers, jobs: active });
  }

  // ---- settings ----
  if (method === "GET" && path === "/api/settings") {
    return sendJson(res, 200, publicConfig());
  }
  if (method === "PUT" && path === "/api/settings") {
    const patch = await readJson(req);
    await saveConfig(patch);
    return sendJson(res, 200, publicConfig());
  }

  // ---- model discovery (key never leaves the server) ----
  if (method === "POST" && path === "/api/models") {
    const body = await readJson(req);
    const cfg = getConfig();
    const key = String(body?.apiKey || "").trim() || cfg.aiApiKey;
    if (!key)
      return sendJson(res, 400, {
        error: "请先填写 AI API Key，再获取模型列表",
      });
    const base = String(body?.baseUrl || cfg.aiBaseUrl || "")
      .trim()
      .replace(/\/$/, "");
    if (!base) return sendJson(res, 400, { error: "AI Base URL 为空" });
    let parsed: URL;
    try {
      parsed = new URL(base);
      if (!/^https?:$/.test(parsed.protocol)) throw new Error("bad protocol");
    } catch {
      return sendJson(res, 400, {
        error: "AI Base URL 不是有效的 http(s) 地址",
      });
    }
    try {
      const upstream = await fetch(`${base}/models`, {
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!upstream.ok)
        return sendJson(res, 502, {
          error: `获取模型失败 HTTP ${upstream.status}：${(await upstream.text()).slice(0, 200)}`,
        });
      const payload: any = await upstream.json();
      const rows = Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.models)
          ? payload.models
          : [];
      const models: string[] = [
        ...new Set<string>(
          rows
            .map((row: any) =>
              typeof row === "string" ? row : String(row?.id || "").trim(),
            )
            .filter(Boolean),
        ),
      ].sort((a, b) => a.localeCompare(b));
      return sendJson(res, 200, { models });
    } catch (e) {
      return sendJson(res, 502, {
        error: `获取模型失败：${(e as Error).message}`,
      });
    }
  }

  // ---- translate (SSE proxy) ----
  if (method === "POST" && path === "/api/translate") {
    const body = await readJson(req);
    const cfg = getConfig();
    if (!cfg.aiApiKey)
      return sendJson(res, 400, { error: "尚未配置 AI API Key（设置里填写）" });
    if (!body?.system || !body?.user)
      return sendJson(res, 400, { error: "缺少 system/user 提示词" });

    const ac = new AbortController();
    req.on("close", () => ac.abort());
    let upstream: Response;
    try {
      upstream = await fetch(
        `${String(cfg.aiBaseUrl).replace(/\/$/, "")}/chat/completions`,
        {
          method: "POST",
          signal: ac.signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${cfg.aiApiKey}`,
            Accept: "text/event-stream",
          },
          body: JSON.stringify({
            model: cfg.aiModelId,
            messages: [
              { role: "system", content: body.system },
              { role: "user", content: body.user },
            ],
            max_tokens: Number(body.maxTokens) || cfg.aiMaxTokens,
            temperature:
              body.temperature === undefined
                ? cfg.aiTemperature
                : Number(body.temperature),
            stream: true,
            ...(cfg.aiReasoningEffort && cfg.aiReasoningEffort !== "default"
              ? { reasoning_effort: cfg.aiReasoningEffort }
              : {}),
          }),
        },
      );
    } catch (e) {
      if (ac.signal.aborted) return; // client went away
      return sendJson(res, 502, {
        error: `AI 请求失败：${(e as Error).message}`,
      });
    }
    if (!upstream.ok || !upstream.body) {
      const text = await upstream.text().catch(() => "");
      return sendJson(res, 502, {
        error: `AI 调用失败 HTTP ${upstream.status}: ${text.slice(0, 300)}`,
      });
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    try {
      for await (const chunk of upstream.body) {
        if (!res.write(chunk)) {
          await new Promise<void>((r) => res.once("drain", r));
        }
      }
    } catch {
      /* upstream aborted mid-stream */
    }
    res.end();
    return;
  }

  // ---- per-paper routes ----
  const paperMatch = path.match(/^\/api\/papers\/([a-f0-9]{64})(?:\/(.*))?$/);
  if (paperMatch) {
    const id = paperMatch[1];
    const sub = paperMatch[2] || "";

    if (method === "GET" && sub === "") {
      const status = await jobs.status(id);
      if (!status) return sendJson(res, 404, { error: "没有这条记录" });
      return sendJson(res, 200, status);
    }
    if (method === "DELETE" && sub === "") {
      await jobs.deletePaper(id);
      return sendJson(res, 200, { ok: true });
    }
    if (method === "GET" && sub === "result.zip") {
      const file = await jobs.zipFilePath(id);
      if (!file) return sendJson(res, 404, { error: "解析结果尚未就绪" });
      const s = await stat(file);
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Length": s.size,
      });
      createReadStream(file).pipe(res);
      return;
    }
    if (method === "GET" && sub === "translation") {
      const record = await jobs.getTranslation(id);
      return sendJson(res, 200, record || null);
    }
    if (method === "GET" && sub === "repairs") {
      const repairs = await jobs.getRepairs(id);
      return sendJson(res, 200, repairs);
    }
    if (method === "POST" && sub === "repair") {
      const payload = await readJson(req, 8 * 1024 * 1024);
      if (!payload?.image?.startsWith("data:image/"))
        return sendJson(res, 400, { error: "缺少有效的 PDF 截图" });
      if (!Number.isFinite(payload?.blockId))
        return sendJson(res, 400, { error: "无效的内容块" });
      const record = await runVisionRepair(payload);
      await jobs.saveRepair(id, record);
      return sendJson(res, 200, record);
    }
    if (method === "POST" && sub === "translate") {
      const payload = await readJson(req, 4 * 1024 * 1024);
      const job = await jobs.startTranslation(id, payload);
      return sendJson(res, 200, job);
    }
    if (method === "GET" && sub === "translate") {
      const job = await jobs.getTranslationJob(id);
      if (!job) return sendJson(res, 404, { error: "没有翻译任务" });
      return sendJson(res, 200, job);
    }
    if (method === "PUT" && sub === "translation") {
      const record = await readJson(req, 8 * 1024 * 1024);
      if (!record?.key)
        return sendJson(res, 400, { error: "缺少 translation key" });
      await jobs.saveTranslation(id, record);
      return sendJson(res, 200, { ok: true });
    }
    if (method === "DELETE" && sub === "translation") {
      await jobs.clearTranslation(id);
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: "未知接口" });
  }

  sendJson(res, 404, { error: "未知接口" });
}

/* ---------------- static ---------------- */

async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<void> {
  if (!existsSync(PUBLIC_DIR)) {
    return sendJson(res, 503, {
      error: "前端未构建：先运行 npm run web:build",
    });
  }
  const root = resolve(PUBLIC_DIR);
  let filePath = resolve(join(root, normalize(path)));
  if (!filePath.startsWith(root + sep) && filePath !== root) {
    return sendJson(res, 403, { error: "forbidden" });
  }
  let isIndex = false;
  try {
    const s = await stat(filePath);
    if (s.isDirectory()) throw new Error("dir");
  } catch {
    // Unknown path without a file extension → SPA entry (hash routes).
    if (!/\.[a-z0-9]+$/i.test(filePath)) {
      filePath = join(root, "index.html");
      isIndex = true;
    } else {
      return sendJson(res, 404, { error: "not found" });
    }
  }
  const ext = filePath.slice(filePath.lastIndexOf(".")).toLowerCase();
  // Shell and app bundles change on every build — never let a stale tab keep
  // the previous UI after a rebuild.
  const noStore = isIndex || ext === ".css" || ext === ".js";
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": noStore
      ? "no-store, no-cache, must-revalidate"
      : "public, max-age=3600",
    ...(noStore ? { Pragma: "no-cache", Expires: "0" } : {}),
  });
  createReadStream(filePath).pipe(res);
}

/* ---------------- boot ---------------- */

const server = createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (path.startsWith("/api/")) {
    handleApi(req, res, decodeURIComponent(path)).catch((e) => {
      if (!res.headersSent) sendJson(res, 500, { error: String(e) });
      else res.end();
    });
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { error: "method not allowed" });
  }
  serveStatic(req, res, path).catch(() => {
    if (!res.headersSent) sendJson(res, 500, { error: "static error" });
  });
});

async function main(): Promise<void> {
  await loadConfig();
  await jobs.init();
  void jobs.sweepTmp();

  server.listen(PORT, HOST, () => {
    const cfg = getConfig();
    console.log(`PaperGo Web → http://${HOST}:${PORT}`);
    if (!cfg.mineruToken)
      console.log("提示：尚未配置 MinerU Token，打开网页右上角「设置」填写");
  });
}

void main();
