// Lazily install npm dependencies on first run, then dispatch to the
// real hook-router or MCP server. This makes the plugin work after
// `copilot plugin install` or repo-local hook setup even when the plugin
// directory has no node_modules.
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.dirname(__dirname);
const installedMarker = path.join(pluginRoot, "node_modules", ".armorcopilot-installed");
const packageFiles = [
  path.join(pluginRoot, "node_modules", "@armoriq", "sdk", "package.json"),
  path.join(pluginRoot, "node_modules", "zod", "package.json"),
  path.join(pluginRoot, "node_modules", "@modelcontextprotocol", "sdk", "package.json"),
];

// The marker is only trusted when all expected packages are also present.
// Partial installs (e.g. zod present, sdk missing) would previously pass
// the per-file check and the dispatch would crash on a missing import.
function installedOk() {
  if (!existsSync(installedMarker)) return false;
  if (!packageFiles.every(existsSync)) return false;
  try {
    const markerVersion = readFileSync(installedMarker, "utf8").trim();
    const pkg = JSON.parse(
      readFileSync(path.join(pluginRoot, "package.json"), "utf8")
    );
    return markerVersion === pkg.version;
  } catch {
    return false;
  }
}

const target = process.argv[2];
const installLock = path.join(pluginRoot, ".armorcopilot-installing");
const LOCK_STALE_MS = 10 * 60 * 1000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether the installer and its npm are both gone, for example because they were killed. */
function lockIsStale() {
  try {
    if (Date.now() - statSync(installLock).mtimeMs > LOCK_STALE_MS) return true;
    const pids = readFileSync(installLock, "utf8").split("\n").map(Number).filter((pid) => pid > 0);
    return pids.length > 0 && !pids.some(isRunning);
  } catch {
    return false;
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

/** The exit code of npm. Its process id goes into the lock, because it can outlive the installer. */
function runNpm() {
  return new Promise((resolve) => {
    const npm = spawn("npm", ["install", "--omit=dev", "--silent", "--no-audit", "--no-fund"], { cwd: pluginRoot, stdio: "ignore" });
    npm.on("error", () => resolve(1));
    npm.on("exit", (code) => resolve(code ?? 1));
    if (npm.pid) writeFileSync(installLock, `${process.pid}\n${npm.pid}`);
  });
}

/** Runs in its own process, so a hook that runs out of time does not stop it. */
async function install() {
  if (lockIsStale()) rmSync(installLock, { recursive: true, force: true });
  try {
    writeFileSync(installLock, String(process.pid), { flag: "wx" });
  } catch (error) {
    return error.code === "EEXIST" ? 0 : 1; // EEXIST: another process is installing.
  }
  try {
    if ((await runNpm()) !== 0) return 1;
    writeFileSync(installedMarker, JSON.parse(readFileSync(path.join(pluginRoot, "package.json"), "utf8")).version || "ok", "utf8");
    return 0;
  } finally {
    rmSync(installLock, { recursive: true, force: true });
  }
}

async function waitForInstall(untilMs) {
  process.stderr.write("[armorcopilot] installing dependencies (one-time)...\n");
  let failed = false;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "install"], { detached: true, stdio: "ignore" });
  child.on("exit", (code) => (failed ||= code !== 0));
  child.on("error", () => (failed = true));
  child.unref();
  while (!installedOk() && !failed && process.uptime() * 1000 < untilMs) await pause(100);
  return installedOk() ? "" : failed ? "could not install its packages. Run the ArmorCopilot installer again" : "is still installing its packages. Retry the call in a moment";
}

/** The answer of a hook that has no packages to run with. A local policy cannot be checked yet, so it blocks. */
async function answerWithoutPackages(problem) {
  const { loadConfig } = await import("./lib/config.mjs");
  const { denyPermissionRequest, denyPreTool } = await import("./lib/hook-output.mjs");
  const config = loadConfig();
  const event = process.env.COPILOT_HOOK_EVENT;
  const reason = `ArmorCopilot ${problem}.`;
  const deny = event === "PreToolUse" ? denyPreTool : event === "PermissionRequest" ? denyPermissionRequest : null;
  process.stderr.write(`[armorcopilot] ${reason}\n`);
  const blocks = deny && (config.mode === "enforce" || existsSync(config.policyFile));
  process.stdout.write(blocks ? `${JSON.stringify(deny(reason))}\n` : "", () => process.exit(0));
  await new Promise(() => {});
}

if (target === "install") process.exit(installedOk() ? 0 : await install());
if (!installedOk()) {
  const { loadConfig } = await import("./lib/config.mjs");
  const problem = await waitForInstall(target === "router" ? loadConfig().hookDeadlineMs : LOCK_STALE_MS);
  if (problem && target === "router") await answerWithoutPackages(problem);
  if (problem) {
    process.stderr.write(`[armorcopilot] ArmorCopilot ${problem}\n`);
    process.exit(1);
  }
}

// MCP servers and hook routers communicate with Copilot via JSON-RPC / JSON
// over stdio. Any non-JSON write to stdout corrupts the protocol and Copilot
// closes the transport. Redirect console.* to stderr so dependencies (the
// ArmorIQ SDK in particular) can't accidentally pollute the channel.
const _consoleRedirect = (...a) => {
  const line = a
    .map((x) => (typeof x === "string" ? x : JSON.stringify(x, null, 0)))
    .join(" ");
  process.stderr.write(line + "\n");
};
for (const m of ["log", "info", "warn", "error", "debug", "trace"]) {
  console[m] = _consoleRedirect;
}

if (target === "router") {
  await import("./hook-router.mjs");
} else if (target === "mcp") {
  await import("./policy-mcp.mjs");
} else {
  process.stderr.write("[armorcopilot] bootstrap: unknown target '" + target + "'\n");
  process.exit(2);
}
