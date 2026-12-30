# Changelog

## 0.2.0

- Monitor is the default mode. Calls outside the plan run and are named on stderr. `ARMORCOPILOT_MODE=enforce` blocks them as before.
- ArmorCopilot does not apply the mode set in ArmorIQ Tools. The session banner says so in Monitor.
- Your local policy blocks in both modes. A `policy.json` that cannot be read now blocks every call and says why.
- An API key ArmorIQ rejects blocks in both modes.
- SDK log lines go to stderr, so Copilot reads the hook's decision.
- Decisions use the output fields Copilot CLI documents.
- The hook decides within 20 seconds when ArmorIQ does not answer: enforce blocks, Monitor lets the call run.
