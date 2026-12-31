import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import path from "node:path";
import { z } from "zod";
import { loadConfig } from "./lib/config.mjs";
import { writeJson } from "./lib/fs-store.mjs";
import { extractAllowedActions, requestIntent } from "./lib/intent.mjs";
import { INTENT_PLAN_ZOD, PLAN_STEP_SCHEMA, normalizeIntentPlan } from "./lib/intent-schema.mjs";
import { applyPolicyCommand, computePolicyHash, allowsEveryTool, formatRule, loadPolicyState, parsePolicyTextCommand, POLICY_UNREADABLE_NOTICE } from "./lib/policy.mjs";
import { stagePolicyChange } from "./lib/policy-pending.mjs";
import { createAuditWal } from "./lib/audit-wal.mjs";
import { createIapService } from "./lib/iap-service.mjs";

const MATCHER_OPERATORS = z
  .object({
    $equals: z.string().optional(),
    $contains: z.string().optional(),
    $startsWith: z.string().optional(),
    $endsWith: z.string().optional(),
    $matches: z.string().optional(),
    $pathContains: z.string().optional()
  })
  .strict();

const POLICY_RULE_SCHEMA = z.object({
  id: z.string().min(1),
  action: z.enum(["allow", "deny", "require_approval"]),
  tool: z.string().min(1),
  dataClass: z.enum(["PCI", "PAYMENT", "PHI", "PII"]).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  // anyParam: matches a substring or operator spec across any string field
  // in the tool input. Plain string is sugar for { $contains: <string> }.
  anyParam: z.union([z.string().min(1), MATCHER_OPERATORS]).optional()
});

const POLICY_UPDATE_SCHEMA = z.object({
  reason: z.string().min(1),
  mode: z.enum(["replace", "merge"]).optional(),
  rules: z.array(POLICY_RULE_SCHEMA)
});

function toTextResult(text, extra = {}) {
  return {
    content: [{ type: "text", text }],
    structuredContent: {
      message: text,
      ...extra
    }
  };
}

/**
 * Some MCP clients (and Copilot itself sometimes pass complex tool arguments
 * as JSON-encoded strings instead of structured objects. Accept either form.
 *
 *   { goal: "...", steps: "[{...}]" }   → parse steps as JSON
 *   { plan:  "{\"goal\":...}" }         → parse plan envelope as JSON
 *   { goal: "...", steps: [{...}] }     → pass through
 */
function coercePlanArgs(args) {
  if (!args || typeof args !== "object") {
    return args;
  }
  // If caller wrapped the entire plan in a `plan` field (string or object),
  // unwrap it.
  if (args.plan !== undefined) {
    let unwrapped = args.plan;
    if (typeof unwrapped === "string") {
      try { unwrapped = JSON.parse(unwrapped); } catch { /* fall through */ }
    }
    if (unwrapped && typeof unwrapped === "object") {
      args = { ...unwrapped, ...args };
      delete args.plan;
    }
  }
  // Coerce stringified arrays/objects on known fields.
  if (typeof args.steps === "string") {
    try { args = { ...args, steps: JSON.parse(args.steps) }; } catch { /* leave as-is */ }
  }
  return args;
}

/** Listing answers at once. A change is staged for the user, never applied from here. */
async function answerPolicyCommand(config, state, command) {
  const result = await applyPolicyCommand({ policyFilePath: null, state, command, actor: "mcp" });
  if (result.state === state) return toTextResult(result.message, { version: state.version });
  const message = await stagePolicyChange({
    dataDir: config.dataDir,
    current: state.policy.rules,
    next: result.state.policy.rules,
    rules: { formatRule, allowsEveryTool }
  });
  return toTextResult(message, { version: state.version });
}

async function loadStateAndConfig() {
  const config = loadConfig();
  const state = await loadPolicyState(config.policyFile);
  return { config, state };
}

