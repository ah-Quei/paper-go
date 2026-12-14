/**
 * Preferences pane: register the plugin's settings panel (API key, model).
 *
 * Zotero's `preference="xxx"` attribute auto-binds simple controls (checkbox,
 * textbox) but does NOT reliably sync <menulist> on load or after selection in
 * Zotero 9 / Firefox 140 — setting `.value` alone leaves the displayed label
 * blank. We manually select the matching <menuitem> and set selectedIndex.
 */

import { config } from "../../package.json";
import { getString } from "../utils/locale";
import { getPref, setPref } from "../utils/prefs";
import { fetchAIModelIds } from "./ai-settings";

export function registerPrefs(): void {
  try {
    Zotero.PreferencePanes.register({
      pluginID: config.addonID,
      src: rootURI + "content/preferences.xhtml",
      // "prefs-title" lives in addon.ftl (loaded by initLocale), NOT
      // preferences.ftl (which is only loaded inside the pane itself).
      label: getString("prefs-title"),
      // 48px derived from the sidenav dual-doc icon (20px line PNG looks empty here).
      image: `chrome://${config.addonRef}/content/icons/icon-48.png`,
    });
  } catch (e) {
    ztoolkit.log("Failed to register preferences pane", e);
  }
}

/** Called when the preferences pane loads — sync controls to current pref values. */
export function registerPrefsScripts(win: Window): void {
  const doc = win.document;
  const ref = config.addonRef;

  // Read the display label of a <menuitem>, trying label attribute, label
  // property, textContent (set by Fluent), and finally value as fallback.
  const getItemLabel = (item: any): string => {
    return (
      item.getAttribute("label") ||
      item.label ||
      (item.textContent || "").trim() ||
      item.value ||
      item.getAttribute("value") ||
      ""
    );
  };

  const syncMenulist = (
    id: string,
    prefKey: keyof _ZoteroTypes.Prefs["PluginPrefsMap"],
    opts?: { editable?: boolean },
  ) => {
    const el = doc.getElementById(`zotero-prefpane-${ref}-${id}`) as any;
    if (!el) return;
    const value = String(getPref(prefKey) ?? "");

    // Find the matching <menuitem> and mark it selected. Setting `.value`
    // alone does not update the displayed label in Zotero 9 / Firefox 140.
    const items = el.querySelectorAll("menuitem");
    let matched = false;
    items.forEach((item: any, i: number) => {
      if (item.value === value || item.getAttribute("value") === value) {
        el.selectedIndex = i;
        item.setAttribute("selected", "true");
        el.setAttribute("label", getItemLabel(item));
        el.value = value;
        matched = true;
      } else {
        item.removeAttribute("selected");
      }
    });

    if (!matched) {
      if (opts?.editable) {
        // Keep free-typed / custom pref value visible on editable menulist.
        el.value = value;
        try {
          el.setAttribute("label", value);
        } catch {
          /* ignore */
        }
        // Ensure the current value exists as a menuitem so it shows in the list.
        ensureMenuitem(doc, el, value, value || "(empty)");
      } else if (items.length) {
        el.selectedIndex = 0;
        el.value = items[0].value;
        el.setAttribute("label", getItemLabel(items[0]));
      }
    }

    // Write back to prefs when the user changes the selection.
    el.addEventListener("command", () => {
      const v = String(el.value ?? "");
      setPref(prefKey, v as any);
      const selected = el.querySelector("menuitem[selected]");
      if (selected) el.setAttribute("label", getItemLabel(selected));
      else if (opts?.editable) el.setAttribute("label", v);
    });

    // Editable menulist: also persist when user finishes typing in the field.
    if (opts?.editable) {
      el.addEventListener("change", () => {
        const v = String(el.value ?? "");
        setPref(prefKey, v as any);
      });
      // Some builds fire input on the inner textbox only.
      el.addEventListener(
        "input",
        () => {
          const v = String(el.value ?? "");
          setPref(prefKey, v as any);
        },
        true,
      );
    }
  };

  syncMenulist("model", "modelVersion");
  syncMenulist("language", "language");
  // Thinking level stays editable menulist; model uses text input + pick list.
  syncMenulist("aiThinkingLevel", "aiThinkingLevel", { editable: true });

  wireAIModelPicker(doc, ref, win);
  wireThinkingToggle(doc, ref);
}

