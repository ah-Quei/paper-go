/**
 * End-to-end test for the PaperGo web service — no MinerU token, no AI key,
 * no browser needed.
 *
 *   node web/test/e2e.mjs            # full run
 *   node web/test/e2e.mjs --keep     # keep tmp/ for inspection
 *
 * What it proves:
 *   1. upload → MinerU pipeline (against an in-process mock that speaks the
 *      real /file-urls/batch + PUT + /extract-results/batch protocol and serves
 *      a REAL MinerU result zip built from a local Zotero cache)
 *   2. sha256 cache: the same PDF uploaded twice costs exactly one MinerU job
 *   3. the served result.zip assembles into PAPER_DATA (the userscript's own
 *      assemblePaper, bundled with esbuild — same code path as the browser)
 *   4. settings round-trip with secrets masked
 *   5. translation SSE proxy + per-paper translation cache
 *   6. static shell (index.html / app.js / vendored libs)
 *
 * The seed zip comes from ~/Zotero/mineru-viewer-cache/<dir> (override with
 * SEED_CACHE=…). Without it the MinerU-path assertions are skipped.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { build } from "esbuild";
import {
  mkdir,
  mkdtemp,
  rm,
  readFile,
  writeFile,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
const KEEP = process.argv.includes("--keep");

const MOCK_PORT = 8791;
const APP_PORT = 8780;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const SEED_CACHE =
  process.env.SEED_CACHE ||
  `${process.env.HOME}/Zotero/mineru-viewer-cache/1054488_1778551220`;

let failures = 0;
function check(name, ok, detail = "") {
  const mark = ok ? "✓" : "✗";
  console.log(`  ${mark} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- seed zip ---------------- */

async function buildSeed() {
  try {
    await stat(join(SEED_CACHE, "layout.json"));
  } catch {
    console.log(
      `! seed cache not found (${SEED_CACHE}) — MinerU 链路断言将跳过`,
    );
    return null;
  }
  const work = await mkdtemp(join(tmpdir(), "papergo-seed-"));
  const zipPath = join(work, "result.zip");
  // Mirror what MinerU returns: content_list + layout + images + origin pdf.
  execSync(
    `cd "${SEED_CACHE}" && zip -qr "${zipPath}" . ` +
      `-x '.done' -x '.mineru_orig/*' -x 'translation_cache.json' ` +
      `-x 'full.md' -x 'full_zh.md' -x '*_v2.json' -x '*_model.json'`,
  );
  const pdfName = execSync(`cd "${SEED_CACHE}" && ls *_origin.pdf`)
    .toString()
    .trim();
  return { zipPath, pdfPath: join(SEED_CACHE, pdfName) };
}

/* ---------------- mock MinerU + mock LLM ---------------- */

