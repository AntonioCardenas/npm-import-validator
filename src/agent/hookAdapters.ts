/* eslint-disable @typescript-eslint/naming-convention -- field names are defined by the agents' hook protocols */
/**
 * Translates between AI-agent hook protocols and the install-command checker.
 *
 * Design rule: hooks never answer "allow". In every supported agent an explicit
 * "allow" auto-approves the tool call, which would silently bypass the user's own
 * approval settings (also for unrelated commands chained after an install). Hooks
 * only deny, ask, or stay neutral.
 *
 *  - Claude Code (PreToolUse, matcher "Bash"): neutral = no output. deny / ask via
 *    `hookSpecificOutput.permissionDecision`.
 *  - Cursor (beforeShellExecution, matcher limited to package-manager commands):
 *    there is no documented neutral response and invalid output blocks, so matched
 *    commands get "ask" (clean) or "deny" (blocked).
 *  - Antigravity (PreToolUse, matcher "run_command", runs for every command):
 *    neutral = `{}` (experimental: Antigravity documents `decision` as required).
 */
import type { CommandAssessment } from "../core/packageChecker";

export type HookAgent = "claude-code" | "cursor" | "antigravity";

export const HOOK_AGENTS: readonly HookAgent[] = ["claude-code", "cursor", "antigravity"];

export interface HookCommand {
  command: string;
  cwd?: string;
}

export interface HookOutput {
  stdout: string;
  exitCode: number;
}

/**
 * Regex for Cursor's `matcher` (applied to the shell command text) so the hook only
 * runs for package-manager install / execute commands.
 */
export const CURSOR_COMMAND_MATCHER =
  "\\b(npm|pnpm|yarn|bun)\\s+(-\\S+\\s+)*(i|install|add|a|in|ins|inst|insta|instal|isnt|isnta|isntal|isntall|exec|x|dlx|create|c|init|global)\\b|\\b(npx|pnpx|bunx)\\b";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Extracts the shell command from an agent's hook payload, or `null` if it isn't a shell call. */
export function readHookCommand(agent: HookAgent, payload: unknown): HookCommand | null {
  const input = asRecord(payload);
  if (!input) {
    return null;
  }
  const cwd = typeof input.cwd === "string" ? input.cwd : undefined;

  switch (agent) {
    case "claude-code": {
      if (input.tool_name !== undefined && input.tool_name !== "Bash") {
        return null;
      }
      const command = asRecord(input.tool_input)?.command;
      return typeof command === "string" ? { command, cwd } : null;
    }
    case "cursor": {
      return typeof input.command === "string" ? { command: input.command, cwd } : null;
    }
    case "antigravity": {
      const toolCall = asRecord(input.toolCall);
      if (toolCall?.name !== undefined && toolCall.name !== "run_command") {
        return null;
      }
      const command = asRecord(toolCall?.args)?.CommandLine;
      return typeof command === "string" ? { command, cwd } : null;
    }
  }
}

/** Response when there is nothing to say (not a shell call, not an install, or an internal error). */
export function neutralHookOutput(agent: HookAgent): HookOutput {
  switch (agent) {
    case "claude-code":
      return { stdout: "", exitCode: 0 };
    case "cursor":
      // Only reached for commands the matcher selected; never auto-approve them.
      return {
        stdout: JSON.stringify({ permission: "ask", user_message: "npm-import-validator: no packages to check in this command." }),
        exitCode: 0,
      };
    case "antigravity":
      return { stdout: "{}", exitCode: 0 };
  }
}

/** Maps a command assessment to the agent's hook response. */
export function formatHookOutput(agent: HookAgent, assessment: CommandAssessment): HookOutput {
  if (!assessment.isInstallCommand) {
    return neutralHookOutput(agent);
  }
  const { verdict, agentMessage, userMessage } = assessment;

  switch (agent) {
    case "claude-code": {
      if (verdict === "allow") {
        return { stdout: "", exitCode: 0 };
      }
      const hookSpecificOutput =
        verdict === "block"
          ? { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: agentMessage }
          : {
              hookEventName: "PreToolUse",
              permissionDecision: "ask",
              permissionDecisionReason: userMessage,
              additionalContext: agentMessage,
            };
      return { stdout: JSON.stringify({ hookSpecificOutput }), exitCode: 0 };
    }
    case "cursor": {
      return {
        stdout: JSON.stringify({
          permission: verdict === "block" ? "deny" : "ask",
          user_message: verdict === "allow" ? `✓ ${agentMessage}` : userMessage,
          agent_message: agentMessage,
        }),
        exitCode: 0,
      };
    }
    case "antigravity": {
      if (verdict === "allow") {
        return { stdout: "{}", exitCode: 0 };
      }
      return {
        stdout: JSON.stringify({
          decision: verdict === "block" ? "deny" : "ask",
          reason: verdict === "block" ? agentMessage : userMessage,
        }),
        exitCode: 0,
      };
    }
  }
}
