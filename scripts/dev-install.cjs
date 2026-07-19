#!/usr/bin/env node
/**
 * One-command development install:
 *   npm run dev
 *
 * Builds the plugin, copies the XPI into the active Zotero profile's
 * extensions directory, kills any running Zotero, and relaunches it.
 */

const fs = require("fs");
const path = require("path");
const { execSync, spawn } = require("child_process");

const OS = process.platform;
const ADDON_ID = "mineruviewer@paper-go";
const XPI_NAME = "miner-u-viewer.xpi";
const XPI_PATH = path.join(__dirname, "..", ".scaffold", "build", XPI_NAME);

function findZoteroBinary() {
  const candidates =
    OS === "darwin"
      ? ["/Applications/Zotero.app/Contents/MacOS/zotero"]
      : OS === "win32"
        ? [
            path.join(process.env.LOCALAPPDATA || "", "Zotero", "zotero.exe"),
            path.join(process.env.ProgramFiles || "", "Zotero", "zotero.exe"),
            path.join(process.env["ProgramFiles(x86)"] || "", "Zotero", "zotero.exe"),
          ]
        : [
            "/usr/bin/zotero",
            "/usr/local/bin/zotero",
            path.join(require("os").homedir(), "Zotero_linux-x86_64", "zotero"),
          ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function findZoteroProfile() {
  const base =
    OS === "darwin"
      ? path.join(require("os").homedir(), "Library", "Application Support", "Zotero", "Profiles")
      : OS === "win32"
        ? path.join(process.env.APPDATA || "", "Zotero", "Zotero", "Profiles")
        : path.join(require("os").homedir(), ".zotero", "zotero", "Profiles");

  if (!fs.existsSync(base)) return null;
  const entries = fs
    .readdirSync(base)
    .map((n) => path.join(base, n))
    .filter((p) => fs.statSync(p).isDirectory());
  // Prefer the default-release profile, then any profile containing extensions.
  const release = entries.find((p) => p.includes("default-release"));
  if (release) return release;
  const def = entries.find((p) => p.includes("default"));
  if (def) return def;
  return entries[0] || null;
}

function main() {
  // 1. Build
  console.log("[dev-install] Building plugin...");
  execSync("npm run build", { stdio: "inherit", cwd: path.join(__dirname, "..") });

  if (!fs.existsSync(XPI_PATH)) {
    console.error("[dev-install] XPI not found:", XPI_PATH);
    process.exit(1);
  }

  // 2. Locate Zotero binary and profile
  const zoteroBin = findZoteroBinary();
  const profileDir = findZoteroProfile();
  console.log("[dev-install] Zotero binary:", zoteroBin || "NOT FOUND");
  console.log("[dev-install] Zotero profile:", profileDir || "NOT FOUND");

  if (!zoteroBin || !profileDir) {
    console.error(
      "[dev-install] Could not auto-detect Zotero. Please create .env with:\n" +
        "ZOTERO_PLUGIN_ZOTERO_BIN_PATH=/path/to/zotero\n" +
        "ZOTERO_PLUGIN_PROFILE_PATH=/path/to/profile",
    );
    process.exit(1);
  }

  // 3. Install XPI into the profile extensions directory
  const extensionsDir = path.join(profileDir, "extensions");
  fs.mkdirSync(extensionsDir, { recursive: true });
  const target = path.join(extensionsDir, `${ADDON_ID}.xpi`);
  fs.copyFileSync(XPI_PATH, target);
  console.log("[dev-install] Installed to:", target);

  // 4. Kill running Zotero
  console.log("[dev-install] Killing any running Zotero...");
  try {
    if (OS === "win32") {
      execSync('taskkill /F /IM "Zotero.exe"', { stdio: "ignore" });
    } else {
      execSync('pkill -9 -f "Zotero"', { stdio: "ignore" });
    }
  } catch {
    // ignore — likely no process running
  }

  // 5. Start on the library pane only — do NOT restore previous PDF reader tabs.
  // Otherwise Zotero reopens the last paper (often without MinerU data loaded).
  resetSessionToLibrary(profileDir);

  // 6. Launch Zotero (no extra args / no auto-open of items)
  console.log("[dev-install] Launching Zotero (library view)...");
  const child = spawn(zoteroBin, [], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  console.log("[dev-install] Done. Zotero PID:", child.pid);
}

/** Keep only library tabs in session.json so dev launch does not reopen PDFs. */
function resetSessionToLibrary(profileDir) {
  const sessionPath = path.join(profileDir, "session.json");
  try {
    if (!fs.existsSync(sessionPath)) {
      console.log("[dev-install] No session.json — Zotero will open default library.");
      return;
    }
    const raw = fs.readFileSync(sessionPath, "utf8");
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      console.warn("[dev-install] session.json unreadable; leaving as-is");
      return;
    }
    if (!data || !Array.isArray(data.windows)) {
      console.log("[dev-install] session.json has no windows; leaving as-is");
      return;
    }

    let removed = 0;
    for (const win of data.windows) {
      if (!win || !Array.isArray(win.tabs)) continue;
      const before = win.tabs.length;
      win.tabs = win.tabs.filter((t) => t && t.type === "library");
      removed += before - win.tabs.length;
      // Ensure at least one library tab is selected
      if (!win.tabs.length) {
        win.tabs = [
          {
            type: "library",
            title: "",
            selected: true,
            data: { icon: "library" },
          },
        ];
      } else {
        win.tabs.forEach((t, i) => {
          t.selected = i === 0;
        });
      }
      if (win.type == null) win.type = "pane";
    }

    // Backup once per run then write cleaned session
    const bak = sessionPath + ".dev-bak";
    try {
      fs.copyFileSync(sessionPath, bak);
    } catch {
      /* ignore backup failure */
    }
    fs.writeFileSync(sessionPath, JSON.stringify(data), "utf8");
    console.log(
      `[dev-install] session.json: closed ${removed} reader tab(s), library only`,
    );
  } catch (e) {
    console.warn("[dev-install] failed to reset session.json:", e.message || e);
  }
}

main();
