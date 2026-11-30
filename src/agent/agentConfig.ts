/* eslint-disable @typescript-eslint/naming-convention -- keys are defined by the agents' config formats */
/**
 * Pure helpers that add / remove npm-import-validator entries in AI-agent config
 * files without touching anything else in them. Used by the VS Code setup command.
 */
import { CURSOR_COMMAND_MATCHER } from "./hookAdapters";

export const ENTRY_NAME = "npm-import-validator";
const HOOK_TIMEOUT_SECONDS = 60;

type Json = Record<string, unknown>;

function asObject(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** True for hook commands this tool installed (they reference its CLI with `hook`). */
function isOurCommand(command: unknown): boolean {
  return typeof command === "string" && command.includes(ENTRY_NAME) && /\bhook\b/.test(command);
}

/** Quotes a path for a POSIX shell / cmd command string. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

export function hookCommand(nodePath: string, cliPath: string, agent: string): string {
  return `${shellQuote(nodePath)} ${shellQuote(cliPath)} hook ${agent}`;
}

// --- Claude Code: ~/.claude/settings.json -----------------------------------

function withoutOurClaudeHooks(groups: unknown[]): unknown[] {
  return groups
    .map((group) => {
      const g = asObject(group);
      const hooks = asArray(g.hooks).filter((h) => !isOurCommand(asObject(h).command));
      return { ...g, hooks };
    })
    .filter((g) => (g.hooks as unknown[]).length > 0);
}

export function addClaudeCodeHook(settings: Json, command: string): Json {
  const hooks = asObject(settings.hooks);
  const preToolUse = withoutOurClaudeHooks(asArray(hooks.PreToolUse));
  preToolUse.push({ matcher: "Bash", hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }] });
  return { ...settings, hooks: { ...hooks, PreToolUse: preToolUse } };
}

export function removeClaudeCodeHook(settings: Json): Json {
  const hooks = asObject(settings.hooks);
  if (!Array.isArray(hooks.PreToolUse)) {
    return settings;
  }
  const preToolUse = withoutOurClaudeHooks(hooks.PreToolUse);
  const nextHooks: Json = { ...hooks, PreToolUse: preToolUse };
  if (preToolUse.length === 0) {
    delete nextHooks.PreToolUse;
  }
  const next: Json = { ...settings, hooks: nextHooks };
  if (Object.keys(nextHooks).length === 0) {
    delete next.hooks;
  }
  return next;
}

// --- Cursor: ~/.cursor/hooks.json -------------------------------------------

export function addCursorHook(config: Json, command: string): Json {
  const hooks = asObject(config.hooks);
  const entries = asArray(hooks.beforeShellExecution).filter((h) => !isOurCommand(asObject(h).command));
  entries.push({ command, matcher: CURSOR_COMMAND_MATCHER, timeout: HOOK_TIMEOUT_SECONDS });
  return { version: 1, ...config, hooks: { ...hooks, beforeShellExecution: entries } };
}

export function removeCursorHook(config: Json): Json {
  const hooks = asObject(config.hooks);
  if (!Array.isArray(hooks.beforeShellExecution)) {
    return config;
  }
  const entries = hooks.beforeShellExecution.filter((h) => !isOurCommand(asObject(h).command));
  const nextHooks: Json = { ...hooks, beforeShellExecution: entries };
  if (entries.length === 0) {
    delete nextHooks.beforeShellExecution;
  }
  return { ...config, hooks: nextHooks };
}

// --- Antigravity: ~/.gemini/config/hooks.json (named hooks) -----------------

export function addAntigravityHook(config: Json, command: string): Json {
  return {
    ...config,
    [ENTRY_NAME]: {
      PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }] }],
    },
  };
}

export function removeNamedEntry(config: Json): Json {
  const next = { ...config };
  delete next[ENTRY_NAME];
  return next;
}

// --- MCP server maps (Cursor / Antigravity: `mcpServers`) -------------------

export interface StdioServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export function addMcpServer(config: Json, server: StdioServer, key = "mcpServers"): Json {
  return { ...config, [key]: { ...asObject(config[key]), [ENTRY_NAME]: { ...server } } };
}

export function removeMcpServer(config: Json, key = "mcpServers"): Json {
  const servers = { ...asObject(config[key]) };
  if (!(ENTRY_NAME in servers)) {
    return config;
  }
  delete servers[ENTRY_NAME];
  return { ...config, [key]: servers };
}

export function hasMcpServer(config: Json, key = "mcpServers"): boolean {
  return ENTRY_NAME in asObject(config[key]);
}

export function hasClaudeCodeHook(settings: Json): boolean {
  return asArray(asObject(settings.hooks).PreToolUse).some((g) =>
    asArray(asObject(g).hooks).some((h) => isOurCommand(asObject(h).command))
  );
}

export function hasCursorHook(config: Json): boolean {
  return asArray(asObject(config.hooks).beforeShellExecution).some((h) => isOurCommand(asObject(h).command));
}

// --- Agent rules (AGENTS.md / GEMINI.md) -------------------------------------

const RULES_START = "<!-- npm-import-validator:start -->";
const RULES_END = "<!-- npm-import-validator:end -->";

export const AGENT_RULES = `${RULES_START}
## Dependency safety (npm-import-validator)

Attackers publish npm packages with look-alike names (letters from other alphabets, typos, missing scopes) and register names that AI assistants tend to hallucinate.

- Before running any \`npm\`/\`pnpm\`/\`yarn\`/\`bun\` install or add, or any \`npx\`/\`dlx\`/\`create\` command, call the \`check_install_command\` tool of the **npm-import-validator** MCP server (or run \`npm-import-validator check-command "<command>"\`).
- Before adding a dependency or writing an import of a package you have not verified, call \`check_packages\`. After writing code with new imports, call \`scan_imports\`.
- Verdict **block**: do not install it. Use the suggested package or look up the official name; never retry the same name.
- Verdict **warn**: explain the risk to the user and get confirmation before installing.
${RULES_END}`;

export function upsertRules(text: string): string {
  const start = text.indexOf(RULES_START);
  const end = text.indexOf(RULES_END);
  if (start >= 0 && end > start) {
    return `${text.slice(0, start)}${AGENT_RULES}${text.slice(end + RULES_END.length)}`;
  }
  const separator = text.length === 0 ? "" : text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  return `${text}${separator}${AGENT_RULES}\n`;
}

export function removeRules(text: string): string {
  const start = text.indexOf(RULES_START);
  const end = text.indexOf(RULES_END);
  if (start < 0 || end < start) {
    return text;
  }
  return `${text.slice(0, start).replace(/\n+$/, "\n")}${text.slice(end + RULES_END.length).replace(/^\n+/, "")}`.replace(/^\n+$/, "");
}

export function hasRules(text: string): boolean {
  return text.includes(RULES_START);
}
