/**
 * Injected CSS for the userscript shell.
 *
 * Ported/trimmed from the deleted `addon/content/viewer.css` (removed in
 * 1b92a28). Two deliberate changes:
 *   - everything is namespaced under #papergo-root / .pg-* or #papergo-* so it
 *     cannot collide with the host page;
 *   - the PDF pane is the full-bleed background layer, so the shell replaces
 *     the page instead of being embedded in it.
 */

export const STYLES = `
#papergo-root,
#papergo-progress,
#papergo-settings,
.papergo-toast {
  /* Local design tokens: never inherit the host page's font-size/colors. */
  --pg-bg: #f3f4f6;
  --pg-panel: #ffffff;
  --pg-pdf-bg: #e7e9ee;
  --pg-border: #e5e7eb;
  --pg-text: #1f2937;
  --pg-muted: #6b7280;
  --pg-faint: #9ca3af;
  --pg-accent: #2563eb;
  --pg-accent-soft: #dbeafe;
  --pg-green: #16a34a;
  --pg-red: #dc2626;
  --pg-c-title: #2563eb;
  --pg-c-text: #6366f1;
  --pg-c-image: #9333ea;
  --pg-c-chart: #db2777;
  --pg-c-table: #ea580c;
  --pg-c-code: #0d9488;
  --pg-c-meta: #6b7280;
  all: initial;
  box-sizing: border-box;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
    "Hiragino Sans GB", "Microsoft YaHei", Roboto, Helvetica, Arial, sans-serif;
}

#papergo-root *,
#papergo-progress *,
#papergo-settings *,
.papergo-toast * {
  box-sizing: border-box;
}

/* The shell must cover the document even when the browser shows its own PDF UI. */
html.papergo-active {
  overflow: hidden !important;
}

#papergo-root {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: flex;
  flex-direction: column;
  background: var(--pg-bg);
  color: var(--pg-text);
  font-size: 14px;
}

.pg-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

/* ---------- top bar ---------- */
.pg-topbar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 0 0 auto;
  height: 46px;
  padding: 0 12px;
  background: var(--pg-panel);
  border-bottom: 1px solid var(--pg-border);
}
.pg-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
}
.pg-logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--pg-accent);
  color: #fff;
  font-size: 12px;
  font-weight: 700;
  flex: 0 0 auto;
}
.pg-title {
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pg-tools {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}
.pg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--pg-border);
  border-radius: 6px;
  background: var(--pg-panel);
  color: var(--pg-muted);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  transition: color 0.15s, border-color 0.15s, background 0.15s;
}
.pg-btn:hover {
  border-color: var(--pg-accent);
  color: var(--pg-accent);
  background: var(--pg-accent-soft);
}
.pg-btn.pg-primary {
  background: var(--pg-accent);
  border-color: var(--pg-accent);
  color: #fff;
}
.pg-zoom {
  min-width: 46px;
  text-align: center;
  font-size: 12px;
  color: var(--pg-muted);
  font-variant-numeric: tabular-nums;
}

/* ---------- workspace ---------- */
.pg-workspace {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
}
.pg-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  position: relative;
}
.pg-pdf-pane {
  flex: 0 0 58%;
  background: var(--pg-pdf-bg);
}
.pg-content-pane {
  flex: 1 1 auto;
  background: var(--pg-panel);
  border-left: 1px solid var(--pg-border);
}
.pg-splitter {
  flex: 0 0 6px;
  cursor: col-resize;
  background: transparent;
  position: relative;
}
.pg-splitter::after {
  content: "";
  position: absolute;
  inset: 0 2px;
  border-radius: 2px;
  background: transparent;
  transition: background 0.15s;
}
.pg-splitter:hover::after,
.pg-splitter.dragging::after {
  background: var(--pg-accent);
}

/* ---------- PDF ---------- */
.pg-pdf-scroll {
  flex: 1 1 auto;
  overflow: auto;
  padding: 20px 24px 60px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 18px;
}
.pg-pdf-status {
  position: absolute;
  top: 16px;
  left: 50%;
  transform: translateX(-50%);
  padding: 6px 14px;
  border-radius: 999px;
  background: rgba(17, 24, 39, 0.82);
  color: #fff;
  font-size: 12px;
}
.pg-page {
  position: relative;
  background: #fff;
  box-shadow: 0 2px 12px rgba(16, 24, 40, 0.16);
  border-radius: 2px;
  flex: 0 0 auto;
}
.pg-page canvas {
  display: block;
  border-radius: 2px;
}
.pg-page-badge {
  position: absolute;
  top: 6px;
  left: 8px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(17, 24, 39, 0.55);
  color: #fff;
  font-size: 10px;
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.15s;
}
.pg-page:hover .pg-page-badge {
  opacity: 1;
}
.pg-overlay {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

/* Boxes stay invisible until touched: the page must look like a normal PDF. */
.pg-box {
  position: absolute;
  pointer-events: auto;
  cursor: pointer;
  border-radius: 2px;
  border: 1px solid transparent;
  background: transparent;
  opacity: 0;
  transition: opacity 0.12s, background 0.12s, border-color 0.12s;
}
.pg-pdf-pane.show-boxes .pg-box {
  opacity: 0.85;
  border-color: color-mix(in srgb, var(--pg-c-meta) 45%, transparent);
}
.pg-box.active,
.pg-pdf-pane.show-boxes .pg-box.active {
  opacity: 1;
  background: color-mix(in srgb, var(--pg-c-meta) 18%, transparent);
  border-color: var(--pg-c-meta);
  z-index: 3;
}
.pg-box.pinned,
.pg-pdf-pane.show-boxes .pg-box.pinned {
  opacity: 1;
  background: color-mix(in srgb, var(--pg-c-meta) 26%, transparent);
  border-color: var(--pg-c-meta);
  z-index: 4;
}
.pg-box.merge-partner,
.pg-pdf-pane.show-boxes .pg-box.merge-partner {
  opacity: 1;
  background: color-mix(in srgb, var(--pg-c-meta) 14%, transparent);
  border-color: color-mix(in srgb, var(--pg-c-meta) 70%, transparent);
  z-index: 2;
}
.pg-box[data-type="title"] { --pg-c-meta: var(--pg-c-title); }
.pg-box[data-type="text"] { --pg-c-meta: var(--pg-c-text); }
.pg-box[data-type="image"] { --pg-c-meta: var(--pg-c-image); }
.pg-box[data-type="chart"] { --pg-c-meta: var(--pg-c-chart); }
.pg-box[data-type="table"] { --pg-c-meta: var(--pg-c-table); }
.pg-box[data-type="code"] { --pg-c-meta: var(--pg-c-code); }
.pg-box[data-type="ref_text"],
.pg-box[data-type="page_footnote"] { --pg-c-meta: var(--pg-c-meta); }

/* ---------- content ---------- */
.pg-content-scroll {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 16px 20px 64px;
}
.pg-content-body {
  font-size: 15px;
  line-height: 1.75;
  max-width: 78ch;
}
.pg-block {
  position: relative;
  border-radius: 6px;
  padding: 2px 6px;
  margin: 0 -6px;
  cursor: pointer;
  transition: background 0.12s, box-shadow 0.12s;
}
.pg-block[data-type="ref_text"] { font-size: 12.5px; color: var(--pg-muted); }
.pg-block[data-type="title"] h1,
.pg-block[data-type="title"] h2 {
  font-size: 20px;
  line-height: 1.35;
  margin: 10px 0;
}
.pg-block h2 { font-size: 18px; margin: 22px 0 8px; }
.pg-block h3 { font-size: 16px; margin: 18px 0 6px; }
.pg-block p { margin: 0 0 10px; }
.pg-block ul.md-list,
.pg-block ol.md-list { margin: 2px 0; padding-left: 1.4em; }
.pg-block ul.md-list + ul.md-list { margin-top: 0; }
.pg-block.merge-partner {
  background: color-mix(in srgb, var(--pg-accent) 6%, transparent);
}
.pg-block.active {
  background: color-mix(in srgb, var(--pg-accent) 10%, transparent);
  box-shadow: inset 3px 0 0 var(--pg-accent);
}
.pg-block.pinned {
  background: color-mix(in srgb, var(--pg-accent) 15%, transparent);
  box-shadow: inset 3px 0 0 var(--pg-accent);
}

.pg-block figure.fig { margin: 14px 0; }
.pg-block .fig-media { display: flex; justify-content: center; }
.pg-block .fig-media img {
  display: block;
  max-width: 100%;
  height: auto;
  border: 1px solid var(--pg-border);
  border-radius: 4px;
}
.pg-block figcaption {
  margin-top: 6px;
  font-size: 12.5px;
  color: var(--pg-muted);
  text-align: center;
}
.pg-block .table-wrap { overflow-x: auto; }
.pg-block table { border-collapse: collapse; font-size: 12.5px; }
.pg-block table th,
.pg-block table td {
  border: 1px solid var(--pg-border);
  padding: 4px 8px;
}
.pg-block pre {
  background: #f6f8fa;
  border: 1px solid var(--pg-border);
  border-radius: 6px;
  padding: 10px 12px;
  overflow-x: auto;
  font-size: 12.5px;
  line-height: 1.55;
}
.pg-block pre code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  background: none;
  padding: 0;
}
.pg-block .equation { overflow-x: auto; padding: 6px 0; }
.pg-block .katex-display { margin: 0.4em 0; }

/* ---------- progress / toast / settings ---------- */
#papergo-progress {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 2147483600;
}
.pg-progress-card {
  min-width: 240px;
  padding: 12px 14px;
  border-radius: 10px;
  background: rgba(17, 24, 39, 0.94);
  color: #fff;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.3);
}
.pg-progress-title {
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: #9ca3af;
  margin-bottom: 4px;
}
.pg-progress-text { font-size: 13px; margin-bottom: 8px; }
.pg-progress-track {
  height: 4px;
  border-radius: 2px;
  background: rgba(255, 255, 255, 0.18);
  overflow: hidden;
}
.pg-progress-fill {
  height: 100%;
  width: 4%;
  border-radius: 2px;
  background: #60a5fa;
  transition: width 0.25s;
}

.papergo-toast {
  position: fixed;
  left: 50%;
  bottom: 28px;
  transform: translateX(-50%);
  z-index: 2147483600;
  max-width: 70vw;
  padding: 10px 16px;
  border-radius: 8px;
  background: rgba(17, 24, 39, 0.94);
  color: #fff;
  font-size: 13px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.3);
}
.papergo-toast-error { background: var(--pg-red, #dc2626); }
.papergo-toast-success { background: var(--pg-green, #16a34a); }

#papergo-fab {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 2147483000;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  border: none;
  border-radius: 999px;
  background: #2563eb;
  color: #fff;
  font: 600 13px/1 -apple-system, "PingFang SC", sans-serif;
  box-shadow: 0 8px 24px rgba(37, 99, 235, 0.35);
  cursor: pointer;
}
#papergo-fab span {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.22);
  font-size: 11px;
}

#papergo-settings {
  position: fixed;
  inset: 0;
  z-index: 2147483601;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(17, 24, 39, 0.55);
}
.pg-settings-card {
  width: min(560px, 92vw);
  max-height: 88vh;
  overflow-y: auto;
  padding: 20px 22px;
  border-radius: 12px;
  background: #fff;
  color: #1f2937;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.35);
}
.pg-settings-card h3 { margin: 0 0 14px; font-size: 16px; }
.pg-settings-card label {
  display: block;
  margin-bottom: 10px;
  font-size: 12.5px;
  color: #374151;
}
.pg-settings-card input[type="text"],
.pg-settings-card input[type="password"],
.pg-settings-card input[type="number"],
.pg-settings-card select,
.pg-settings-card textarea {
  display: block;
  width: 100%;
  margin-top: 4px;
  padding: 7px 9px;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  font-size: 13px;
  font-family: inherit;
  box-sizing: border-box;
}
.pg-settings-card hr {
  border: none;
  border-top: 1px solid #e5e7eb;
  margin: 16px 0;
}
.pg-row { display: flex; gap: 16px; align-items: center; margin-bottom: 10px; }
.pg-check { display: inline-flex; align-items: center; gap: 6px; }
.pg-settings-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
`;
