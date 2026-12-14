/**
 * Small UI chrome for the web app: progress card, toasts, formatters.
 *
 * Ported from the userscript's inline helpers (main.ts) — same behaviour, but
 * they live in the page instead of a full-screen overlay. Markup here is shared
 * with app.css, so both surfaces keep one visual language.
 */

import { icon } from "./icons";

export function showProgress(label: string) {
  document.getElementById("pg-progress")?.remove();
  const el = document.createElement("div");
  el.id = "pg-progress";
  el.className = "pg-card";
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  el.innerHTML = `
    <div class="pg-card-head">
      <span class="pg-card-kicker">PaperGo</span>
      <span class="pg-card-pct">4%</span>
    </div>
    <div class="pg-card-text"></div>
    <div class="pg-card-track"><div class="pg-card-fill" style="width: 4%"></div></div>`;
  document.body.append(el);
  const text = el.querySelector(".pg-card-text") as HTMLElement;
  const fill = el.querySelector(".pg-card-fill") as HTMLElement;
  const pctEl = el.querySelector(".pg-card-pct") as HTMLElement;
  let stopped = false;
  const set = (msg: string, pct?: number) => {
    if (stopped) return;
    text.textContent = msg;
    if (typeof pct === "number" && Number.isFinite(pct)) {
      const value = Math.max(4, Math.min(100, Math.round(pct)));
      fill.style.width = `${value}%`;
      pctEl.textContent = `${value}%`;
    }
  };
  set(label, 4);
  return {
    set,
    close: () => {
      stopped = true;
      el.remove();
    },
  };
}

export function notify(
  message: string,
  type: "info" | "error" | "success" = "info",
): void {
  document.querySelectorAll(".pg-toast").forEach((node) => node.remove());
  const el = document.createElement("div");
  el.className = `pg-toast pg-toast-${type}`;
  el.setAttribute("role", type === "error" ? "alert" : "status");
  const glyph =
    type === "error" ? "alert" : type === "success" ? "check" : "info";
  el.innerHTML = `<span class="pg-toast-icon">${icon(glyph, "sm")}</span><span class="pg-toast-msg"></span>`;
  const slot = el.querySelector(".pg-toast-msg") as HTMLElement;
  slot.textContent = message;
  document.body.append(el);
  setTimeout(() => el.remove(), 4200);
}

export function fmtBytes(n: number): string {
  if (!n) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function fmtDate(ts: number): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