/** Enable thinking-level menulist only when the master checkbox is on. */
function wireThinkingToggle(doc: Document, ref: string): void {
  const cb = doc.getElementById(
    `zotero-prefpane-${ref}-aiThinkingEnabled`,
  ) as HTMLInputElement | null;
  const list = doc.getElementById(
    `zotero-prefpane-${ref}-aiThinkingLevel`,
  ) as any;
  if (!cb || !list) return;

  const setLevelEnabled = (enabled: boolean) => {
    try {
      list.disabled = !enabled;
      if (enabled) list.removeAttribute("disabled");
      else list.setAttribute("disabled", "true");
    } catch {
      /* ignore */
    }
  };

  const readChecked = (): boolean => {
    try {
      return !!(cb as any).checked;
    } catch {
      return !!getPref("aiThinkingEnabled");
    }
  };

  // Initial state from pref
  try {
    (cb as any).checked = !!getPref("aiThinkingEnabled");
  } catch {
    /* ignore */
  }
  setLevelEnabled(readChecked());

  const onToggle = () => {
    const on = readChecked();
    setPref("aiThinkingEnabled", on);
    setLevelEnabled(on);
  };
  cb.addEventListener("change", onToggle);
  cb.addEventListener("command", onToggle);
  cb.addEventListener("click", () => setTimeout(onToggle, 0));
}

function ensureMenuitem(
  doc: Document,
  menulist: any,
  value: string,
  label?: string,
): void {
  if (!value) return;
  const popup =
    menulist.querySelector("menupopup") ||
    doc.getElementById(
      menulist.id?.replace?.("aiModelId", "aiModelPopup") || "",
    );
  if (!popup) return;
  const exists = Array.from(popup.querySelectorAll("menuitem") as any[]).some(
    (it: any) =>
      it.value === value || it.getAttribute("value") === value,
  );
  if (exists) return;
  const item = doc.createXULElement
    ? doc.createXULElement("menuitem")
    : doc.createElement("menuitem");
  item.setAttribute("label", label || value);
  item.setAttribute("value", value);
  (item as any).value = value;
  popup.appendChild(item);
}

/**
 * Model ID = free-text input (always typable) + pick menulist (select fills input).
 * Fetch button loads OpenAI-compatible /models into the pick list.
 */
