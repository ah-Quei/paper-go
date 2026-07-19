# Contributing

Thanks for helping improve MinerU Viewer. This guide is for first-time
contributors.

## Prerequisites

- Node.js 18+ (or current LTS)
- Zotero 7+ for manual testing
- A MinerU API token (for extract tests); optional AI API key (for translate /
  code-refine)

## Setup

```bash
git clone <repo-url>
cd paper-go   # or your checkout directory
npm install
```

### Dev loop

```bash
npm run dev      # build + launch Zotero (see scripts/dev-install.cjs)
# or
npm start        # zotero-plugin serve / hot reload into a dev profile
```

Typecheck:

```bash
npx tsc --noEmit
# or
npm run build    # scaffold build + tsc
```

Lint (when convenient):

```bash
npm run lint:check
```

## Project map (30-second version)

| Area                | Location                                             |
| ------------------- | ---------------------------------------------------- |
| Chrome plugin logic | `src/modules/*.ts`                                   |
| Sidenav UI          | `addon/content/panel/*.js` + `reader-panel.html/css` |
| Architecture detail | [architecture.md](./architecture.md)                 |

**Golden rule:** translation **rules/prompts** live in
`src/modules/ai-settings.ts` and are injected into the panel. Do not paste a
second copy into `panel/translate.js`.

## Workflow

1. Open an issue or state intent for larger changes.
2. Branch from the default development branch.
3. Keep PRs focused (one concern: fix, refactor, or feature).
4. Run `npx tsc --noEmit` before pushing.
5. Manually smoke-test when UI/pipeline is touched:
   - Right-click PDF → **View with MinerU** (cache hit if possible)
   - Sidebar renders blocks; click ↔ PDF highlight
   - Translate once; close reader; reopen → cache still aligned
   - Optional: **Re-parse** if you changed extract/refine

## Coding guidelines

### TypeScript (`src/`)

- Prefer explicit types at module boundaries (`PaperEntry`, AI config).
- Use `ztoolkit.log` sparingly; prefer messages that help diagnose user issues.
- File I/O for translation cache goes through `paper-translation-cache.ts`.

### Panel JS (`addon/content/panel/`)

- Classic scripts, **shared globals**, fixed load order in `reader-panel.html`.
- Put new helpers in the right file:
  - render / scroll / images → `render.js`
  - translate / cache keys → `translate.js`
  - `postMessage` → `host.js`
  - init only → `main.js`
- Always send `itemID` on messages to the host.

### Commits

This repo often uses gitmoji-style subjects, e.g.:

- `✨ feat: …`
- `🐛 fix: …`
- `♻️ refactor: …`
- `📝 docs: …`
- `🔥 remove: …`

Write **why** in the body when the diff is non-obvious.

## What not to do

- Do not reintroduce a standalone dual-pane `viewer.html` stack.
- Do not load translation cache without verifying `contentHash`.
- Do not weaken `pdfHash` back to mtime-only.
- Do not commit secrets (API keys) or large personal Zotero profiles.

## License

By contributing, you agree that your contributions are licensed under the
project license (AGPL-3.0-or-later).