async function run() {
  const server = new McpServer({
    name: "armorcopilot-policy",
    version: "0.2.0"
  });

  server.registerTool(
    "policy_update",
    {
      title: "Policy Update",
      description: "List ArmorCopilot policy rules, or stage a change (update/delete/reset). A staged change applies only after the user types \"Policy confirm\" and the code it shows; tell them that.",
      inputSchema: {
        text: z.string().optional(),
        update: POLICY_UPDATE_SCHEMA.optional()
      }
    },
    async (args) => {
      const { config, state } = await loadStateAndConfig();
      if (!config.policyUpdateEnabled) {
        return toTextResult("ArmorCopilot policy updates are disabled.");
      }
      // Only the user may replace a policy nobody can read, from the prompt.
      if (state.unreadable) return toTextResult(POLICY_UNREADABLE_NOTICE);

      if (typeof args.text === "string" && args.text.trim()) {
        return answerPolicyCommand(config, state, parsePolicyTextCommand(args.text, state));
      }

      if (args.update) {
        // Tolerate JSON-string update payloads (some clients stringify objects).
        let updateInput = args.update;
        if (typeof updateInput === "string") {
          try { updateInput = JSON.parse(updateInput); } catch { /* let validator complain */ }
        }
        const parsed = POLICY_UPDATE_SCHEMA.safeParse(updateInput);
        if (!parsed.success) {
          return toTextResult(`Policy update rejected: ${parsed.error.message}`);
        }
        return answerPolicyCommand(config, state, { kind: "update", update: parsed.data });
      }

      return toTextResult("Policy update rejected: missing `text` or `update`.");
    }
  );

  server.registerTool(
    "policy_read",
    {
      title: "Policy Read",
      description: "Read current ArmorCopilot policy state",
      inputSchema: {
        id: z.string().optional()
      }
    },
    async (args) => {
      const { state } = await loadStateAndConfig();
      if (state.unreadable) return toTextResult(POLICY_UNREADABLE_NOTICE);
      if (typeof args.id === "string" && args.id.trim()) {
        const rule = state.policy.rules.find((entry) => entry.id === args.id.trim());
        if (!rule) {
          return toTextResult(`Policy rule not found: ${args.id}`);
        }
        return toTextResult(JSON.stringify(rule, null, 2), { rule });
      }
      return toTextResult(JSON.stringify(state, null, 2), {
        version: state.version,
        rules: state.policy.rules
      });
    }
  );

  // -----------------------------------------------------------------
  // register_intent_plan — Copilot calls this to declare its plan
  // -----------------------------------------------------------------
  server.registerTool(
    "register_intent_plan",
    {
      title: "Register Intent Plan",
      description:
        "Declare the tools you intend to use for this task. " +
        "Required by ArmorCopilot before any other tool call. " +
        "Without a registered plan, all tool calls will be blocked.",
      // Accept the canonical {goal, steps} shape AND the string-serialized
      // variants Copilot sometimes emits (steps as a JSON string, or the
      // whole plan wrapped in a `plan` field). The handler below coerces
      // them to the canonical shape before validating with INTENT_PLAN_ZOD.
      inputSchema: {
        goal: z.string().min(1).optional()
          .describe("One-line summary of what the plan accomplishes"),
        steps: z.union([
          z.array(PLAN_STEP_SCHEMA).min(1),
          z.string().min(1)
        ]).optional()
          .describe("Ordered list of tool calls (array, or JSON-stringified array)"),
        plan: z.union([INTENT_PLAN_ZOD, z.string().min(1)]).optional()
          .describe("Alternative: pass the whole plan as an object or JSON string")
      }
    },
    async (args) => {
      // Copilot sometimes serializes complex tool arguments as JSON strings
      // (e.g. steps: "[{...}]" instead of steps: [{...}]). Tolerate both.
      const coerced = coercePlanArgs(args);
      const parsed = INTENT_PLAN_ZOD.safeParse(coerced);
      if (!parsed.success) {
        return toTextResult(`Plan rejected: ${parsed.error.message}`);
      }

      const config = loadConfig();
      const plan = normalizeIntentPlan(parsed.data);

      // Write the local plan to pending-plan.<session_id>.json IMMEDIATELY
      // (or pending-plan.json as a legacy fallback) so PreToolUse has
      // something to enforce against. The SDK call (if any) runs entirely
      // in the background and updates the same file with the signed token
      // when it resolves.
      //
      // Why per-session: concurrent Copilot sessions would otherwise share
      // a single pending-plan.json and clobber each other's plans/tokens.
      // PreToolUse in engine.mjs already prefers the session-scoped path
      // and falls back to global, so we mirror writes to both paths for
      // both pre- and post-fix installs.
      //
      // Why fire-and-forget: Copilot's MCP transport closes its stdio pipe
      // around the ~1s mark. Any await we do here (loadPolicyState, the
      // SDK round-trip, even cold-start latency) eats into that budget.
      // Awaiting nothing on the network path keeps the MCP response under
      // ~100ms regardless of backend conditions.
      // The id becomes part of a file name. Any other value uses the global path only.
      const sessionId = /^[A-Za-z0-9_-]{1,128}$/.test(parsed.data.session_id ?? "") ? parsed.data.session_id : "";
      const globalPath = path.join(config.dataDir, "pending-plan.json");
      const sessionPath = sessionId
        ? path.join(config.dataDir, `pending-plan.${sessionId}.json`)
        : null;
      const pendingPath = sessionPath || globalPath;
      const pendingPayload = {
        plan,
        tokenRaw: "",
        allowedActions: Array.from(extractAllowedActions(plan)),
        expiresAt: undefined,
        registeredAt: Date.now()
      };
      await writeJson(pendingPath, pendingPayload);
      if (sessionPath) {
        // Mirror to the legacy global path so older readers still work.
        await writeJson(globalPath, pendingPayload);
      }

      let backendWillIssue = false;
      if (config.intentEndpoint || (config.useSdkIntent && config.apiKey)) {
        backendWillIssue = true;
        // Kick off the SDK call. When it resolves with a signed token, update
        // pending-plan.json so PreToolUse picks up the token on subsequent
        // calls. Errors are logged to stderr and otherwise swallowed.
        (async () => {
          try {
            const policyState = await loadPolicyState(config.policyFile);
            const result = await requestIntent(config, {
              prompt: parsed.data.goal,
              plan,
              session_id: "mcp",
              policy_hash: computePolicyHash(policyState.policy),
              policy: policyState.policy,
              validitySeconds: config.validitySeconds,
              metadata: { source: "copilot", planning: "copilot-registered" }
            });
            if (result?.tokenRaw) {
              await writeJson(pendingPath, {
                plan: result.plan || plan,
                tokenRaw: result.tokenRaw,
                allowedActions: Array.from(extractAllowedActions(result.plan || plan)),
                expiresAt: result.expiresAt,
                registeredAt: Date.now()
              });
              process.stderr.write(
                `[armorcopilot] backend token issued, tokenLen=${result.tokenRaw.length}\n`
              );
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            process.stderr.write(`[armorcopilot] intent capture failed: ${msg}\n`);
          }
        })();
      }

      const tokenInfo = backendWillIssue
        ? `Plan registered; ArmorIQ token issuing in background.`
        : "Plan stored locally (no ArmorIQ backend configured).";

      return toTextResult(
        `Intent registered: ${plan.steps.length} steps. ${tokenInfo}`,
        { steps: plan.steps.length, goal: parsed.data.goal }
      );
    }
  );

  // Background WAL flusher — drains queued audit rows in batches and ships
  // to /iap/audit. Embedded here because the MCP server is already a
  // long-lived stdio process; no need for a separate daemon binary the way
  // armorClaude needs one (Claude Code spawns a fresh node per hook).
  //
  // Tuning mirrors armorClaude#44 daemon for cross-product parity:
  //   - 5s interval  (AUDIT_FLUSH_INTERVAL_MS)
  //   - 100-row batch (AUDIT_FLUSH_THRESHOLD)
  // Errors are logged + retried on the next tick (offset isn't advanced
  // on failure).
  const flusher = setInterval(async () => {
    try {
      const config = loadConfig();
      if (!config.apiKey) return; // no backend configured; WAL just accumulates locally
      const wal = createAuditWal({ dataDir: config.dataDir });
      const { rows, endOffset } = await wal.readBatch(100);
      if (rows.length === 0) return;
      const iapService = createIapService(config);
      await iapService.shipAuditBatch(rows);
      await wal.advanceOffset(endOffset);
      process.stderr.write(
        `[armorcopilot-policy] flushed ${rows.length} audit rows -> offset=${endOffset}\n`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[armorcopilot-policy] flusher: ${msg}\n`);
    }
  }, 5000);
  flusher.unref?.();
  process.on("SIGTERM", () => clearInterval(flusher));
  process.on("SIGINT", () => clearInterval(flusher));

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

run().catch((error) => {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  process.stderr.write(`[armorcopilot-policy] ${message}\n`);
  process.exitCode = 1;
});
