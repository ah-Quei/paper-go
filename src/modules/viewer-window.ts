/**
 * Open the MinerU viewer as a Zotero tab (not a separate window).
 *
 * Reads the PDF bytes with IOUtils in the chrome-privileged parent and passes
 * them to the viewer, so pdf.js never tries to XHR a file:// URI (which throws
 * "XMLHttpRequest.withCredentials setter: must not be sending" in chrome
 * windows). The viewer loads in a chrome:// iframe inside the tab container.
 */

import { config } from "../../package.json";

export async function openViewer(
  paperData: any,
  pdfLocalPath: string,
): Promise<string> {
  // Read PDF bytes here (chrome-privileged) — bypasses pdf.js XHR which fails
  // with withCredentials errors on file:// URIs.
  paperData.pdfData = await IOUtils.read(pdfLocalPath);

  // Convert local paths to file:// URIs for <img> loading.
  if (paperData.dataDir && !paperData.dataDir.startsWith("file:")) {
    paperData.dataDir = Zotero.File.pathToFileURI(
      PathUtils.join(
        Zotero.DataDirectory.dir,
        "mineru-viewer-cache",
        paperData.dataDir,
      ),
    );
  }

  const title = paperData.title || "MinerU Viewer";

  // Zotero_Tabs._update() iterates all tabs and accesses tab.data.icon. If
  // data is undefined it throws "can't access property 'icon', tab data is
  // undefined". Must pass data: {} (the library tab does the same).
  const win = Zotero.getMainWindow();
  const Zotero_Tabs = (win as any).Zotero_Tabs;
  const { id, container } = Zotero_Tabs.add({
    type: "mineru-viewer",
    title,
    data: {}, // REQUIRED — _update crashes without this
    select: true,
  });

  // Embed the viewer in a chrome:// iframe inside the tab container.
  const doc = container.ownerDocument;
  const iframe = doc.createXULElement("iframe");
  iframe.setAttribute("src", `chrome://${config.addonRef}/content/viewer.html`);
  iframe.setAttribute("flex", "1");
  iframe.style.border = "none";
  iframe.style.width = "100%";
  iframe.style.height = "100%";
  container.appendChild(iframe);

  // Inject PAPER_DATA before viewer.js initializes. DOMContentLoaded fires
  // before deferred scripts run, so the data is ready when onReady() polls.
  iframe.addEventListener(
    "DOMContentLoaded",
    () => {
      try {
        (iframe.contentWindow as any).PAPER_DATA = paperData;
      } catch (e) {
        ztoolkit.log("Failed to inject PAPER_DATA", e);
      }
    },
    { capture: true, once: true },
  );

  return id;
}
