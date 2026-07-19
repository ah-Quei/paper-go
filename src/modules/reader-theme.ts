/**
 * Resolve Zotero's native PDF reader theme (Original / Snow / Sepia / Dark /
 * Black / custom) and push the active background + foreground colors into the
 * MinerU markdown panel so both sides stay in sync.
 *
 * Prefs (extensions.zotero.*):
 *   reader.lightTheme  — theme id for light app mode ("" = Original)
 *   reader.darkTheme   — theme id for dark app mode  (default "dark")
 * Custom themes live in SyncedSettings "readerCustomThemes".
 */

export interface ReaderThemeColors {
  id: string;
  name: string;
  background: string;
  foreground: string;
  /** "light" | "dark" based on bg/fg luminance, used for accents. */
  colorScheme: "light" | "dark";
}

const DEFAULT_THEMES: Array<{
  id: string;
  name: string;
  background: string;
  foreground: string;
}> = [
  { id: "dark", name: "Dark", background: "#2E3440", foreground: "#D8DEE9" },
  { id: "black", name: "Black", background: "#000000", foreground: "#FFFFFF" },
  { id: "snow", name: "Snow", background: "#ECEFF4", foreground: "#3B4252" },
  { id: "sepia", name: "Sepia", background: "#F4ECD8", foreground: "#5B4636" },
];

const ORIGINAL_THEME: ReaderThemeColors = {
  id: "original",
  name: "Original",
  background: "#FFFFFF",
  foreground: "#121212",
  colorScheme: "light",
};

function parseHex(hex: string): { r: number; g: number; b: number } | null {
  const h = (hex || "").trim().replace(/^#/, "");
  if (h.length === 3) {
    return {
      r: parseInt(h[0] + h[0], 16),
      g: parseInt(h[1] + h[1], 16),
      b: parseInt(h[2] + h[2], 16),
    };
  }
  if (h.length === 6) {
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
    };
  }
  return null;
}

function luminance(hex: string): number {
  const c = parseHex(hex);
  if (!c) return 1;
  const toLin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLin(c.r) + 0.7152 * toLin(c.g) + 0.0722 * toLin(c.b);
}

function schemeFromColors(bg: string, fg: string): "light" | "dark" {
  return luminance(bg) > luminance(fg) ? "light" : "dark";
}

function getCustomThemes(): Array<{
  id: string;
  name?: string;
  background: string;
  foreground: string;
}> {
  try {
    const list =
      (Zotero as any).SyncedSettings?.get?.(
        Zotero.Libraries.userLibraryID,
        "readerCustomThemes",
      ) ?? [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function resolveThemeById(themeId: string | null | undefined): ReaderThemeColors {
  const id = String(themeId || "").trim();
  if (!id || id === "false" || id === "original") {
    return { ...ORIGINAL_THEME };
  }
  const all = [...DEFAULT_THEMES, ...getCustomThemes()];
  const found = all.find((t) => t.id === id);
  if (!found) return { ...ORIGINAL_THEME };
  const background = found.background || ORIGINAL_THEME.background;
  const foreground = found.foreground || ORIGINAL_THEME.foreground;
  return {
    id: found.id,
    name: found.name || found.id,
    background,
    foreground,
    colorScheme: schemeFromColors(background, foreground),
  };
}

/** Is the Zotero UI currently in dark mode? */
export function isAppDarkMode(win?: Window | null): boolean {
  try {
    const w: Window | null =
      (win as Window | null | undefined) ||
      ((Zotero as any).getMainWindow?.() as Window | null) ||
      null;
    if (w) {
      const mql = w.matchMedia("(prefers-color-scheme: dark)");
      if (mql) return !!mql.matches;
    }
  } catch {}
  try {
    const main: Window | null =
      (win as Window | null | undefined) ||
      ((Zotero as any).getMainWindow?.() as Window | null) ||
      null;
    const attr = (main as any)?.document?.documentElement?.getAttribute?.(
      "data-color-scheme",
    );
    if (attr === "dark") return true;
    if (attr === "light") return false;
  } catch {}
  return false;
}

/** Resolve the theme that currently applies to the PDF reader. */
export function getActiveReaderTheme(win?: Window | null): ReaderThemeColors {
  try {
    const dark = isAppDarkMode(win);
    const prefKey = dark ? "reader.darkTheme" : "reader.lightTheme";
    const themeId = Zotero.Prefs.get(prefKey) as string;
    return resolveThemeById(themeId);
  } catch (e) {
    ztoolkit.log("[MinerU] getActiveReaderTheme failed", e);
    return { ...ORIGINAL_THEME };
  }
}

/**
 * Observe reader theme prefs + app color-scheme changes and call `onChange`
 * whenever the effective theme may have changed. Returns an unsubscribe fn.
 */
export function watchReaderTheme(
  win: Window,
  onChange: (theme: ReaderThemeColors) => void,
): () => void {
  let lastKey = "";
  const emit = () => {
    const theme = getActiveReaderTheme(win);
    const key = `${theme.id}|${theme.background}|${theme.foreground}|${theme.colorScheme}`;
    if (key === lastKey) return;
    lastKey = key;
    onChange(theme);
  };

  const observers: Array<() => void> = [];
  try {
    const o1 = Zotero.Prefs.registerObserver("reader.lightTheme", emit);
    const o2 = Zotero.Prefs.registerObserver("reader.darkTheme", emit);
    observers.push(() => {
      try {
        Zotero.Prefs.unregisterObserver(o1);
      } catch {}
      try {
        Zotero.Prefs.unregisterObserver(o2);
      } catch {}
    });
  } catch (e) {
    ztoolkit.log("[MinerU] theme pref observers failed", e);
  }

  let mql: MediaQueryList | null = null;
  let mqlHandler: ((e: MediaQueryListEvent) => void) | null = null;
  try {
    const mq: MediaQueryList | null = win.matchMedia(
      "(prefers-color-scheme: dark)",
    );
    if (mq) {
      mql = mq;
      mqlHandler = () => emit();
      if (typeof mq.addEventListener === "function") {
        mq.addEventListener("change", mqlHandler);
      } else {
        (mq as any).addListener?.(mqlHandler);
      }
    }
  } catch {}

  // Lightweight poll: custom themes live in SyncedSettings (no easy observer).
  const poll = win.setInterval(emit, 1500);
  emit();

  return () => {
    for (const off of observers) off();
    try {
      const mq = mql;
      const handler = mqlHandler;
      if (mq && handler) {
        if (typeof mq.removeEventListener === "function") {
          mq.removeEventListener("change", handler);
        } else {
          (mq as any).removeListener?.(handler);
        }
      }
    } catch {}
    try {
      win.clearInterval(poll);
    } catch {}
  };
}

/** Push theme into a panel iframe (property + postMessage). */
export function pushThemeToPanel(
  iframe: any,
  theme: ReaderThemeColors,
): void {
  if (!iframe) return;
  try {
    const cw = iframe.contentWindow;
    if (cw) {
      cw.READER_THEME = theme;
      cw.postMessage({ type: "readerTheme", theme }, "*");
    }
  } catch (e) {
    ztoolkit.log("[MinerU] pushThemeToPanel failed", e);
  }
}
