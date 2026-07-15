# Zotero MinerU Viewer

A Zotero 7 plugin that parses PDF attachments with the [MinerU](https://mineru.net) cloud API and displays the result side-by-side with the original PDF — reproducing the MinerU online extractor experience inside Zotero.

```
Right-click a PDF attachment → "View with MinerU"
    → uploads to MinerU cloud (or uses cache) → downloads results
    → opens a dual-pane viewer window:
       original PDF (pdf.js) ⇄ extracted content (KaTeX/HTML)
       hover to highlight · click to pin & jump
```

## Features

- **Dual-pane viewer** — original PDF (pdf.js, zoomable, thumbnails) on the left; extracted content (headings, paragraphs, figures, tables, code, references, KaTeX math) on the right.
- **Bidirectional linking** — hover a content block to highlight its region on the PDF; hover a PDF region to scroll to its content block. Click to pin.
- **Paragraph-merge highlighting** — paragraphs MinerU assembled from separate fragments are tinted on both sides.
- **MinerU cloud API** — configure your API key in Preferences; the plugin uploads the PDF, polls for completion, and caches results locally (keyed on file size + mtime) so re-opening is instant and doesn't consume your daily quota.
- **View toggle** — _Preview_ (linked, interactive) ↔ _Markdown_ (clean reading view of `full.md`).
- **All dependencies bundled** — pdf.js, KaTeX, marked, DOMPurify are packaged in the plugin; works offline after first setup.

## Setup

### Get a MinerU API key

1. Sign in at [mineru.net](https://mineru.net)
2. Go to **User Center → API Token** ([mineru.net/user-center/api-token](https://mineru.net/user-center/api-token))
3. Copy your token

### Install the plugin

1. Build the `.xpi` (or download a release):

   ```bash
   npm install
   npm run build
   # → .scaffold/build/miner-u-viewer.xpi
   ```

2. In Zotero: **Tools → Add-ons → gear icon → Install Add-on From File…** → select the `.xpi`
3. Open **Preferences → MinerU Viewer** and paste your API key

### Development

```bash
npm install
npm start        # zotero-plugin serve — hot-reload into a Zotero dev profile
```

Requires Zotero 7+ (Firefox 115 ESR engine).

## How it works

```
Zotero item (PDF attachment)
  │
  ├─ cache hit? (DataDirectory/mineru-viewer-cache/<size_mtime>/.done)
  │    └─ yes → skip API, reuse extracted data
  │
  ├─ no → mineru-client.ts
  │        POST /file-urls/batch  → pre-signed upload URL + batch_id
  │        PUT  PDF binary         → upload (no extra headers; S3 signature)
  │        GET  /extract-results/batch/{id}  → poll until "done" → full_zip_url
  │
  ├─ zip-cache.ts: download zip → nsIZipReader extract → cache dir
  │
  ├─ build-data.ts: content_list.json + layout.json → PAPER_DATA object
  │   (ported 1:1 from the standalone build_data.py)
  │
  └─ viewer-window.ts: open chrome window → inject PAPER_DATA via window.arguments
      viewer.html/js render the dual-pane viewer (pdf.js + KaTeX + marked + DOMPurify)
```

## Project structure

```
├── addon/                        # plugin package (built into .xpi)
│   ├── manifest.json             # manifest_version 2, applications.zotero
│   ├── bootstrap.js              # lifecycle hooks (startup/shutdown/window)
│   ├── prefs.js                  # default preference values
│   ├── content/
│   │   ├── viewer.html           # dual-pane viewer page
│   │   ├── viewer.js             # viewer logic (from standalone app.js)
│   │   ├── viewer.css            # viewer styles
│   │   ├── preferences.xhtml     # API key / model / language settings
│   │   ├── lib/                  # bundled: pdf.js, KaTeX, marked, DOMPurify
│   │   └── icons/
│   └── locale/{en-US,zh-CN}/     # Fluent localization
├── src/                          # TypeScript plugin source (esbuild → scripts/)
│   ├── index.ts                  # plugin entry, creates Addon instance
│   ├── addon.ts                  # Addon class (state + hooks)
│   ├── hooks.ts                  # lifecycle dispatch
│   ├── utils/{prefs,locale,ztoolkit}.ts
│   └── modules/
│       ├── menu.ts               # right-click menu (Zotero.MenuManager)
│       ├── prefs-ui.ts           # preferences pane registration
│       ├── mineru-client.ts      # MinerU cloud API (upload + poll)
│       ├── zip-cache.ts          # download + unzip + cache
│       ├── build-data.ts         # MinerU JSON → PAPER_DATA (ported from Python)
│       ├── viewer-window.ts      # open viewer chrome window + inject data
│       └── pipeline.ts           # orchestrator: menu → API → build → viewer
├── typings/                      # Gecko globals, prefs types
├── zotero-plugin.config.ts       # scaffold config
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
