/**
 * Register the right-click menu items on PDF attachments:
 *  - "View with MinerU"     → use cache (re-extract if absent)
 *  - "Re-parse with MinerU" → force re-extraction
 *
 * Uses Zotero 9's MenuManager API. MenuManager sets data-l10n-id on the element
 * but does NOT load the plugin's FTL files (unimplemented TODO in Zotero source),
 * so Fluent may not translate the label in time → blank menu items. We work
 * around this by setting the label directly on the menu element in onShown.
 */

import { config } from "../../package.json";
import { getString } from "../utils/locale";
import { extractAndShow } from "./pipeline";

export function registerItemMenu(_win: Window): void {
  const ref = config.addonRef;

  // Only show the menu when a PDF attachment (or an item with a PDF child) is
  // selected.
  const shouldShow = (items: Zotero.Item[] | undefined): boolean => {
    if (!items || !items.length) return false;
    return items.some((item) => {
      if (
        item.isAttachment() &&
        item.attachmentContentType === "application/pdf"
      )
        return true;
      if (item.isRegularItem()) {
        return item.getAttachments().some((id) => {
          const att = Zotero.Items.get(id);
          return (
            att.isAttachment() &&
            att.attachmentContentType === "application/pdf"
          );
        });
      }
      return false;
    });
  };

  try {
    Zotero.MenuManager.registerMenu({
      menuID: "mineruviewer-view",
      pluginID: config.addonID,
      target: "main/library/item",
      menus: [
        {
          menuType: "menuitem",
          l10nID: `${ref}-menuitem-mineru-view`,
          // MenuManager recommends SVG + context-fill for 16–20px monoline icons.
          // (On macOS, item-menu icons are often hidden by Zotero CSS by design.)
          icon: `chrome://${ref}/content/icons/icon-sidenav.svg`,
          // onShown fires after the menu element is in the DOM; set the label
          // directly as a fallback in case Fluent hasn't translated it.
          onShown: (_event, context) => {
            const el = context.menuElem;
            if (el && !el.getAttribute("label")) {
              el.setAttribute("label", getString("menuitem-mineru-view"));
            }
            context.setVisible(shouldShow(context.items));
          },
          onCommand: (_event, context) => {
            try {
              void extractAndShow(false, context);
            } catch (e) {
              ztoolkit.log("MinerU view command error", e);
            }
          },
        },
        {
          menuType: "menuitem",
          l10nID: `${ref}-menuitem-mineru-reparse`,
          onShown: (_event, context) => {
            const el = context.menuElem;
            if (el && !el.getAttribute("label")) {
              el.setAttribute("label", getString("menuitem-mineru-reparse"));
            }
            context.setVisible(shouldShow(context.items));
          },
          onCommand: (_event, context) => {
            try {
              void extractAndShow(true, context);
            } catch (e) {
              ztoolkit.log("MinerU reparse command error", e);
            }
          },
        },
      ],
    });
  } catch (e) {
    ztoolkit.log("registerItemMenu failed", e);
  }
}
