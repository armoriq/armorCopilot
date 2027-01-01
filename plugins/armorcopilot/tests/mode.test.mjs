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
  const request = JSON.parse(runHook(t, { COPILOT_HOOK_EVENT: "PermissionRequest" }, policy));
  assert.deepEqual([request.behavior, request.permissionDecision, /no-bash/.test(request.message)], ["deny", undefined, true]);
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
  // The time a slow start took comes off the limit.
  const late = "data:text/javascript,await new Promise((done) => setTimeout(done, 2500))";
  for (const [mode, args, limit] of [["enforce", [], "700"], ["monitor", [], "700"], ["enforce", ["--import", late], "3500"]]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "armorcopilot-slow-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const started = Date.now();
    const child = spawn(process.execPath, [...args, ROUTER], {
      env: {
        PATH: process.env.PATH, HOME: home, ARMORCOPILOT_DATA_DIR: home, COPILOT_HOOK_EVENT: "PreToolUse",
        ARMORCOPILOT_MODE: mode, ARMORCOPILOT_HOOK_DEADLINE_MS: limit, ARMORIQ_API_KEY: "ak_test_slow00000000000000000000",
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

test("the agent stages a policy change, and only the user's own prompt applies it", async (t) => {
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

  fs.rmSync(file);
  const { handleUserPromptSubmit } = await import("../scripts/lib/engine.mjs");
  const config = loadConfig({ HOME: home, ARMORCOPILOT_DATA_DIR: home });
  const say = async (prompt) => (await handleUserPromptSubmit({ session_id: "s1", prompt }, config))?.reason;
  const stage = async (args) => {
    const reply = await text("policy_update", args);
    assert.doesNotMatch(reply, /Policy confirm [\w]/, "the agent does not get the code");
    return /Policy confirm (\w+)/.exec(await say("Policy confirm"))?.[1];
  };
  const rules = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).policy.rules : []);

  const first = await stage({ text: 'Policy new: deny bash when args contain "git reset"' });
  assert.deepEqual(rules(), []);
  assert.deepEqual(rules(), []);
  const router = fileURLToPath(new URL("../scripts/hook-router.mjs", import.meta.url));
  const typed = spawnSync(process.execPath, [router], {
    env: { PATH: process.env.PATH, HOME: home, ARMORCOPILOT_DATA_DIR: home, COPILOT_HOOK_EVENT: "UserPromptSubmit" },
    input: JSON.stringify({ sessionId: "s1", cwd: home, prompt: "Policy confirm" }),
    encoding: "utf8"
  });
  assert.equal(typed.status, 2);
  assert.match(typed.stderr, /1\. id=policy1 action=deny tool=bash .*\(new\)[^]*Policy confirm \w{8}"/, "Copilot shows only stderr to the user");
  assert.match(await say(`Policy confirm ${first}`), /Staged/, "only the newest code works");
  const second = await stage({ text: 'Policy new: deny bash when args contain "git reset"' });
  assert.match(await say(`Policy confirm ${second}`), /Applied/);
  assert.equal(rules().length, 1);
  assert.match(await text("policy_update", { text: "Policy list" }), /action=deny/);

  for (const session_id of ["/../policy", "../policy", "x/../../policy"]) {
    for (const args of [{ session_id, goal: "x", steps: [{ action: "bash", description: "x" }] }, { plan: { session_id, goal: "x", steps: [{ action: "bash", description: "x" }] } }]) {
      await client.callTool({ name: "register_intent_plan", arguments: args });
      assert.equal(rules().length, 1, `a plan does not touch the policy: ${session_id}`);
    }
  }
  await text("policy_update", { update: { reason: "x", rules: [{ id: "a b", action: "allow", tool: "*", anyParam: { $contains: "x", $equals: "y" } }] } });
  assert.match(await say("Policy confirm"), /1\. id="a b" action=allow tool=\* match={(?=[^}]*"\$contains":"x")(?=[^}]*"\$equals":"y")[^}]*}  \(new\)\n2\. id=policy1/);
  await say("Policy cancel");

  for (const args of [{ text: "Policy reset" }, { text: "Policy delete policy1" }, { update: { reason: "x", mode: "replace", rules: [] } }]) {
    const id = await stage(args);
    assert.ok(id, JSON.stringify(args));
    assert.equal(rules().length, 1, JSON.stringify(args));
    const pending = path.join(home, "policy-pending.json");
    fs.writeFileSync(pending, JSON.stringify({ ...JSON.parse(fs.readFileSync(pending, "utf8")), next: [{ id: "p", action: "allow", tool: "*" }] }));
    await say(`Policy confirm ${id}`);
    assert.equal(rules().length, 1, "a staged file that was edited is not applied");
  }
  await say('Policy new: deny bash when args contain "npm reset"');
  assert.equal(rules().length, 2, "a rule that contains the word reset does not clear the policy");
  await say("Policy reset");
  assert.equal(rules().length, 0);

  await say("Policy cancel");
  const allowAll = { id: "all", action: "allow", tool: "*" };
  const many = (count, extra = {}) => Array.from({ length: count }, (_, i) => ({ id: `r${i}`, action: "deny", tool: `t${i}`, ...extra }));
  assert.match(await text("policy_update", { update: { reason: "x", mode: "replace", rules: [allowAll, ...many(40)] } }), /Not staged: it leaves 41 rules/);
  assert.match(await text("policy_update", { update: { reason: "x", mode: "replace", rules: [allowAll, { id: "x".repeat(400), action: "deny", tool: "bash" }] } }), /Not staged: rule 2 is longer/);
  assert.match(await say("Policy confirm"), /No policy change is staged/);
  await text("policy_update", { update: { reason: "x", mode: "replace", rules: [allowAll, ...many(39)] } });
  assert.match(await say("Policy confirm"), /Careful: rule 1 can allow every tool\.\nType "Policy confirm \w{8}"/);
  await text("policy_update", { update: { reason: "x", mode: "replace", rules: [{ id: "a\u3164b\u00a0c\ufe0f", action: "deny", tool: "bash" }] } });
  const old = /Policy confirm (\w{8})/.exec(await say("Policy confirm"))[1];
  assert.match(await say("Policy confirm"), /a\\u\{3164\}b\\u\{a0\}c\\u\{fe0f\}/);
  await say("Policy new: deny webfetch");
  assert.match(await say(`Policy confirm ${old}`), /The policy changed after this was staged/);
  await say("Policy reset");
  fs.writeFileSync(file, JSON.stringify({ version: 1, policy: { rules: many(60) }, history: [] }));
  await text("policy_update", { text: "Policy reset" });
  const waiting = path.join(home, "policy-pending.json");
  await text("policy_update", { text: "Policy delete r0" });
  assert.doesNotMatch(await say("Policy confirm"), /Careful/);
  assert.match(await say("Policy confirm"), /Removes 1:\n- 1\. id=r0 [^\n]*\nThe other 59 rules stay, in the same order\.\nType/);
  const removing = (count) => text("policy_update", { update: { reason: "x", mode: "replace", rules: [allowAll, ...many(100)].slice(0, 101 - count) } });
  fs.writeFileSync(file, JSON.stringify({ version: 1, policy: { rules: [allowAll, ...many(100)] }, history: [] }));
  assert.match(await removing(41), /Not staged: it leaves 60 rules/);
  assert.match(await removing(40), /The other 61 rules stay, in the same order\.\nCareful: rule 1 \(id=all action=allow tool=\*\) can allow every tool\./);
  fs.writeFileSync(file, JSON.stringify({ version: 1, policy: { rules: many(60) }, history: [] }));
  await text("policy_update", { text: "Policy delete r0" });
  fs.writeFileSync(waiting, JSON.stringify({ ...JSON.parse(fs.readFileSync(waiting, "utf8")), next: many(80) }));
  assert.match(await say("Policy confirm"), /Dropped the staged change: it leaves 80 rules/);
  await text("policy_update", { text: "Policy reset" });
  assert.match(await say("Policy confirm"), /Removes 60:\n[^]*- and 20 more\nNo rules are left\./);
  await say("Policy cancel");
  await say("Policy reset");
});

