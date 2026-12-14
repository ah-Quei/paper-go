# PaperGo

PaperGo 是一个自托管的论文阅读工具，包含两个客户端：

- **Web 服务**：上传 PDF，MinerU 解析后在浏览器双栏阅读，支持 bbox 联动、后台翻译、自动 AI 校对、论文内搜索和专注模式。
- **Zotero 插件**：在 Zotero 原生阅读器侧栏中查看 MinerU 解析结果。

## Web 服务

### Docker 部署

```bash
docker compose up -d --build
# 打开 http://localhost:8780
```

首次在网页「设置」中填写 MinerU Token 和 AI Key。配置、论文、翻译和修复结果保存在 `papergo-data` 卷中。

### 本地开发

```bash
npm ci
npm run web:build
npm run web:start
# 打开 http://localhost:8780
```

完整说明见 [web/README.md](web/README.md)。

### 主要功能

- PDF 原文 + MinerU 结构化正文双栏阅读
- 正文与 PDF bbox 双向定位
- 后台 AI 翻译，刷新或离开页面不中断
- 自动检测乱码和公式错误，并使用视觉模型修复
- 论文内搜索、章节目录、专注模式
- 按 PDF 内容哈希缓存，重复上传不重复解析

## Zotero 插件

A Zotero 7+ plugin that parses PDF attachments with the [MinerU](https://mineru.net) cloud API and shows the extracted content in the **native PDF reader sidebar**, with optional AI translation and PDF region highlighting.

```
Right-click a PDF attachment → "View with MinerU"
    → uploads to MinerU cloud (or uses cache) → optional LLM code-block refine
    → opens the native Zotero PDF reader
       · left/main: original PDF with bbox overlays
       · sidenav “MinerU”: extracted HTML/KaTeX + AI translate / reprocess
```

### Features

- **Native reader integration** — MinerU results appear as a reader sidenav panel (not a separate dual-pane window).
- **Bidirectional linking** — hover/click a content block to highlight its region on the PDF (and the reverse).
- **Paragraph-merge highlighting** — fragments MinerU merged into one block are tinted together.
- **MinerU cloud API** — configure your API key in Preferences; results are cached under `mineru-viewer-cache/<size>_<mtime>/` so re-opening is free.
- **Optional code refine** — when an AI API key is set, code blocks are cleaned (and mis-tagged tables can be fixed) once after MinerU, with artifacts synced on disk.
- **AI translation** — translate filtered blocks in the sidenav; cache is per-paper (`translation_cache.json`) and keyed by content hash + model + prompt.
- **Bundled assets** — KaTeX, highlight.js, DOMPurify ship with the plugin.

### Setup

#### Get a MinerU API key

1. Sign in at [mineru.net](https://mineru.net)
2. Go to **User Center → API Token**
3. Copy your token

#### Install the plugin

1. Build the `.xpi` (or download a release):

   ```bash
   npm install
   npm run build
   # → .scaffold/build/*.xpi
   ```

2. In Zotero: **Tools → Add-ons → gear icon → Install Add-on From File…**
3. Open **Preferences → MinerU Viewer** and paste your API key (and optional AI settings for translation / code refine)

#### Development

```bash
npm install
npm run dev      # build + launch Zotero with a clean library session
# or
npm start        # zotero-plugin serve — hot-reload into a Zotero dev profile
```

Requires Zotero 7+ (Firefox 115 ESR engine).

## Contributing

- [docs/architecture.md](docs/architecture.md) — system design, module map, messages
- [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) — setup, PR expectations, coding rules

## How it works

```
Zotero item (PDF attachment)
  │
  ├─ cache hit? (DataDirectory/mineru-viewer-cache/<size>_<mtime>/.done)
  │    └─ yes → skip API, reuse extracted data
  │
  ├─ no → mineru-client.ts
  │        POST /file-urls/batch  → pre-signed upload URL + batch_id
  │        PUT  PDF binary
  │        GET  /extract-results/batch/{id}  → full_zip_url
  │
  ├─ zip-cache.ts: download zip → extract → cache dir
  │
  ├─ code-refine.ts (optional, if AI API key set)
  │        LLM cleanup of code blocks; sync content_list / full.md / layout
  │
  ├─ build-data.ts: content_list + layout → PAPER_DATA
  │
  └─ reader-window.ts
         open native PDF reader
         inject reader-overlay (bbox) + reader-panel iframe (markdown / translate)
```

## Project structure

```
├── addon/                        # plugin package (built into .xpi)
│   ├── manifest.json
│   ├── bootstrap.js
│   ├── prefs.js
│   ├── content/
│   │   ├── reader-panel.html/css      # sidenav shell
│   │   ├── panel/                     # sidenav scripts (shared/theme/render/host/translate/main)
│   │   ├── preferences.xhtml
│   │   ├── lib/                       # KaTeX, highlight.js, DOMPurify
│   │   └── icons/
├── docs/
│   ├── architecture.md
│   └── CONTRIBUTING.md
│   └── locale/{en-US,zh-CN}/
├── src/
│   ├── index.ts / addon.ts / hooks.ts
│   ├── utils/{prefs,locale,ztoolkit}.ts
│   └── modules/
│       ├── menu.ts              # right-click View / Re-parse
│       ├── prefs-ui.ts
│       ├── pipeline.ts          # menu → extract → refine → open reader
│       ├── mineru-client.ts
│       ├── zip-cache.ts
│       ├── code-refine.ts       # optional post-MinerU LLM code cleanup
│       ├── code-lang.ts
│       ├── build-data.ts        # MinerU JSON → PAPER_DATA
│       ├── paper-store.ts       # in-memory paper entries + panel activation
│       ├── reader-window.ts     # native reader session + panel bridge
│       ├── reader-panel.ts      # ItemPane section registration
│       ├── reader-overlay.ts    # PDF bbox overlays
│       ├── reader-theme.ts      # sync reader theme into panel
│       ├── paper-translation-cache.ts  # per-paper translation_cache.json I/O
│       └── ai-settings.ts       # AI prefs + shared translation rules/prompts
├── typings/
├── zotero-plugin.config.ts
└── package.json
```

## MinerU API reference

Base URL: `https://mineru.net/api/v4` · Auth: `Authorization: Bearer <token>`

| Endpoint                            | Method | Purpose                              |
| ----------------------------------- | ------ | ------------------------------------ |
| `/file-urls/batch`                  | POST   | Get pre-signed upload URL + batch_id |
| _(upload URL)_                      | PUT    | Upload PDF binary (no extra headers) |
| `/extract-results/batch/{batch_id}` | GET    | Poll for `full_zip_url`              |

The result zip contains `content_list.json` (v1, with LaTeX), `layout.json` (page sizes + para_blocks for merge detection), `full.md`, `images/`, and `*_origin.pdf`.

## License

AGPL-3.0-or-later
