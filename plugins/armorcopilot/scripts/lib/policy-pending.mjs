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

// Characters that could start a new line, show the text in another order, or show nothing.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/gu;
// More than this is not read before it is confirmed.
const MAX_RULES = 40;
const MAX_RULE_CHARS = 300;
const visible = (text) => text.replace(HIDDEN, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

const cut = (text) => (text.length > MAX_RULE_CHARS ? `${text.slice(0, MAX_RULE_CHARS)}… (${text.length} characters)` : text);

/** The places of the rules a change takes away, or null when it does more than that. */
function removedPlaces(current, next) {
  let kept = 0;
  const removed = current.flatMap((rule, i) => {
    if (kept < next.length && JSON.stringify(rule) === JSON.stringify(next[kept])) {
      kept++;
      return [];
    }
    return [i];
  });
  return kept === next.length ? removed : null;
}

/** Why a change cannot be reviewed, or "". */
function tooLong(current, next, formatRule) {
  // What stays is not shown again, so each removed rule has to be.
  const removed = removedPlaces(current, next);
  if (removed && removed.length <= MAX_RULES) return "";
  if (next.length > MAX_RULES) return `it leaves ${next.length} rules, and only ${MAX_RULES} can be reviewed at once`;
  const long = next.findIndex((rule) => visible(formatRule(rule)).length > MAX_RULE_CHARS);
  return long === -1 ? "" : `rule ${long + 1} is longer than ${MAX_RULE_CHARS} characters`;
}

/**
 * The first matching rule wins, so the whole list is shown in its order. New rules are marked, and a rule
 * that can allow every tool, or uses a star, is named again at the end, next to the code.
 */
function describe(current, next, { formatRule, reach }) {
  const [before, after] = [current, next].map((rules) => rules.map((rule) => visible(formatRule(rule))));
  const hidden = after.length > MAX_RULES;
  const removed = hidden
    ? removedPlaces(current, next).map((i) => `${i + 1}. ${before[i]}`)
    : before.filter((rule) => !after.includes(rule));
  const more = removed.length - MAX_RULES;
  const careful = ["every tool", "many tools"].flatMap((tools) => {
    const found = next.flatMap((rule, i) => (reach(rule) === tools ? [hidden ? `${i + 1} (${cut(after[i])})` : i + 1] : []));
    return found.length ? [`Careful: rule ${found.slice(0, MAX_RULES).join(", ")} can allow ${tools}.`] : [];
  });
  return [
    ...(removed.length ? [`Removes ${removed.length}:`, ...removed.slice(0, MAX_RULES).map((rule) => `- ${cut(rule)}`)] : []),
    ...(more > 0 ? [`- and ${more} more`] : []),
    ...(hidden
      ? [`The other ${after.length} rules stay, in the same order.`]
      : [
          after.length ? "Rules after the change, first match wins:" : "No rules are left.",
          ...after.map((rule, i) => `${i + 1}. ${rule}${before.includes(rule) ? "" : "  (new)"}`)
        ]),
    ...careful
  ].join("\n");
}

export async function stagePolicyChange({ dataDir, current, next, rules }) {
  if (same(current, next)) return "The policy already has these rules. Nothing to change.";
  const problem = tooLong(current, next, rules.formatRule);
  if (problem) return `Not staged: ${problem}. Ask for a smaller change.`;
  await writeJson(pendingFile(dataDir), { from: digest(current), next });
  return `Staged, not applied yet:\n${describe(current, next, rules)}\nThe user types "Policy confirm" to review it and get a code, or "Policy cancel" to drop it.`;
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
export async function settlePolicyChange({ dataDir, prompt, unreadable, current, rules, apply }) {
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
  const problem = tooLong(current, pending.next, rules.formatRule);
  if (problem) {
    await drop();
    return `Dropped the staged change: ${problem}.`;
  }
  const details = describe(current, pending.next, rules);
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