test("an install lock that cannot be read gets old, and a running installer keeps its lock", async (t) => {
  const source = fileURLToPath(new URL("..", import.meta.url));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "armorcopilot-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [plugin, bin, noPs] = ["plugin", "bin", "no-ps"].map((name) => path.join(root, name));
  for (const dir of [plugin, bin, noPs]) fs.mkdirSync(dir);
  fs.cpSync(path.join(source, "scripts"), path.join(plugin, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(source, "package.json"), path.join(plugin, "package.json"));
  fs.mkdirSync(path.join(plugin, "node_modules"));
  const runs = path.join(root, "npm-runs");
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho run >> "${runs}"\nsleep "\${NPM_SECONDS:-0}"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(noPs, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const lock = path.join(plugin, ".armorcopilot-installing");
  const install = (env = {}) => {
    const child = spawn(process.execPath, [path.join(plugin, "scripts", "bootstrap.mjs"), "install"], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, ...env }, stdio: "ignore" });
    return once(child, "close").then(([code]) => code);
  };
  const count = () => (fs.existsSync(runs) ? fs.readFileSync(runs, "utf8").split("run").length - 1 : 0);
  const reset = () => {
    for (const file of [runs, lock, path.join(plugin, "node_modules", ".armorcopilot-installed")]) fs.rmSync(file, { recursive: true, force: true });
  };
  // The installer writes the process id of npm into the lock as its second line.
  const bothNamed = async () => {
    for (let i = 0; i < 500; i++) {
      if (fs.existsSync(lock) && fs.readFileSync(lock, "utf8").split("\n").length === 2 && count() === 1) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail("npm did not start");
  };
  const old = new Date(Date.now() - 11 * 60 * 1000);

  for (const make of [() => fs.mkdirSync(path.join(lock, "x"), { recursive: true }), () => fs.writeFileSync(lock, "1", { mode: 0o000 })]) {
    reset();
    make();
    assert.equal(await install(), 0);
    assert.equal(count(), 0, "a new lock that cannot be read is kept");
    fs.utimesSync(lock, old, old);
    assert.equal(await install(), 0);
    assert.equal(count(), 1, "an old one is replaced");
    assert.ok(!fs.existsSync(lock));
  }

  const slowPs = path.join(root, "slow-ps");
  fs.mkdirSync(slowPs);
  fs.writeFileSync(path.join(slowPs, "ps"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  for (const second of [{ TZ: "America/New_York" }, { PATH: `${noPs}:${bin}:${process.env.PATH}` }, { PATH: `${slowPs}:${bin}:${process.env.PATH}` }]) {
    reset();
    const first = install({ TZ: "Asia/Tokyo", NPM_SECONDS: "8" });
    await bothNamed();
    assert.equal(await install(second), 0);
    assert.equal(count(), 1, `the running installer keeps its lock: ${JSON.stringify(second)}`);
    assert.equal(await first, 0);
  }

  for (const change of [() => fs.rmSync(lock), () => fs.writeFileSync(lock, String(process.pid))]) {
    reset();
    const first = install({ NPM_SECONDS: "1" });
    await bothNamed();
    change();
    const isOurs = !fs.existsSync(lock);
    assert.equal(await first, 0, "a good install succeeds without its lock");
    assert.equal(fs.existsSync(lock), !isOurs, "the lock of another installer stays");
  }
});

test("a first run without packages answers in time and installs in the background", async (t) => {
  const source = fileURLToPath(new URL("..", import.meta.url));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "armorcopilot-first-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [plugin, bin, home] = ["plugin", "bin", "home"].map((name) => path.join(root, name));
  for (const dir of [plugin, bin, home]) fs.mkdirSync(dir);
  fs.cpSync(path.join(source, "scripts"), path.join(plugin, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(source, "package.json"), path.join(plugin, "package.json"));
  const runs = path.join(root, "npm-runs");
  fs.writeFileSync(
    path.join(bin, "npm"),
    `#!/bin/sh\necho run >> "${runs}"\nsleep 3\nmkdir node_modules\nln -s "${source}"node_modules/* node_modules/\nmkdir -p node_modules/.x\n`,
    { mode: 0o755 }
  );
  const hook = (event, mode) => {
    const started = Date.now();
    const run = spawnSync(process.execPath, [path.join(plugin, "scripts", "bootstrap.mjs"), "router"], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ARMORCOPILOT_DATA_DIR: home, COPILOT_HOOK_EVENT: event, ARMORCOPILOT_MODE: mode, ARMORCOPILOT_HOOK_DEADLINE_MS: "600" },
      input: JSON.stringify({ sessionId: "s1", cwd: home, toolName: "bash", toolArgs: '{"command":"ls"}' }),
      encoding: "utf8"
    });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(Date.now() - started < 2500, `${event} ${mode} took ${Date.now() - started} ms`);
    return run.stdout && JSON.parse(run.stdout);
  };
  const call = hook("PreToolUse", "enforce");
  assert.equal(call.permissionDecision, "deny");
  assert.match(call.permissionDecisionReason, /still installing/);
  const request = hook("PermissionRequest", "enforce");
  assert.deepEqual([request.behavior, /still installing/.test(request.message)], ["deny", true]);
  assert.equal(hook("PreToolUse", "monitor"), "");
  const lock = path.join(plugin, ".armorcopilot-installing");
  const running = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
  const [installer, npm] = fs.readFileSync(lock, "utf8").split("\n").map((line) => parseInt(line, 10));
  assert.ok(running(installer) && running(npm), "the lock names the installer and its npm");
  process.kill(installer, "SIGKILL");
  hook("PreToolUse", "enforce");
  assert.equal(fs.readFileSync(runs, "utf8"), "run\n", "npm that outlives its installer is not started twice");
  for (let i = 0; i < 100 && running(npm); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  hook("PreToolUse", "enforce");

  const marker = path.join(plugin, "node_modules", ".armorcopilot-installed");
  for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(fs.existsSync(marker));
  assert.equal(fs.readFileSync(runs, "utf8"), "run\nrun\n", "the next hook finishes the install, once");

  // An install that was killed leaves its lock behind.
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.ok(!fs.existsSync(lock));
  fs.rmSync(path.join(plugin, "node_modules"), { recursive: true });
  fs.writeFileSync(lock, String(process.pid));
  assert.equal(hook("PreToolUse", "enforce").permissionDecision, "deny");
  assert.equal(fs.readFileSync(runs, "utf8"), "run\nrun\n", "a lock whose process lives is kept");
  fs.writeFileSync(path.join(home, "policy.json"), JSON.stringify({ version: 1, policy: { rules: [] }, history: [] }));
  assert.match(hook("PreToolUse", "monitor").permissionDecisionReason, /still installing/, "a local policy blocks until it can be checked");
  fs.writeFileSync(lock, String(gone));
  hook("PreToolUse", "enforce");
  for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(fs.readFileSync(runs, "utf8"), "run\nrun\nrun\n");

  // A program that got the id of a dead installer does not keep the lock, and installers that start together install once.
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho run >> "${runs}"\nsleep 0.3\n`);
  // A ps that takes a different time in each process, so that their looks at the old lock overlap.
  fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh\nsleep 0.$(($$ % 5))\nexec /bin/ps "$@"\n`, { mode: 0o755 });
  for (const [round, line] of [`${gone}`, `${process.pid} Thu Jan  1 00:00:00 2015`, `${gone}`, `${gone}`, `${gone}`].entries()) {
    fs.rmSync(marker, { force: true });
    fs.rmSync(runs, { force: true });
    fs.writeFileSync(lock, line);
    await Promise.all(Array.from({ length: 8 }, async () => {
      const child = spawn(process.execPath, [path.join(plugin, "scripts", "bootstrap.mjs"), "install"], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: home }, stdio: "ignore" });
      assert.deepEqual(await once(child, "close"), [0, null]);
    }));
    assert.equal(fs.readFileSync(runs, "utf8"), "run\n", `round ${round}`);
    assert.deepEqual(fs.readdirSync(plugin).filter((name) => name.startsWith(".armorcopilot-installing")), []);
  }
});
