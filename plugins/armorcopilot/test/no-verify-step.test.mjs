import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { loadConfig } from "../scripts/lib/config.mjs";
import { handlePreToolUse } from "../scripts/lib/engine.mjs";

test("a tool call never posts to /iap/verify-step, which conmap removed", async () => {
  const paths = [];
  const server = http.createServer((req, res) => {
    paths.push(req.url);
    req.resume();
    req.on("end", () => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "armorcopilot-"));
  try {
    const config = loadConfig({
      ARMORCOPILOT_DATA_DIR: dataDir,
      ARMORCOPILOT_BACKEND_ENDPOINT: origin,
      ARMORCOPILOT_IAP_ENDPOINT: origin,
      ARMORCOPILOT_PROXY_ENDPOINT: origin,
      ARMORCOPILOT_VERIFY_STEP_URL: `${origin}/iap/verify-step`,
      CSRG_VERIFY_ENABLED: "true",
      ARMORCOPILOT_TIMEOUT_MS: "2000",
    });

    await handlePreToolUse(
      { session_id: "s-1", tool_name: "bash", tool_input: { command: "ls" }, intent_token: "a.b.c" },
      config
    );

    assert.deepEqual(paths.filter((p) => p.includes("verify-step")), []);
  } finally {
    server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
