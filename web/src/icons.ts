/**
 * Inline icon set for the web shell.
 *
 * One family, one stroke width, one geometry source: every glyph is a 24×24
 * path string rendered through `icon()` so size comes from the `.icon` rules in
 * app.css and never from a parent selector. Stroke colour is `currentColor`.
 */

export type IconName =
  | "upload"
  | "settings"
  | "close"
  | "trash"
  | "alert"
  | "info"
  | "check"
  | "arrow-left"
  | "fit"
  | "boxes"
  | "search"
  | "focus"
  | "chevron-up"
  | "chevron-down";

const GLYPHS: Record<IconName, string> = {
  upload:
    `<path d="M12 16V5" />` +
    `<path d="m7.5 9.5 4.5-4.5 4.5 4.5" />` +
    `<path d="M4.5 15.5v2.2A1.3 1.3 0 0 0 5.8 19h12.4a1.3 1.3 0 0 0 1.3-1.3v-2.2" />`,
  settings:
    `<path d="M4 8h10" />` +
    `<path d="M18 8h2" />` +
    `<circle cx="16" cy="8" r="2" />` +
    `<path d="M4 16h4" />` +
    `<path d="M12 16h8" />` +
    `<circle cx="10" cy="16" r="2" />`,
  close: `<path d="m6 6 12 12" /><path d="m18 6-12 12" />`,
  trash:
    `<path d="M4.5 7h15" />` +
    `<path d="M9.5 7V5.4A1.4 1.4 0 0 1 10.9 4h2.2a1.4 1.4 0 0 1 1.4 1.4V7" />` +
    `<path d="m6.6 7 .8 11.2A1.8 1.8 0 0 0 9.2 20h5.6a1.8 1.8 0 0 0 1.8-1.8L17.4 7" />` +
    `<path d="M10.5 11v5" /><path d="M13.5 11v5" />`,
  alert:
    `<path d="M12 4.8 3.6 19.2h16.8z" />` +
    `<path d="M12 10v4.2" />` +
    `<path d="M12 17.1h.01" />`,
  info:
    `<circle cx="12" cy="12" r="8.2" />` +
    `<path d="M12 11v5" />` +
    `<path d="M12 7.9h.01" />`,
  check: `<path d="m5 12.5 4.5 4.5L19 7.5" />`,
  "arrow-left": `<path d="M19 12H5" /><path d="m10.5 6.5-5.5 5.5 5.5 5.5" />`,
  fit:
    `<path d="M9 4H4v5" />` +
    `<path d="M15 4h5v5" />` +
    `<path d="M15 20h5v-5" />` +
    `<path d="M9 20H4v-5" />`,
  boxes: `<rect x="4" y="5" width="16" height="14" rx="1.5" stroke-dasharray="3 2" />`,
  search:
    `<circle cx="10.8" cy="10.8" r="6.3" />` +
    `<path d="m15.6 15.6 4.2 4.2" />`,
  focus:
    `<path d="M8 4H4v4" />` +
    `<path d="M16 4h4v4" />` +
    `<path d="M20 16v4h-4" />` +
    `<path d="M8 20H4v-4" />` +
    `<circle cx="12" cy="12" r="3.2" />`,
  "chevron-up": `<path d="m6.5 14.5 5.5-5.5 5.5 5.5" />`,
  "chevron-down": `<path d="m6.5 9.5 5.5 5.5 5.5-5.5" />`,
};

/** `sm` sits in 13px labels, `xs` inside chips, default reads as body text. */
export type IconSize = "xs" | "sm" | "lg";

export function icon(name: IconName, size?: IconSize): string {
  const cls = size ? `icon icon-${size}` : "icon";
  return `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${GLYPHS[name]}</svg>`;
}
