import { createHash, randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { writeJson } from "./fs-store.mjs";

/**
 * A policy change the agent asked for. It waits here until the user types
 * `Policy confirm`, which shows the change with a one-time code, and then
 * `Policy confirm <code>`. The agent's own reply never holds the code.
 */
const pendingFile = (dataDir) => path.join(dataDir, "policy-pending.json");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Characters that could start a new line, or show the text in another order.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const visible = (text) => text.replace(HIDDEN, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

/** The first matching rule wins, so the whole list is shown in its order. New rules are marked. */
function describe(current, next, formatRule) {
  const [before, after] = [current.map(formatRule), next.map(formatRule)];
  const removed = before.filter((rule) => !after.includes(rule));
  return [
    ...(removed.length ? ["Removes:", ...removed.map((rule) => `- ${rule}`)] : []),
    ...(after.length ? ["Rules after the change, first match wins:"] : ["No rules are left."]),
    ...after.map((rule, i) => `${i + 1}. ${rule}${before.includes(rule) ? "" : "  (new)"}`)
  ]
    .map(visible)
    .join("\n");
}

export async function stagePolicyChange({ dataDir, current, next, formatRule }) {
  if (same(current, next)) return "The policy already has these rules. Nothing to change.";
  await writeJson(pendingFile(dataDir), { from: digest(current), next });
  return `Staged, not applied yet:\n${describe(current, next, formatRule)}\nThe user types "Policy confirm" to review it and get a code, or "Policy cancel" to drop it.`;
}

async function readPending(dataDir) {
  try {
    const pending = JSON.parse(await readFile(pendingFile(dataDir), "utf8"));
    return Array.isArray(pending?.next) ? pending : null;
  } catch {
    return null;
  }
}

/** The reply to `Policy confirm` and `Policy cancel` typed by the user, or null for any other prompt. */
export async function settlePolicyChange({ dataDir, prompt, unreadable, current, formatRule, apply }) {
  const [, verb, code] = /^\s*policy\s+(confirm|cancel)(?:\s+(\S+))?\s*$/i.exec(prompt) ?? [];
  if (!verb) return null;
  const pending = await readPending(dataDir);
  if (!pending) return "No policy change is staged.";
  const drop = () => rm(pendingFile(dataDir), { force: true });
  if (verb.toLowerCase() === "cancel") {
    await drop();
    return "Dropped the staged policy change.";
  }
  if (unreadable) return `${unreadable}, or clear it with "Policy reset". Then ask for the change again.`;
  if (pending.from !== digest(current)) {
    await drop();
    return "The policy changed after this was staged, so it was dropped. Ask for the change again.";
  }
  const details = describe(current, pending.next, formatRule);
  const shown = digest([current, pending.next]);
  if (!code || code !== pending.code || shown !== pending.shown) {
    const fresh = randomBytes(4).toString("hex");
    await writeJson(pendingFile(dataDir), { ...pending, code: fresh, shown });
    return `Staged, not applied yet:\n${details}\nType "Policy confirm ${fresh}" to apply it, or "Policy cancel" to drop it.`;
  }
  await apply(pending.next);
  await drop();
  return `Applied:\n${details}`;
}
