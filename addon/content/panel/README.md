# Sidenav panel scripts

Classic (non-module) scripts loaded by `../reader-panel.html` in this order:

1. `shared.js` — DOM helpers + shared `state` / `translationState`
2. `theme.js` — match Zotero PDF reader theme
3. `render.js` — block DOM, KaTeX, images, hover/pin
4. `host.js` — `postToHost` / `onHostMessage`
5. `translate.js` — AI translation + cache keying
6. `main.js` — wait for `PAPER_DATA`, `init()`

See `docs/architecture.md` for the full system picture.

AI prompts and `BUILTIN_SYSTEM_RULES` are **not** defined here; they arrive on
`window.PAPER_DATA.aiConfig` from `src/modules/ai-settings.ts`.
