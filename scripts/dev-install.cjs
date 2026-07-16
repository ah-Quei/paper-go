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

  // 5. Launch Zotero
  console.log("[dev-install] Launching Zotero...");
  const child = spawn(zoteroBin, [], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  console.log("[dev-install] Done. Zotero PID:", child.pid);
}

main();
