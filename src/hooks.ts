import { initLocale } from "./utils/locale";
import { registerPrefs } from "./modules/prefs-ui";
import { registerItemMenu } from "./modules/menu";
import {
  registerReaderPanel,
  unregisterReaderPanel,
} from "./modules/reader-panel";
import { registerAutoSetup, unregisterAutoSetup } from "./modules/auto-setup";
import { createZToolkit } from "./utils/ztoolkit";

async function onStartup() {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  try {
    initLocale();
  } catch (e) {
    ztoolkit.log("initLocale failed", e);
  }
  try {
    registerPrefs();
  } catch (e) {
    ztoolkit.log("registerPrefs failed", e);
  }
  try {
    registerReaderPanel();
  } catch (e) {
    ztoolkit.log("registerReaderPanel failed", e);
  }
  try {
    registerAutoSetup();
  } catch (e) {
    ztoolkit.log("registerAutoSetup failed", e);
  }

  await Promise.all(
    Zotero.getMainWindows().map((win) => onMainWindowLoad(win)),
  );

  addon.data.initialized = true;
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  try {
    addon.data.ztoolkit = createZToolkit();
  } catch (e) {
    ztoolkit.log("createZToolkit failed", e);
  }
  try {
    win.MozXULElement.insertFTLIfNeeded(
      `${addon.data.config.addonRef}-mainWindow.ftl`,
    );
  } catch (e) {
    ztoolkit.log("insertFTL failed", e);
  }
  try {
    registerItemMenu(win);
  } catch (e) {
    ztoolkit.log("registerItemMenu failed", e);
  }
}

async function onMainWindowUnload(_win: Window): Promise<void> {
  ztoolkit.unregisterAll();
}

function onShutdown(): void {
  try {
    unregisterReaderPanel();
  } catch (e) {
    ztoolkit.log("unregisterReaderPanel failed", e);
  }
  try {
    unregisterAutoSetup();
  } catch (e) {
    ztoolkit.log("unregisterAutoSetup failed", e);
  }
  ztoolkit.unregisterAll();
  addon.data.alive = false;
  // @ts-expect-error - Plugin instance is not typed
  delete Zotero[addon.data.config.addonInstance];
}

async function onPrefsEvent(type: string, data: { [key: string]: any }) {
  if (type === "load") {
    const { registerPrefsScripts } = await import("./modules/prefs-ui");
    registerPrefsScripts(data.window);
  }
}

export default {
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onPrefsEvent,
};
