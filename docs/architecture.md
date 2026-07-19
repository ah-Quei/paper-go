# Architecture

This document is for contributors. It describes how MinerU Viewer is wired
inside Zotero 7+ and where to change what.

## Product shape

```
Right-click PDF → "View with MinerU"
  → pipeline (cache | MinerU API → optional code-refine → build PAPER_DATA)
  → native Zotero PDF reader
       ├── reader-overlay  (bbox highlights on pdf.js)
       └── reader sidenav  (reader-panel.html iframe: content + AI translate)
```

There is **no** standalone dual-pane viewer window. The PDF is always the
native reader; Markdown/HTML lives in the Item Pane section.

## High-level data flow

```
PDF attachment
    │
    ▼
pipeline.ts
    │  zip-cache (mineru-viewer-cache/<size>_<mtime>/)
    │  code-refine.ts   (optional, if AI API key set)
    │  build-data.ts    → PAPER_DATA
    ▼
reader-window.ts
    ├── paper-store     (itemID → PaperEntry)
    ├── inject overlay into reader
    └── inject PAPER_DATA + aiConfig + translationCache into panel iframe
            │
            ▼
    addon/content/reader-panel.html
            └── panel/*.js  (render, translate, host bridge)
```

## Module map (TypeScript / chrome)

| Path                                     | Responsibility                                     |
| ---------------------------------------- | -------------------------------------------------- |
| `src/modules/menu.ts`                    | Context menu: View / Re-parse                      |
| `src/modules/pipeline.ts`                | Orchestrate extract → refine → open reader         |
| `src/modules/mineru-client.ts`           | MinerU cloud upload + poll                         |
| `src/modules/zip-cache.ts`               | Download zip, extract, cache key `size_mtime`      |
| `src/modules/code-refine.ts`             | Optional LLM cleanup of code blocks                |
| `src/modules/code-lang.ts`               | Language fence helpers for code                    |
| `src/modules/build-data.ts`              | MinerU JSON → `PAPER_DATA` blocks                  |
| `src/modules/paper-store.ts`             | In-memory entries + “panel activated” set          |
| `src/modules/reader-window.ts`           | Reader session, inject data, message bridge        |
| `src/modules/reader-panel.ts`            | Register ItemPane section + iframe                 |
| `src/modules/reader-overlay.ts`          | PDF bbox overlays + hover/pin                      |
| `src/modules/reader-theme.ts`            | Sync reader theme → panel                          |
| `src/modules/ai-settings.ts`             | **Single source** for AI prefs + translation rules |
| `src/modules/paper-translation-cache.ts` | Per-paper `translation_cache.json` I/O             |
| `src/modules/prefs-ui.ts`                | Preferences pane                                   |

### Privileges

- **`src/`** runs as privileged chrome (Zotero APIs, `IOUtils`, prefs).
- **`addon/content/panel/`** runs in an iframe with page privileges. It cannot
  read the filesystem; it asks chrome via `postMessage`.

## Sidenav panel layout

```
addon/content/
  reader-panel.html      # shell + script tags
  reader-panel.css
  panel/
    shared.js            # $, state, setHTML, scroll helpers
    theme.js             # match PDF reader theme
    render.js            # blocks, KaTeX, images, hover/pin
    host.js              # postToHost + onHostMessage
    translate.js         # extract blocks, stream translate, cache keys
    main.js              # wait for PAPER_DATA, init()
```

Scripts are **classic (non-module)** so they share one global scope and can see
`window.PAPER_DATA` injected by chrome. **Load order is fixed** in
`reader-panel.html`.

### Where translation rules live

| Concern                                                                   | Source of truth                              |
| ------------------------------------------------------------------------- | -------------------------------------------- |
| API prefs, default user prompt, `BUILTIN_SYSTEM_RULES`, user-prompt frame | `src/modules/ai-settings.ts`                 |
| Injected into panel                                                       | `getPanelAIConfig()` → `PAPER_DATA.aiConfig` |
| Block packing (`formatBlocksForAI`)                                       | `panel/translate.js` only (UI-side)          |

Do **not** reintroduce long prompt strings inside `panel/*.js`.

## Host ↔ panel messages

Panel → chrome (examples):

| `type`                                                    | Purpose                          |
| --------------------------------------------------------- | -------------------------------- |
| `saveTranslationCache`                                    | Persist `translation_cache.json` |
| `clearTranslationCache`                                   | Delete cache file                |
| `panelClickBlock` / `panelHoverBlock` / `panelLeaveHover` | PDF highlight                    |
| `reprocess`                                               | Force MinerU + refine again      |

Chrome → panel:

| `type`                                | Purpose                   |
| ------------------------------------- | ------------------------- |
| `readerTheme`                         | Theme colors              |
| `pdfClickBlock` / `pdfHoverBlock` / … | Mirror selection from PDF |
| `reprocessResult`                     | Progress / done / error   |

Always include `itemID` on panel → host messages so multi-tab sessions do not
cross-talk.

## Caching

### Extract cache

- Root: `Zotero.DataDirectory/mineru-viewer-cache/`
- Dir name: `<fileSize>_<mtimeSeconds>`
- Marker: `.done` when extract is complete
- Raw MinerU snapshot for re-refine: `.mineru_orig/`

### Translation cache

- File: `<extractDir>/translation_cache.json`
- Must include `contentHash` (+ model / prompt hash). Load rejects legacy
  caches without `contentHash` (prevents cross-paper contamination).

## `PAPER_DATA` (conceptual)

Built by `build-data.ts`, injected into the panel:

- `title`, `blocks[]` (`id`, `type`, `page`, `bbox`, `html`, …)
- `pageSizes`, `mergePairs`, `dataDir` (`file://` URI for images)
- `itemID`, `aiConfig`, `translationCache`, `readerTheme`

Block `id` values are **content-list indices** (stable for translation
`originalId`), not dense 0..N-1.

## Common change recipes

| I want to…                                     | Edit                                      |
| ---------------------------------------------- | ----------------------------------------- |
| Change translation style default / META rules  | `ai-settings.ts` only                     |
| Change how blocks are packed for the model     | `panel/translate.js`                      |
| Change markdown/HTML rendering of a block type | `build-data.ts` + maybe `panel/render.js` |
| Change PDF highlight behavior                  | `reader-overlay.ts`                       |
| Change cache key / extract layout              | `zip-cache.ts`                            |
| Change post-MinerU code cleanup                | `code-refine.ts`                          |
| Change when the sidenav tab appears            | `reader-panel.ts` + `paper-store.ts`      |

## Design principles (for PRs)

1. **One source of truth** for rules and prefs (`ai-settings`, not copies in JS).
2. **Chrome owns disk**; panel owns UI and model HTTP from injected config.
3. **Prefer small, named modules** over growing `reader-window` / panel god-files.
4. **Cache keys must identify content** (`size_mtime`, translation `contentHash`).
5. Keep user-visible behavior stable unless the PR says otherwise.