function wireAIModelPicker(doc: Document, ref: string, win: Window): void {
  const input = doc.getElementById(
    `zotero-prefpane-${ref}-aiModelId`,
  ) as HTMLInputElement | null;
  const pick = doc.getElementById(
    `zotero-prefpane-${ref}-aiModelPick`,
  ) as any;
  const btn = doc.getElementById(
    `zotero-prefpane-${ref}-aiFetchModels`,
  ) as any;
  const status = doc.getElementById(
    `zotero-prefpane-${ref}-aiFetchModelsStatus`,
  ) as HTMLElement | null;
  if (!input || !btn) return;

  // Ensure input shows current pref (preference= usually does this).
  try {
    if (!input.value) input.value = String(getPref("aiModelId") || "");
  } catch {
    /* ignore */
  }

  const setStatus = (msg: string, isError = false) => {
    if (!status) return;
    status.textContent = msg;
    status.style.color = isError
      ? "var(--accent-red, #c00)"
      : "var(--fill-secondary)";
  };

  const writeModel = (id: string) => {
    const v = String(id || "").trim();
    if (!v) return;
    input.value = v;
    setPref("aiModelId", v);
    try {
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    } catch {
      /* ignore */
    }
  };

  // Persist when user types in the text field.
  input.addEventListener("change", () => {
    setPref("aiModelId", String(input.value || "").trim());
  });
  input.addEventListener("input", () => {
    setPref("aiModelId", String(input.value || "").trim());
  });

  const fillPickList = (ids: string[]) => {
    if (!pick) return;
    const popup = pick.querySelector("menupopup");
    if (!popup) return;
    const current = String(input.value || getPref("aiModelId") || "").trim();
    const merged = new Set<string>(ids);
    if (current) merged.add(current);

    while (popup.firstChild) popup.removeChild(popup.firstChild);

    // Placeholder row
    const ph = doc.createXULElement
      ? doc.createXULElement("menuitem")
      : doc.createElement("menuitem");
    ph.setAttribute("label", "（下拉选择模型）");
    ph.setAttribute("value", "");
    (ph as any).value = "";
    popup.appendChild(ph);

    const sorted = Array.from(merged).sort((a, b) => a.localeCompare(b));
    let selectIdx = 0;
    sorted.forEach((id, i) => {
      const item = doc.createXULElement
        ? doc.createXULElement("menuitem")
        : doc.createElement("menuitem");
      item.setAttribute("label", id);
      item.setAttribute("value", id);
      (item as any).value = id;
      if (id === current) {
        item.setAttribute("selected", "true");
        selectIdx = i + 1; // +1 for placeholder
      }
      popup.appendChild(item);
    });

    try {
      pick.selectedIndex = selectIdx;
      if (current) {
        pick.value = current;
        pick.setAttribute("label", current);
      } else {
        pick.selectedIndex = 0;
        pick.setAttribute("label", "（下拉选择模型）");
      }
    } catch {
      /* ignore */
    }
  };

  // Selecting from the pick list writes into the text input.
  if (pick) {
    pick.addEventListener("command", () => {
      const v = String(pick.value ?? "").trim();
      if (!v) return;
      writeModel(v);
      setStatus(`已选择模型：${v}`);
    });
  }

  const onFetch = async (ev?: Event) => {
    try {
      ev?.preventDefault?.();
    } catch {
      /* ignore */
    }
    const baseEl = doc.getElementById(
      `zotero-prefpane-${ref}-aiBaseUrl`,
    ) as HTMLInputElement | null;
    const keyEl = doc.getElementById(
      `zotero-prefpane-${ref}-aiApiKey`,
    ) as HTMLInputElement | null;
    const baseUrl = String(baseEl?.value || getPref("aiBaseUrl") || "").trim();
    const apiKey = String(keyEl?.value || getPref("aiApiKey") || "").trim();

    btn.disabled = true;
    if (btn.setAttribute) btn.setAttribute("disabled", "true");
    setStatus("正在获取模型列表…");
    try {
      const ids = await fetchAIModelIds(baseUrl, apiKey);
      fillPickList(ids);
      if (!ids.length) {
        setStatus(
          "未返回任何模型（接口可能不是 OpenAI 兼容的 GET /models）",
          true,
        );
      } else {
        setStatus(
          `已加载 ${ids.length} 个模型。请在右侧下拉选择，或继续在左侧手输。`,
        );
        try {
          if (pick && typeof pick.openMenu === "function") pick.openMenu(true);
          else if (pick && typeof pick.open === "boolean") pick.open = true;
          else pick?.focus?.();
        } catch {
          /* ignore */
        }
      }
    } catch (e: any) {
      const msg = e?.message || String(e);
      ztoolkit.log("[MinerU] fetch models failed", msg);
      setStatus(`获取失败: ${msg}`, true);
      try {
        win.alert?.(`获取模型列表失败:\n${msg}`);
      } catch {
        /* ignore */
      }
    } finally {
      btn.disabled = false;
      if (btn.removeAttribute) btn.removeAttribute("disabled");
    }
  };

  btn.addEventListener("command", onFetch);
  btn.addEventListener("click", onFetch);
}
