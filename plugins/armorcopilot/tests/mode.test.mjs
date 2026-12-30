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

test("a text rule sees every part of a call, and an unreadable policy can only be reset", async (t) => {
  const { evaluatePolicy, applyPolicyCommand, loadPolicyState, parsePolicyTextCommand } = await import("../scripts/lib/policy.mjs");
  const { handlePreToolUse } = await import("../scripts/lib/engine.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "armorcopilot-rule-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ HOME: dir, ARMORCOPILOT_DATA_DIR: dir });
  const file = config.policyFile;
  const rules = [{ id: "p1", action: "deny", tool: "*", anyParam: { $contains: "secret-dir" } }];
  fs.writeFileSync(file, JSON.stringify({ policy: { rules } }));
  const padding = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, "x"]));
  for (const tool_input of [
    "cat secret-dir",
    ["cat secret-dir"],
    { ...padding, command: "cat secret-dir" },
    { a: { b: { c: { d: { e: { f: "secret-dir" } } } } } }
  ]) {
    const out = await handlePreToolUse({ session_id: "s", tool_name: "bash", tool_input }, { ...config, apiKey: "" });
    assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(tool_input).slice(0, 60));
  }
  assert.equal(evaluatePolicy({ policy: { rules }, toolName: "bash", toolParams: { command: "ls" } }).allowed, true);

  const apply = async (command) => applyPolicyCommand({ policyFilePath: file, state: await loadPolicyState(file), command, actor: "user" });
  fs.writeFileSync(file, JSON.stringify({ policy: { rules: [{ id: "p1", action: "allow", tool: "*", anyParam: 5 }] } }));
  await apply({ kind: "update", update: { rules } });
  assert.equal((await loadPolicyState(file)).unreadable, true);
  for (const condition of [
    { anyParam: { $matches: "(" } },
    { params: { command: { $matches: "[" } } },
    { params: { a: { command: { $contians: "x" } } } },
    { params: { $matches: "x" } },
    { anyParam: { $contains: { $contains: "x" } } }
  ]) {
    fs.writeFileSync(file, JSON.stringify({ policy: { rules: [{ id: "p1", action: "deny", tool: "*", ...condition }] } }));
    assert.equal((await loadPolicyState(file)).unreadable, true, JSON.stringify(condition));
  }
  await apply({ kind: "reset" });
  await apply({ kind: "update", update: { rules } });
  const state = await loadPolicyState(file);
  assert.deepEqual([state.unreadable, state.policy.rules.length], [false, 1]);

  for (const [phrase, command] of [
    ["foo(", "foo(1)"],
    ["eval(x)", "eval(x)"],
    ["$(whoami)", "echo $(whoami)"],
    ["arr[0]", "echo arr[0]"],
    ["^rm -rf", "rm -rf /tmp/x"],
    ["curl|wget", "wget x"]
  ]) {
    const { update } = parsePolicyTextCommand(`Policy new: deny bash for "${phrase}"`, state);
    const check = (text) => evaluatePolicy({ policy: update, toolName: "bash", toolParams: { command: text } }).allowed;
    assert.deepEqual([check(command), check("ls")], [false, true], phrase);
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

test("a backend that never answers is decided before Copilot's own limit", async (t) => {
  const server = http.createServer(() => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.ok(loadConfig({}).hookDeadlineMs <= 25000 && loadConfig({ ARMORCOPILOT_HOOK_DEADLINE_MS: "90000" }).hookDeadlineMs <= 25000);
  for (const mode of ["enforce", "monitor"]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "armorcopilot-slow-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const started = Date.now();
    const child = spawn(process.execPath, [ROUTER], {
      env: {
        PATH: process.env.PATH, HOME: home, ARMORCOPILOT_DATA_DIR: home, COPILOT_HOOK_EVENT: "PreToolUse",
        ARMORCOPILOT_MODE: mode, ARMORCOPILOT_HOOK_DEADLINE_MS: "700", ARMORIQ_API_KEY: "ak_test_slow00000000000000000000",
        BACKEND_ENDPOINT: origin, IAP_ENDPOINT: origin, PROXY_ENDPOINT: origin
      }
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stdin.end(JSON.stringify({ sessionId: "s1", cwd: home, toolName: "bash", toolArgs: '{"command":"ls"}' }));
    const [code] = await once(child, "close");
    assert.equal(code, 0, mode);
    assert.ok(Date.now() - started < 5000, `${mode} took ${Date.now() - started} ms`);
    if (mode === "monitor") assert.equal(stdout, "");
    else {
      const out = JSON.parse(stdout);
      assert.equal(out.permissionDecision, "deny");
      assert.match(out.permissionDecisionReason, /did not answer in time/);
      assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    }
  }
});

test("policy_update and policy_read leave an unreadable policy file alone", async (t) => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "armorcopilot-mcp-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "policy.json");
  fs.writeFileSync(file, "{ not json");
  const client = new Client({ name: "test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../scripts/policy-mcp.mjs", import.meta.url))],
    env: { PATH: process.env.PATH, HOME: home, ARMORCOPILOT_DATA_DIR: home },
    stderr: "ignore"
  }));
  const text = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text;
  assert.match(await text("policy_update", { update: { reason: "test", mode: "replace", rules: [] } }), /cannot read your local policy/);
  assert.match(await text("policy_update", { text: "Policy reset" }), /cannot read your local policy/);
  assert.match(await text("policy_read", {}), /cannot read your local policy/);
  assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
});
