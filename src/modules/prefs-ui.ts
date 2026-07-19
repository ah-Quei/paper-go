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
      item.value
    );
  };

  const syncMenulist = (
    id: string,
    prefKey: keyof _ZoteroTypes.Prefs["PluginPrefsMap"],
  ) => {
    const el = doc.getElementById(`zotero-prefpane-${ref}-${id}`) as any;
    if (!el) return;
    const value = getPref(prefKey) as string;

    // Find the matching <menuitem> and mark it selected. Setting `.value`
    // alone does not update the displayed label in Zotero 9 / Firefox 140.
    const items = el.querySelectorAll("menuitem");
    let matched = false;
    items.forEach((item: any, i: number) => {
      if (item.value === value || item.getAttribute("value") === value) {
        el.selectedIndex = i;
        item.setAttribute("selected", "true");
        el.setAttribute("label", getItemLabel(item));
        matched = true;
      } else {
        item.removeAttribute("selected");
      }
    });
    if (!matched && items.length) {
      el.selectedIndex = 0;
      el.value = items[0].value;
      el.setAttribute("label", getItemLabel(items[0]));
    }

    // Write back to prefs when the user changes the selection.
    el.addEventListener("command", () => {
      setPref(prefKey, el.value as any);
      // Refresh the displayed label after a selection change.
      const selected = el.querySelector("menuitem[selected]");
      if (selected) el.setAttribute("label", getItemLabel(selected));
    });
  };

  syncMenulist("model", "modelVersion");
  syncMenulist("language", "language");
}
