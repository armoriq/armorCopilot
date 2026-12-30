// Copilot CLI documents the fields at the top level. The nested copy is the Claude Code format.
export function denyPreTool(reason) {
  return {
    permissionDecision: "deny",
    permissionDecisionReason: reason,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason
    }
  };
}

export function denyPermissionRequest(reason) {
  return {
    behavior: "deny",
    message: reason,
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: {
        behavior: "deny",
        message: reason
      }
    }
  };
}

/** Copilot drops this output for prompt hooks, so the router also shows the reason on stderr. */
export function blockPrompt(reason) {
  return {
    decision: "block",
    reason
  };
}

export function addPromptContext(context, hookEventName = "UserPromptSubmit") {
  return {
    additionalContext: context,
    hookSpecificOutput: {
      hookEventName,
      additionalContext: context
    }
  };
}
