/* ============================================================
   MinerU reader sidenav panel — theme.js
   Loaded as classic scripts (shared global scope). See docs/architecture.md.
   ============================================================ */

/* ---------- theme sync with PDF reader ---------- */
function relativeLuminance(hex) {
  const h = String(hex || "").replace("#", "");
  if (h.length !== 3 && h.length !== 6) return 1;
  const full =
    h.length === 3 ? h[0] + h[0] + h[1] + h[1] + h[2] + h[2] : h;
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  const lin = (c) =>
    c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function mixHex(a, b, t) {
  const parse = (hex) => {
    const h = String(hex || "").replace("#", "");
    const full =
      h.length === 3 ? h[0] + h[0] + h[1] + h[1] + h[2] + h[2] : h;
    if (full.length !== 6) return null;
    return [
      parseInt(full.slice(0, 2), 16),
      parseInt(full.slice(2, 4), 16),
      parseInt(full.slice(4, 6), 16),
    ];
  };
  const A = parse(a);
  const B = parse(b);
  if (!A || !B) return a;
  const m = (i) => Math.round(A[i] * (1 - t) + B[i] * t);
  const to = (n) => n.toString(16).padStart(2, "0");
  return `#${to(m(0))}${to(m(1))}${to(m(2))}`;
}

/** Apply PDF reader theme colors to the markdown panel. */
function applyReaderTheme(theme) {
  if (!theme || !theme.background || !theme.foreground) return;
  const bg = theme.background;
  const fg = theme.foreground;
  const scheme =
    theme.colorScheme ||
    (relativeLuminance(bg) > relativeLuminance(fg) ? "light" : "dark");
  const root = document.documentElement;
  root.dataset.theme = theme.id || "original";
  root.dataset.colorScheme = scheme;

  // Reading surface = PDF page background; chrome slightly offset for depth.
  const chromeBg =
    scheme === "dark" ? mixHex(bg, "#000000", 0.12) : mixHex(bg, "#000000", 0.04);
  const border = mixHex(fg, bg, 0.82);
  const muted = mixHex(fg, bg, 0.35);
  const faint = mixHex(fg, bg, 0.55);
  const soft =
    scheme === "dark" ? mixHex(bg, fg, 0.12) : mixHex(bg, fg, 0.08);
  const codeBg =
    scheme === "dark" ? mixHex(bg, "#000000", 0.25) : mixHex(bg, "#000000", 0.04);

  root.style.setProperty("--bg", chromeBg);
  root.style.setProperty("--panel", bg);
  root.style.setProperty("--border", border);
  root.style.setProperty("--text", fg);
  root.style.setProperty("--text-muted", muted);
  root.style.setProperty("--text-faint", faint);
  root.style.setProperty("--accent-soft", soft);
  root.style.setProperty("--code-bg", codeBg);
  // Keep accents readable on both light and dark surfaces.
  if (scheme === "dark") {
    root.style.setProperty("--accent", "#7aa2ff");
    root.style.setProperty("--accent-green", "#4ade80");
    root.style.setProperty("--accent-red", "#f87171");
  } else {
    root.style.setProperty("--accent", "#2563eb");
    root.style.setProperty("--accent-green", "#16a34a");
    root.style.setProperty("--accent-red", "#dc2626");
  }
  syncHighlightTheme(scheme);
}

