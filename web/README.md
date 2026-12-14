# PaperGo Web

把 Zotero 插件（以及油猴脚本）的核心能力变成一个**自托管的 Web 服务**：上传 PDF → MinerU 云端解析 →
在浏览器里双栏阅读（左原文 PDF + 右结构化正文，点击互相高亮定位）→ 可选 AI 翻译。

为家庭局域网设计：单进程、零运行时依赖、无账号体系，MinerU Token 和 AI Key 都保存在服务器端。

```
浏览器（上传/阅读/设置）
    │  fetch / XHR
    ▼
Node 服务器（web/dist/server.cjs，零依赖 node:http）
    ├── MinerU 云 API（token 在服务器）
    ├── 磁盘缓存  web/data/cache/<sha256>/{result.zip, meta.json, translation.json}
    └── AI 翻译 SSE 代理（key 在服务器）
```

## 快速开始

```bash
# 1. 构建（server + client + vendor 库 → web/dist/）
npm run web:build

# 2. 配置密钥（也可以全部在网页「设置」里填）
cp web/config.example.json web/config.json
# 编辑 web/config.json：mineruToken 必填；aiApiKey 想用翻译再填

# 3. 启动（默认 0.0.0.0:8780，局域网内其他设备可直接访问）
npm run web:start
# 自定义：PORT=9000 HOST=127.0.0.1 npm run web:start
```

打开 `http://<你的局域网IP>:8780` → 拖入 PDF → 自动解析 → 进入阅读页。

> 首次启动不配置 MinerU Token 也能打开网页，上传时会提示去设置里填。

## Docker 运行（推荐）

```bash
docker compose up -d --build     # 或：docker build -t papergo-web . && docker run -d -p 8780:8780 -v papergo-data:/data papergo-web
```

打开 `http://localhost:8780` → 右上角「设置」填 MinerU Token → 拖入 PDF。

- 镜像 = `node:22-alpine` + `web/dist`（构建在镜像内完成，零运行时依赖，约 150MB）
- `/data` 卷持久化 `config.json`（密钥）、论文缓存、翻译缓存；删容器不丢数据
- 改端口：compose 里 `"9000:8780"`，或 `docker run -p 9000:8780`
- 日志：`docker compose logs -f`；停止：`docker compose down`（加 `-v` 连数据一起删）

## 功能

- **上传即解析**：拖拽或选择 PDF，服务器走 MinerU `file-urls/batch` 协议（预签名 PUT 上传 → 轮询 → 下载结果 zip），
  全程有进度（上传 %、解析页进度）。
- **双栏阅读**：左侧 pdf.js 渲染原文（缩放 / 适应宽度 / bbox 高亮框开关），右侧 MinerU 结构化正文
  （标题层级、表格、代码高亮、KaTeX 公式、图片）。点击任意一侧，另一侧滚动到位并高亮；
  MinerU 合并的段落会同时点亮多个 bbox（merge-pair 联动）。拖动分栏会自动重新适应宽度，避免留下空白。
- **专注模式**：一键隐藏 PDF、工具栏和分栏，正文居中扩展阅读；右上角保留搜索和退出按钮，按 `Esc` 退出。
- **论文内搜索**：按 `/` 打开搜索，覆盖标题、正文、图注和参考文献；结果带页码与摘要，点击或按 `Enter` 定位到正文并高亮对应 PDF bbox。
- **自动 AI 校对**：检测到乱码替换字符或公式渲染失败时，自动裁剪原 PDF 对应区域，交给当前视觉模型修复；校验后写回并缓存。正常块不调用模型，刷新后直接复用修复结果。
- **AI 翻译（后台任务）**：点工具栏「译」按钮后，服务器创建持久化翻译任务并立即返回；进度只显示在工具栏
  （`译 45/214`），不会在正文里插入状态条或推动布局。离开页面、刷新甚至重新打开阅读页都不会中断任务，
  回来后自动接续；完成后按钮变为「原」，可一键切回原文。译文缓存在服务器，同一篇论文换设备也不重复付费。
- **论文库**：所有解析过的论文带标题、页数、大小、时间，可删除；刷新页面不丢进度。
- **缓存**：按 PDF 内容 SHA-256 缓存，同一文件重复上传零成本、不重复调用 MinerU。

## 与 Zotero 插件 / 油猴脚本的关系

Web 端已独立：阅读台是 `web/src/reader/` 里自己的实现，不再 import 油猴的 `Viewer` 与样式；
只复用「解析结果 → 块」的数据层和翻译协议。

```
MinerU result.zip
  └─ userscript/src/paper-data.ts ──┬── 插件 / 油猴
                                    └── Web（只共用数据层）
web/src/reader/viewer.ts            Web 自有阅读台（不参与另外两端的渲染）
```

- 三档布局：≥1024 双栏可拖（默认 58/42）、640–1023 左右各半、<640 单栏 +「译文 / 原文 PDF」分段；
  PDF 始终按栏宽自适应，拖动分栏或改变窗口后立即重排，不会留下固定空白。
- 翻译的 `<block id>` 分块协议仍来自 `userscript/src/translate.ts`（`createBlockAccumulator`），
  插件侧是 `addon/content/panel/translate.js`，三边可互换。