function startMock(zipPath) {
  const state = {
    uploads: 0,
    uploadedBytes: 0,
    llmCalls: 0,
    modelCalls: 0,
    repairCalls: 0,
    lastReasoningEffort: null,
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${MOCK_PORT}`);
    const send = (obj, status = 200) => {
      const buf = Buffer.from(JSON.stringify(obj));
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(buf);
    };

    if (req.method === "POST" && url.pathname === "/api/v4/file-urls/batch") {
      return send({
        code: 0,
        data: {
          batch_id: "mock-batch",
          file_urls: [`http://127.0.0.1:${MOCK_PORT}/upload`],
        },
      });
    }
    if (req.method === "PUT" && url.pathname === "/upload") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        state.uploads++;
        state.uploadedBytes = Buffer.concat(chunks).length;
        res.writeHead(200);
        res.end("ok");
      });
      return;
    }
    if (
      req.method === "GET" &&
      url.pathname === "/api/v4/extract-results/batch/mock-batch"
    ) {
      if (state.uploads === 0 || !zipPath) {
        return send({
          code: 0,
          data: { extract_result: [{ state: "running" }] },
        });
      }
      return send({
        code: 0,
        data: {
          extract_result: [
            {
              state: "done",
              full_zip_url: `http://127.0.0.1:${MOCK_PORT}/result.zip`,
              extract_progress: { extracted_pages: 15, total_pages: 15 },
            },
          ],
        },
      });
    }
    if (req.method === "GET" && url.pathname === "/result.zip" && zipPath) {
      readFile(zipPath).then((buf) => {
        res.writeHead(200, { "Content-Type": "application/zip" });
        res.end(buf);
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      state.modelCalls++;
      return send({
        data: [
          { id: "mock-model" },
          { id: "mock-model-2" },
          { id: "mock-reasoner" },
        ],
      });
    }
    // Mock LLM: echo one <block> back per requested block id (SSE).
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const userMessage = body.messages.find((m) => m.role === "user");
        const hasImage =
          Array.isArray(userMessage?.content) &&
          userMessage.content.some((part) => part.type === "image_url");
        if (hasImage) {
          state.repairCalls++;
          await sleep(100);
          return send({
            choices: [
              {
                message: {
                  content: JSON.stringify(
                    JSON.stringify({ content: " repaired text " }),
                  ),
                },
              },
            ],
          });
        }
        const user =
          typeof userMessage?.content === "string" ? userMessage.content : "";
        state.llmCalls++;
        state.lastReasoningEffort = body.reasoning_effort || null;
        const ids = [...user.matchAll(/<block id="(\d+)"/g)].map((m) =>
          Number(m[1]),
        );
        // Make the background job observably asynchronous.
        await sleep(300);
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });
        for (const id of ids) {
          const delta = {
            choices: [
              {
                delta: { content: `<block id="${id}">【译】块 ${id}</block>` },
              },
            ],
          };
          res.write(`data: ${JSON.stringify(delta)}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
      return;
    }
    send({ error: "mock: no route" }, 404);
  });
  return new Promise((resolve) => {
    server.listen(MOCK_PORT, "127.0.0.1", () => resolve({ server, state }));
  });
}

/* ---------------- bundle a TS module for node ---------------- */

async function bundleForNode(entry, outName) {
  const work = await mkdtemp(join(tmpdir(), "papergo-bundle-"));
  const outfile = join(work, outName);
  await build({
    entryPoints: [join(repo, entry)],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    logLevel: "warning",
  });
  return { mod: await import(pathToFileURL(outfile).href), work };
}

/* ---------------- main ---------------- */

async function main() {
  const seed = await buildSeed();
  const { server: mock, state } = await startMock(seed?.zipPath ?? null);

  const tmp = join(here, "tmp", `e2e-${Date.now()}`);
  const dataDir = join(tmp, "data");
  await mkdir(dataDir, { recursive: true });

  // Server config: point both MinerU and the LLM at the mock.
  await writeFile(
    join(tmp, "config.json"),
    JSON.stringify(
      {
        mineruToken: "mock-token",
        aiBaseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
        aiApiKey: "mock-ai-key",
        aiModelId: "mock-model",
        aiReasoningEffort: "low",
        aiContextWindow: 0,
      },
      null,
      2,
    ),
  );

  const child = spawn(process.execPath, [join(repo, "web/dist/server.cjs")], {
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      HOST: "127.0.0.1",
      DATA_DIR: dataDir,
      CONFIG_PATH: join(tmp, "config.json"),
      MINERU_API_BASE: `http://127.0.0.1:${MOCK_PORT}/api/v4`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

  try {
    // wait for boot
    let up = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${BASE}/api/papers`);
        if (r.ok) {
          up = true;
          break;
        }
      } catch {
        /* not yet */
      }
      await sleep(250);
    }
    check("服务器启动", up);

    /* ---- 1. empty library ---- */
    const empty = await (await fetch(`${BASE}/api/papers`)).json();
    check(
      "初始论文库为空",
      empty.papers.length === 0 && empty.jobs.length === 0,
    );

    /* ---- 2. settings ---- */
    const settings = await (await fetch(`${BASE}/api/settings`)).json();
    check(
      "设置密钥被掩码",
      settings.aiApiKey.startsWith("****") &&
        !settings.aiApiKey.includes("mock-ai-key") &&
        settings.aiApiKeySet === true,
      `aiApiKey=${settings.aiApiKey}`,
    );
    check(
      "高级 AI 设置可读取",
      settings.aiReasoningEffort === "low" && settings.aiContextWindow === 0,
    );
    const saved = await (
      await fetch(`${BASE}/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          aiModelId: "mock-model-2",
          aiApiKey: "",
          aiReasoningEffort: "medium",
          aiContextWindow: 128000,
        }),
      })
    ).json();
    check(
      "PUT 更新 + 空密钥保持原值",
      saved.aiModelId === "mock-model-2" &&
        saved.aiApiKeySet === true &&
        saved.aiReasoningEffort === "medium" &&
        saved.aiContextWindow === 128000,
    );

    const modelsRes = await fetch(`${BASE}/api/models`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
        apiKey: "mock-ai-key",
      }),
    });
    const modelsBody = await modelsRes.json();
    check(
      "模型列表接口",
      modelsRes.ok &&
        modelsBody.models.includes("mock-model") &&
        modelsBody.models.includes("mock-reasoner") &&
        state.modelCalls === 1,
      `models=${modelsBody.models?.length}`,
    );
    const modelsNoKey = await fetch(`${BASE}/api/models`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseUrl: "not-a-url" }),
    });
    check("模型列表接口拒绝无效 Base URL", modelsNoKey.status === 400);

    /* ---- 3. upload + pipeline ---- */
    if (seed) {
      const pdf = await readFile(seed.pdfPath);
      const upload = await fetch(`${BASE}/api/papers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/pdf",
          "X-Filename": encodeURIComponent("测试论文.pdf"),
        },
        body: pdf,
      });
      const { id } = await upload.json();
      check("上传返回 id", /^[a-f0-9]{64}$/.test(id), id.slice(0, 12) + "…");

      let job = null;
      for (let i = 0; i < 60; i++) {
        job = await (await fetch(`${BASE}/api/papers/${id}`)).json();
        if (job.status === "done" || job.status === "error") break;
        await sleep(500);
      }
      check(
        "MinerU 流水线跑完（mock）",
        job?.status === "done",
        job?.status === "error" ? job.error : `phase=${job?.phase}`,
      );
      check(
        "只上传了一次（无重复提交）",
        state.uploads === 1,
        `uploads=${state.uploads}`,
      );

      /* ---- 4. cache hit on re-upload ---- */
      const again = await fetch(`${BASE}/api/papers`, {
        method: "POST",
        headers: {
          "Content-Type": "application/pdf",
          "X-Filename": encodeURIComponent("测试论文.pdf"),
        },
        body: pdf,
      });
      const { id: id2 } = await again.json();
      check("重复上传命中同一 id", id2 === id);
      check(
        "重复上传没有再次调用 MinerU",
        state.uploads === 1,
        `uploads=${state.uploads}`,
      );

      /* ---- 5. zip download + assemble ---- */
      const zipRes = await fetch(`${BASE}/api/papers/${id}/result.zip`);
      const zipBytes = Buffer.from(await zipRes.arrayBuffer());
      check(
        "结果 zip 可下载",
        zipRes.ok && zipBytes.length > 100_000,
        `${(zipBytes.length / 1024).toFixed(0)} KB`,
      );

      // Document shim: paper-data/translate use it to strip HTML.
      globalThis.document = {
        createElement() {
          const el = {
            _html: "",
            querySelector() {
              return null;
            },
          };
          Object.defineProperty(el, "innerHTML", {
            get() {
              return el._html;
            },
            set(v) {
              el._html = String(v);
            },
          });
          Object.defineProperty(el, "textContent", {
            get() {
              return el._html.replace(/<[^>]+>/g, "");
            },
          });
          return el;
        },
      };
      const { mod: paperMod } = await bundleForNode(
        "userscript/src/paper-data.ts",
        "paper-data.mjs",
      );
      const assembled = await paperMod.assemblePaper(
        zipBytes.buffer.slice(
          zipBytes.byteOffset,
          zipBytes.byteOffset + zipBytes.byteLength,
        ),
        {},
      );
      check(
        "assemblePaper 产出 blocks",
        assembled.data.blocks.length > 100,
        `blocks=${assembled.data.blocks.length} pages=${assembled.data.numPages}`,
      );
      check(
        "PDF 字节来自结果包",
        assembled.pdfBytes.byteLength > 100_000,
        `${(assembled.pdfBytes.byteLength / 1024).toFixed(0)} KB`,
      );

      /* ---- 6. library listing ---- */
      const listed = await (await fetch(`${BASE}/api/papers`)).json();
      const meta = listed.papers.find((p) => p.id === id);
      check(
        "论文库元数据（标题/页数）",
        !!meta && !!meta.title && meta.numPages > 0,
        `title="${meta?.title?.slice(0, 30)}…" pages=${meta?.numPages}`,
      );

      /* ---- 7. vision repair cache ---- */
      const repairRes = await fetch(`${BASE}/api/papers/${id}/repair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          blockId: 123,
          kind: "text",
          original: "bad\uFFFDtext",
          image:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=",
        }),
      });
      const repair = await repairRes.json();
      check(
        "视觉校对接口",
        repairRes.ok &&
          repair.content === "repaired text" &&
          repair.blockId === 123 &&
          state.repairCalls === 1,
      );
      const repairs = await (
        await fetch(`${BASE}/api/papers/${id}/repairs`)
      ).json();
      check(
        "视觉校对结果缓存",
        Array.isArray(repairs) && repairs[0]?.blockId === 123,
      );
      const badRepair = await fetch(`${BASE}/api/papers/${id}/repair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          blockId: 1,
          kind: "text",
          original: "x",
          image: "no",
        }),
      });
      check("视觉校对拒绝无效截图", badRepair.status === 400);

      /* ---- 8. translation cache round-trip ---- */
      const trPut = await fetch(`${BASE}/api/papers/${id}/translation`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: "t:test",
          modelId: "mock-model-2",
          blocks: [{ blockId: 0, translatedText: "你好" }],
        }),
      });
      const trGet = await (
        await fetch(`${BASE}/api/papers/${id}/translation`)
      ).json();
      check(
        "翻译缓存存取",
        trPut.ok &&
          trGet?.key === "t:test" &&
          trGet.blocks?.[0]?.translatedText === "你好",
      );

      /* ---- 8. SSE proxy ---- */
      const sse = await fetch(`${BASE}/api/translate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system: "你是翻译",
          user: '请翻译 <block id="0">hello</block>\n\n<block id="1">world</block>',
          maxTokens: 4096,
        }),
      });
      const sseText = await sse.text();
      check(
        "SSE 代理透传模型流",
        sse.ok &&
          sseText.includes(
            '"content":"<block id=\\"0\\">【译】块 0</block>"',
          ) &&
          sseText.includes("data: [DONE]"),
        `llmCalls=${state.llmCalls}`,
      );
      const sseErr = await fetch(`${BASE}/api/translate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ system: "x" }), // missing user prompt
      });
      check("翻译接口参数校验 400", sseErr.status === 400);

      /* ---- 8b. durable background translation (real client packer) ---- */
      globalThis.__PAPERGO_API_BASE__ = BASE;
      const { mod: webTr } = await bundleForNode(
        "web/src/translate.ts",
        "web-translate.mjs",
      );
      const trSettings = {
        aiModelId: "mock-model-2",
        aiTranslationPrompt: "e2e-prompt",
        aiMaxTokens: 4096,
      };
      const payload = webTr.buildTranslationPayload(
        id,
        assembled.data,
        trSettings,
      );
      const started = await (
        await fetch(`${BASE}/api/papers/${id}/translate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        })
      ).json();
      check(
        "后台翻译接口立即返回任务",
        started.paperId === id &&
          ["queued", "running", "done"].includes(started.status),
        `status=${started.status}`,
      );

      let translationJob = started;
      for (let i = 0; i < 60; i++) {
        if (
          translationJob.status === "done" ||
          translationJob.status === "error"
        )
          break;
        await sleep(250);
        translationJob = await (
          await fetch(`${BASE}/api/papers/${id}/translate`)
        ).json();
      }
      check(
        "后台翻译任务完成",
        translationJob.status === "done" &&
          translationJob.completedBlocks === translationJob.totalBlocks,
        translationJob.status === "error"
          ? translationJob.error
          : `${translationJob.completedBlocks}/${translationJob.totalBlocks}`,
      );
      const backgroundRecord = await (
        await fetch(`${BASE}/api/papers/${id}/translation`)
      ).json();
      check(
        "后台翻译结果写入缓存",
        Array.isArray(backgroundRecord?.blocks) &&
          backgroundRecord.blocks.length > 50 &&
          backgroundRecord.blocks[0]?.translatedText === "【译】块 0",
        `blocks=${backgroundRecord?.blocks?.length}`,
      );
      check(
        "思考程度参数传给模型",
        state.lastReasoningEffort === "medium",
        `reasoning_effort=${state.lastReasoningEffort}`,
      );

      const { mod: translationServer } = await bundleForNode(
        "web/server/translation.ts",
        "translation-server.mjs",
      );
      const sampleBlocks = Array.from(
        { length: 20 },
        (_, i) => `<block id="${i}">${"x".repeat(1000)}</block>`,
      ).join("\n\n");
      const samplePrompt = `共 20 个块\n${sampleBlocks}\n全部 20 个块`;
      const batches = translationServer.splitTranslationPrompt(
        samplePrompt,
        12000,
        4096,
      );
      check(
        "上下文窗口会自动分批",
        Array.isArray(batches) && batches.length > 1,
        `batches=${batches.length}`,
      );

      const attached = await (
        await fetch(`${BASE}/api/papers/${id}/translate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        })
      ).json();
      check(
        "刷新后重复提交接续同一任务且不重复调用模型",
        attached.status === "done" && state.llmCalls === 2,
        `llmCalls=${state.llmCalls}`,
      );

      /* ---- 9. delete ---- */
      const del = await fetch(`${BASE}/api/papers/${id}`, { method: "DELETE" });
      const afterDel = await (await fetch(`${BASE}/api/papers`)).json();
      check("删除论文", del.ok && afterDel.papers.length === 0);
    }

    /* ---- 10. static ---- */
    const index = await fetch(`${BASE}/`);
    const indexHtml = await index.text();
    check(
      "首页 HTML 带资产版本号",
      index.ok && /app\.js\?v=[a-f0-9]{12}/.test(indexHtml),
    );
    const appJs = await fetch(`${BASE}/app.js`);
    check(
      "客户端 bundle 禁止缓存",
      appJs.ok &&
        (await appJs.text()).length > 10_000 &&
        /no-store/.test(appJs.headers.get("cache-control") || ""),
    );
    const pdfLib = await fetch(`${BASE}/lib/pdf.min.js`);
    check("vendor 库可访问", pdfLib.ok);
    const spa = await fetch(`${BASE}/#/read/abc`);
    check("SPA 回退到 index.html", spa.ok);

    /* ---- 11. error paths ---- */
    const notFound = await fetch(`${BASE}/api/papers/${"0".repeat(64)}`);
    check("未知论文 404", notFound.status === 404);
    const badUpload = await fetch(`${BASE}/api/papers`, {
      method: "POST",
      headers: { "Content-Type": "application/pdf", "X-Filename": "x.pdf" },
      body: Buffer.alloc(0),
    });
    check("空文件 400", badUpload.status === 400);
  } finally {
    child.kill();
    mock.close();
    if (!KEEP) await rm(tmp, { recursive: true, force: true });
    else console.log(`tmp kept → ${tmp}`);
  }

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
