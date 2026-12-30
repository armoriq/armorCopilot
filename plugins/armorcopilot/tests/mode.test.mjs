import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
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

test("a policy file that cannot be read blocks in both modes", (t) => {
  for (const mode of ["monitor", "enforce"]) {
    for (const content of ["{ not json", "[]", '{"policy":{"rules":"none"}}', '{"policy":{"rules":[{"id":"x","action":"dney","tool":"bash"}]}}']) {
      const out = runHook(t, { ARMORCOPILOT_MODE: mode }, null, (home) => fs.writeFileSync(path.join(home, "policy.json"), content));
      assert.match(out, /"permissionDecision":"deny".*cannot read your local policy/, `${mode} ${content}`);
    }
  }
});

test("a key ArmorIQ rejects is denied in both modes, and stdout holds only the decision", async (t) => {
  const server = http.createServer((_, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "This credential was revoked" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const mode of ["monitor", "enforce"]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "armorcopilot-key-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const child = spawn(process.execPath, [ROUTER], {
      env: {
        PATH: process.env.PATH, HOME: home, ARMORCOPILOT_DATA_DIR: home, COPILOT_HOOK_EVENT: "PreToolUse",
        ARMORCOPILOT_MODE: mode, ARMORIQ_API_KEY: "ak_test_rejected0000000000000000",
        BACKEND_ENDPOINT: origin, IAP_ENDPOINT: origin, PROXY_ENDPOINT: origin
      }
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stdin.end(JSON.stringify({ sessionId: "s1", cwd: home, toolName: "bash", toolArgs: '{"command":"ls"}' }));
    const [code] = await once(child, "close");
    assert.equal(code, 0, mode);
    const { hookSpecificOutput } = JSON.parse(stdout);
    assert.equal(hookSpecificOutput.permissionDecision, "deny", mode);
    assert.match(hookSpecificOutput.permissionDecisionReason, /rejected the stored API key/);
  }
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
