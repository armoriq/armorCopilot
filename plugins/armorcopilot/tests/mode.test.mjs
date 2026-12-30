import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../scripts/lib/config.mjs";

const ROUTER = fileURLToPath(new URL("../scripts/hook-router.mjs", import.meta.url));

function runHook(t, env = {}, policy = null, prepare = () => {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "armorcopilot-mode-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (policy) fs.writeFileSync(path.join(home, "policy.json"), JSON.stringify(policy));
  prepare(home);
  const run = spawnSync(process.execPath, [ROUTER], {
    env: { PATH: process.env.PATH, HOME: home, ARMORCOPILOT_DATA_DIR: home, COPILOT_HOOK_EVENT: "PreToolUse", ...env },
    input: JSON.stringify({ sessionId: "s1", cwd: home, toolName: "bash", toolArgs: JSON.stringify({ command: "ls" }) }),
    encoding: "utf8"
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

test("the mode is monitor unless it is set", () => {
  assert.equal(loadConfig({}).mode, "monitor");
  assert.equal(loadConfig({ ARMORCOPILOT_MODE: "enforce" }).mode, "enforce");
  assert.equal(loadConfig({ COPILOT_PLUGIN_OPTION_MODE: "enforce" }).mode, "enforce");
  assert.equal(loadConfig({ ARMORCOPILOT_MODE: "typo" }).mode, "enforce");
});

test("a call without a plan runs by default and is denied in enforce", (t) => {
  assert.doesNotMatch(runHook(t), /deny/);
  assert.match(runHook(t, { ARMORCOPILOT_MODE: "enforce" }), /deny.*intent plan missing/);
});

test("the local policy still blocks by default, on every event and when the session state cannot be read", (t) => {
  const policy = {
    version: 1,
    updatedAt: new Date().toISOString(),
    updatedBy: "test",
    policy: { rules: [{ id: "no-bash", action: "deny", tool: "bash" }] },
    history: []
  };
  assert.match(runHook(t, {}, policy), /deny.*no-bash|deny.*policy/i);
  assert.match(runHook(t, { COPILOT_HOOK_EVENT: "PermissionRequest" }, policy), /"behavior":"deny"/);
  assert.match(runHook(t, {}, policy, (home) => fs.mkdirSync(path.join(home, "runtime.json"))), /deny/);
});
