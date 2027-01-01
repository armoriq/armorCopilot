# Changelog

## 0.2.0

- Monitor is the default mode. Calls outside the plan run and are named on stderr. `ARMORCOPILOT_MODE=enforce` blocks them as before.
- ArmorCopilot does not apply the mode set in ArmorIQ Tools. The session banner says so in Monitor.
- Your local policy blocks in both modes. A `policy.json` that cannot be read now blocks every call and says why.
- An API key ArmorIQ rejects blocks in both modes.
- SDK log lines go to stderr, so Copilot reads the hook's decision.
- A policy change the agent asks for is staged. `Policy confirm` shows it with a code, and `Policy confirm <code>` applies it. A change that leaves more than 40 rules, or a rule over 300 characters, is not staged, unless it only removes rules.
- Replies to `Policy ...` commands go to stderr, which Copilot shows. It drops the other output of prompt hooks.
- `Policy reset` clears the policy only as a command of its own, not when a rule contains the word.
- The first run installs its packages in the background and stays within the time limit. An install that was killed starts again on the next hook, and an install lock that cannot be read is replaced after ten minutes.
- Decisions use the output fields Copilot CLI documents.
- The hook decides within 20 seconds when ArmorIQ does not answer: enforce blocks, Monitor lets the call run.