- 样式分两层：`app.css` 是外壳与全局令牌（含跟随系统的暗色），`reader/reader.css` 只管阅读台。

## 目录结构

```
web/
├── build.mjs              # esbuild：server.cjs + public/app.js + vendor 拷贝
├── config.example.json    # 配置模板（复制为 config.json）
├── server/
│   ├── index.ts           # node:http 路由：上传/论文/设置/翻译 SSE/静态
│   ├── config.ts          # config.json 读写，密钥掩码
│   ├── mineru.ts          # MinerU 客户端（fetch 端口自油猴版）
│   ├── unzip.ts           # ZIP 读取（node:zlib，端口自浏览器版）
│   └── jobs.ts            # 作业队列、sha256 缓存、元数据、翻译缓存
├── src/
│   ├── main.ts            # 应用入口：hash 路由、首页、阅读页、设置弹窗
│   ├── reader/            # Web 自有阅读台：viewer.ts + reader.css（三档布局）
│   ├── api.ts             # 服务器 API 客户端（含上传进度 XHR、SSE）
│   ├── translate.ts       # 翻译流程（复用共享协议 + 服务器缓存）
│   ├── ui.ts              # 进度卡片 / 通知 / 格式化
│   ├── icons.ts           # 描边图标（内联 SVG）
│   └── app.css            # 外壳样式与全局令牌（含暗色）
├── public/index.html      # 外壳（加载本地 vendor：pdf.js/KaTeX/DOMPurify）
└── test/e2e.mjs           # 端到端测试（mock MinerU + mock LLM，无需真实密钥）
```

运行时数据（已 gitignore）：`web/data/`（论文缓存、作业状态、翻译缓存）、`web/config.json`、`web/dist/`。

## 配置项（web/config.json）

| 字段                  | 说明                                                       |
| --------------------- | ---------------------------------------------------------- |
| `mineruToken`         | **必填**。mineru.net → User Center → API Token             |
| `mineruModelVersion`  | `vlm`（默认，推荐）或 `pipeline`                           |
| `mineruLanguage`      | `ch` / `en` …                                              |
| `mineruOcr`           | 扫描版 PDF 必须开                                          |
| `mineruTable/Formula` | 表格 / 公式识别开关                                        |
| `aiBaseUrl`           | OpenAI 兼容端点，默认 `https://api.deepseek.com/v1`        |
| `aiApiKey`            | 翻译用；留空则翻译按钮不可用                               |
| `aiModelId`           | 默认 `deepseek-chat`                                       |
| `aiMaxTokens`         | 默认 16384；译文被截断时调大                               |
| `aiTemperature`       | 默认 0.3                                                   |
| `aiReasoningEffort`   | 默认 `default`（不传参数）；可选 low/medium/high/xhigh/max |
| `aiContextWindow`     | 默认 0（不限制）；设置后翻译会自动分批                     |
| `aiTranslationPrompt` | 翻译风格提示词，留空用内置默认（与插件/油猴同一份）        |

设置弹窗里留空的密钥框 = 不修改；保存后密钥只回显掩码（`****abc`）。
MinerU Token 旁有直接获取链接；AI 服务商支持 DeepSeek / OpenAI / SiliconFlow / OpenRouter / 自定义，
点「获取模型」会通过服务器读取当前服务商的可用模型并填入下拉框。

## 测试

```bash
npm run web:test        # 35 项断言，mock MinerU + mock LLM，真实结果 zip 来自本机 Zotero 缓存
npm run userscript:test # 油猴侧回归（重构后仍全绿）
```

覆盖：上传→MinerU 流水线（mock 走真实协议）、sha256 缓存去重、zip 下载、`assemblePaper`
产出 228 blocks、模型列表接口、翻译 SSE 代理、客户端翻译链路（214 块流式 + 缓存命中）、设置掩码、
静态资源、404/400 错误路径。

> 测试用的种子数据默认取 `~/Zotero/mineru-viewer-cache/<某篇>`，可用 `SEED_CACHE=…` 覆盖；
> 找不到则跳过 MinerU 链路断言。

## 已知限制

1. **解析要等**：MinerU 一篇 15 页论文约 1–5 分钟，进度条轮询展示；刷新页面后进度不丢
   （作业状态落盘），但服务重启会中断未完成的任务。
2. **无鉴权**：局域网内任何人可上传/阅读/删除。公网部署务必加反向代理鉴权。
3. **单用户存储**：所有论文在一个 `web/data` 里，没有按人隔离。
4. **翻译不跨论文复用术语表**：每篇独立翻译，与插件行为一致。
5. **max_tokens 截断**：超长论文一次翻译不完会报「还有 N 个块未返回」，调大 `aiMaxTokens` 或换长输出模型。

## 环境变量

| 变量              | 默认            | 用途                |
| ----------------- | --------------- | ------------------- |
| `PORT` / `HOST`   | 8780 / 0.0.0.0  | 监听地址            |
| `DATA_DIR`        | web/data        | 论文缓存与作业目录  |
| `CONFIG_PATH`     | web/config.json | 配置文件路径        |
| `MINERU_API_BASE` | mineru.net      | 指向 mock（测试用） |
