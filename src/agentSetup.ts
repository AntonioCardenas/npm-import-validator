/* eslint-disable @typescript-eslint/naming-convention -- VS Code API class names and environment variables */
/**
 * "Set Up AI Agent Protection": installs the bundled CLI to a stable path and wires
 * it into AI coding agents (install-time hooks + MCP tools + rules), and registers the
 * MCP server with VS Code / Copilot when the API is available.
 */
import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile } from "child_process";
import {
  addAntigravityHook,
  addClaudeCodeHook,
  addCursorHook,
  addMcpServer,
  ENTRY_NAME,
  hasClaudeCodeHook,
  hasCursorHook,
  hasMcpServer,
  hasRules,
  hookCommand,
  removeClaudeCodeHook,
  removeCursorHook,
  removeMcpServer,
  removeNamedEntry,
  removeRules,
  upsertRules,
} from "./agent/agentConfig";

const CLI_DIR = path.join(os.homedir(), ".npm-import-validator");
const CLI_PATH = path.join(CLI_DIR, "cli.js");
const CLI_VERSION_FILE = path.join(CLI_DIR, "VERSION");
const PROMPT_STATE_KEY = "agentProtection.promptDismissed";

const PATHS = {
  claudeDir: path.join(os.homedir(), ".claude"),
  claudeSettings: path.join(os.homedir(), ".claude", "settings.json"),
  cursorDir: path.join(os.homedir(), ".cursor"),
  cursorHooks: path.join(os.homedir(), ".cursor", "hooks.json"),
  cursorMcp: path.join(os.homedir(), ".cursor", "mcp.json"),
  geminiDir: path.join(os.homedir(), ".gemini"),
  antigravityMcp: path.join(os.homedir(), ".gemini", "config", "mcp_config.json"),
  antigravityHooks: path.join(os.homedir(), ".gemini", "config", "hooks.json"),
  antigravityRules: path.join(os.homedir(), ".gemini", "GEMINI.md"),
};

type Json = Record<string, unknown>;

function extensionVersion(context: vscode.ExtensionContext): string {
  return String((context.extension?.packageJSON as { version?: string } | undefined)?.version ?? "0.0.0");
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = b.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) {
      return (pa[i] ?? 0) - (pb[i] ?? 0);
    }
  }
  return 0;
}

/**
 * Copies dist/cli.js to ~/.npm-import-validator/cli.js. On activation this only
 * refreshes an existing install (never creates one), and never downgrades.
 */
export function ensureAgentCli(context: vscode.ExtensionContext, create: boolean): string | undefined {
  const source = context.asAbsolutePath(path.join("dist", "cli.js"));
  const version = extensionVersion(context);
  const exists = fs.existsSync(CLI_PATH);
  if (!fs.existsSync(source) || (!exists && !create)) {
    return exists ? CLI_PATH : undefined;
  }
  let installed = "0.0.0";
  try {
    installed = fs.readFileSync(CLI_VERSION_FILE, "utf8").trim();
  } catch {
    // first install
  }
  if (!exists || compareVersions(version, installed) > 0 || (create && version === installed)) {
    fs.mkdirSync(CLI_DIR, { recursive: true });
    fs.copyFileSync(source, CLI_PATH);
    fs.chmodSync(CLI_PATH, 0o755);
    fs.writeFileSync(CLI_VERSION_FILE, `${version}\n`);
  }
  return CLI_PATH;
}

function run(command: string, args: string[], timeoutMs = 15000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** Absolute path to Node (agents launched from a GUI may not have the shell's PATH). */
async function resolveNode(): Promise<string | undefined> {
  const lookup = await run(process.platform === "win32" ? "where" : "which", ["node"]);
  const found = lookup.ok ? lookup.stdout.split(/\r?\n/)[0]?.trim() : undefined;
  if (found) {
    const version = await run(found, ["--version"]);
    const major = parseInt(version.stdout.replace(/^v/, ""), 10);
    if (version.ok && major >= 18) {
      return found;
    }
  }
  return undefined;
}

function readJsonFile(file: string): Json {
  if (!fs.existsSync(file)) {
    return {};
  }
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) {
    return {};
  }
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${file} does not contain a JSON object`);
  }
  return parsed as Json;
}

/** Writes JSON, keeping a one-time backup of the user's original file. */
function writeJsonFile(file: string, value: Json): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const backup = `${file}.before-npm-import-validator`;
  if (fs.existsSync(file) && !fs.existsSync(backup)) {
    fs.copyFileSync(file, backup);
  }
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function updateJsonFile(file: string, update: (value: Json) => Json): void {
  writeJsonFile(file, update(readJsonFile(file)));
}

function updateTextFile(file: string, update: (text: string) => string): void {
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const next = update(text);
  if (next !== text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, next);
  }
}

function safely<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

interface Integration {
  id: string;
  label: string;
  description: string;
  detail: string;
  detected: () => boolean;
  installed: () => boolean;
  install: (ctx: { node: string; cli: string; log: (line: string) => void }) => Promise<void>;
  remove: (log: (line: string) => void) => Promise<void>;
  /** Not pre-selected even when detected. */
  optIn?: boolean;
}

function workspaceAgentsFile(): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder ? path.join(folder.uri.fsPath, "AGENTS.md") : undefined;
}

function integrations(): Integration[] {
  const mcpServer = (node: string, cli: string) => ({ command: node, args: [cli, "mcp"] });
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      description: "install hook (blocks) + MCP tools",
      detail: `PreToolUse hook in ${PATHS.claudeSettings}; MCP server via \`claude mcp add --scope user\`.`,
      detected: () => fs.existsSync(PATHS.claudeDir),
      installed: () => safely(() => hasClaudeCodeHook(readJsonFile(PATHS.claudeSettings)), false),
      install: async ({ node, cli, log }) => {
        updateJsonFile(PATHS.claudeSettings, (s) => addClaudeCodeHook(s, hookCommand(node, cli, "claude-code")));
        log(`Claude Code: added PreToolUse hook to ${PATHS.claudeSettings}`);
        await run("claude", ["mcp", "remove", "--scope", "user", ENTRY_NAME]);
        const added = await run("claude", ["mcp", "add", "--scope", "user", ENTRY_NAME, "--", node, cli, "mcp"]);
        log(
          added.ok
            ? "Claude Code: registered MCP server (user scope)"
            : `Claude Code: could not run \`claude mcp add\` (${added.stderr.trim() || "claude CLI not found"}). Add it manually: claude mcp add --scope user ${ENTRY_NAME} -- "${node}" "${cli}" mcp`
        );
      },
      remove: async (log) => {
        if (fs.existsSync(PATHS.claudeSettings)) {
          updateJsonFile(PATHS.claudeSettings, removeClaudeCodeHook);
          log(`Claude Code: removed hook from ${PATHS.claudeSettings}`);
        }
        const removed = await run("claude", ["mcp", "remove", "--scope", "user", ENTRY_NAME]);
        if (removed.ok) {
          log("Claude Code: removed MCP server");
        }
      },
    },
    {
      id: "cursor",
      label: "Cursor",
      description: "install hook (blocks) + MCP tools",
      detail: `beforeShellExecution hook in ${PATHS.cursorHooks}; MCP server in ${PATHS.cursorMcp}.`,
      detected: () => fs.existsSync(PATHS.cursorDir),
      installed: () => safely(() => hasCursorHook(readJsonFile(PATHS.cursorHooks)), false),
      install: async ({ node, cli, log }) => {
        updateJsonFile(PATHS.cursorHooks, (c) => addCursorHook(c, hookCommand(node, cli, "cursor")));
        updateJsonFile(PATHS.cursorMcp, (c) => addMcpServer(c, mcpServer(node, cli)));
        log(`Cursor: added hook to ${PATHS.cursorHooks} and MCP server to ${PATHS.cursorMcp}`);
      },
      remove: async (log) => {
        if (fs.existsSync(PATHS.cursorHooks)) {
          updateJsonFile(PATHS.cursorHooks, removeCursorHook);
        }
        if (fs.existsSync(PATHS.cursorMcp)) {
          updateJsonFile(PATHS.cursorMcp, (c) => removeMcpServer(c));
        }
        log("Cursor: removed hook and MCP server");
      },
    },
    {
      id: "antigravity",
      label: "Antigravity",
      description: "MCP tools + agent rules",
      detail: `MCP server in ${PATHS.antigravityMcp}; rules in ${PATHS.antigravityRules}.`,
      detected: () => fs.existsSync(PATHS.geminiDir),
      installed: () => safely(() => hasMcpServer(readJsonFile(PATHS.antigravityMcp)), false),
      install: async ({ node, cli, log }) => {
        updateJsonFile(PATHS.antigravityMcp, (c) => addMcpServer(c, mcpServer(node, cli)));
        updateTextFile(PATHS.antigravityRules, upsertRules);
        log(`Antigravity: added MCP server to ${PATHS.antigravityMcp} and rules to ${PATHS.antigravityRules}`);
      },
      remove: async (log) => {
        if (fs.existsSync(PATHS.antigravityMcp)) {
          updateJsonFile(PATHS.antigravityMcp, (c) => removeMcpServer(c));
        }
        if (fs.existsSync(PATHS.antigravityRules)) {
          updateTextFile(PATHS.antigravityRules, removeRules);
        }
        log("Antigravity: removed MCP server and rules");
      },
    },
    {
      id: "antigravity-hook",
      label: "Antigravity install hook (experimental)",
      description: "blocks risky installs",
      detail:
        `PreToolUse hook in ${PATHS.antigravityHooks}. Experimental: it runs for every command and answers {} when there ` +
        "is nothing to say, which Antigravity does not document.",
      detected: () => fs.existsSync(PATHS.geminiDir),
      installed: () => safely(() => ENTRY_NAME in readJsonFile(PATHS.antigravityHooks), false),
      optIn: true,
      install: async ({ node, cli, log }) => {
        updateJsonFile(PATHS.antigravityHooks, (c) => addAntigravityHook(c, hookCommand(node, cli, "antigravity")));
        log(`Antigravity: added experimental install hook to ${PATHS.antigravityHooks}`);
      },
      remove: async (log) => {
        if (fs.existsSync(PATHS.antigravityHooks)) {
          updateJsonFile(PATHS.antigravityHooks, removeNamedEntry);
          log("Antigravity: removed install hook");
        }
      },
    },
    {
      id: "agents-md",
      label: "Project rules (AGENTS.md)",
      description: "instructions any agent reads",
      detail: "Adds a short 'Dependency safety' section to AGENTS.md in this workspace (no machine paths; safe to commit).",
      detected: () => workspaceAgentsFile() !== undefined,
      installed: () => safely(() => hasRules(fs.readFileSync(workspaceAgentsFile() ?? "", "utf8")), false),
      install: async ({ log }) => {
        const file = workspaceAgentsFile();
        if (file) {
          updateTextFile(file, upsertRules);
          log(`Project: added dependency-safety rules to ${file}`);
        }
      },
      remove: async (log) => {
        const file = workspaceAgentsFile();
        if (file && fs.existsSync(file)) {
          updateTextFile(file, removeRules);
          log(`Project: removed rules from ${file}`);
        }
      },
    },
  ];
}

let output: vscode.OutputChannel | undefined;
function log(line: string): void {
  output ??= vscode.window.createOutputChannel("NPM Import Validator: AI Agents");
  output.appendLine(line);
}

/**
 * Interactive by default. Pass integration ids (e.g. ["claude-code", "cursor"]) to
 * skip the picker (scripting / tests). Returns the problems encountered.
 */
export async function setupAgentProtection(context: vscode.ExtensionContext, ids?: unknown): Promise<string[]> {
  const all = integrations();
  const preselected = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : undefined;
  const picks = preselected
    ? all.filter((i) => preselected.includes(i.id)).map((i) => ({ label: i.label, integration: i }))
    : await vscode.window.showQuickPick(
    all.map((i) => ({
      label: i.label,
      description: `${i.description}${i.installed() ? " · installed" : i.detected() ? " · detected" : ""}`,
      detail: i.detail,
      picked: (i.installed() || i.detected()) && !i.optIn,
      integration: i,
    })),
    {
      canPickMany: true,
      title: "Protect AI coding agents from malicious npm packages",
      placeHolder: "Choose the agents to protect (user-level settings; existing config is kept)",
    }
  );
  if (!picks || picks.length === 0) {
    return [];
  }

  const node = await resolveNode();
  if (!node) {
    const message = "Node.js 18+ was not found on PATH. Install Node.js, then run this command again.";
    void vscode.window.showErrorMessage(`NPM Import Validator: ${message}`);
    return [message];
  }
  const cli = ensureAgentCli(context, true);
  if (!cli) {
    const message = "The bundled CLI (dist/cli.js) is missing.";
    void vscode.window.showErrorMessage(`NPM Import Validator: ${message}`);
    return [message];
  }
  log(`CLI installed at ${cli} (node: ${node})`);

  const failures: string[] = [];
  for (const pick of picks) {
    try {
      await pick.integration.install({ node, cli, log });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${pick.label}: ${message}`);
      log(`${pick.label}: FAILED - ${message}`);
    }
  }
  await context.globalState.update(PROMPT_STATE_KEY, true);

  const summary = failures.length
    ? `AI agent protection set up with ${failures.length} problem(s): ${failures.join("; ")}`
    : `AI agent protection set up for ${picks.map((p) => p.label).join(", ")}. Restart the agents to load it.`;
  // Not awaited: a notification only resolves when the user dismisses it.
  void (failures.length
    ? vscode.window.showWarningMessage(summary, "Show details")
    : vscode.window.showInformationMessage(summary, "Show details")
  ).then((choice) => choice === "Show details" && output?.show());
  return failures;
}

export async function removeAgentProtection(options?: unknown): Promise<void> {
  const skipConfirm = (options as { confirm?: boolean } | undefined)?.confirm === false;
  const confirm = skipConfirm
    ? "Remove"
    : await vscode.window.showWarningMessage(
        "Remove npm-import-validator hooks, MCP servers and rules from all AI agents?",
        { modal: true },
        "Remove"
      );
  if (confirm !== "Remove") {
    return;
  }
  for (const integration of integrations()) {
    try {
      await integration.remove(log);
    } catch (error) {
      log(`${integration.label}: could not remove - ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  void vscode.window.showInformationMessage("NPM Import Validator: AI agent protection removed.", "Show details").then(
    (choice) => choice && output?.show()
  );
}

/** One-time suggestion when an AI agent is detected and protection isn't set up yet. */
export async function maybeSuggestAgentProtection(context: vscode.ExtensionContext): Promise<void> {
  if (context.globalState.get<boolean>(PROMPT_STATE_KEY)) {
    return;
  }
  const all = integrations().filter((i) => !i.optIn && i.id !== "agents-md");
  const detected = all.filter((i) => i.detected());
  if (detected.length === 0 || detected.some((i) => i.installed())) {
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    `NPM Import Validator can stop ${detected.map((i) => i.label).join(", ")} from installing malicious npm packages. Set it up?`,
    "Set up",
    "Not now",
    "Don't ask again"
  );
  if (choice === "Set up") {
    await setupAgentProtection(context);
  } else if (choice === "Don't ask again") {
    await context.globalState.update(PROMPT_STATE_KEY, true);
  }
}

/**
 * Exposes the MCP server to VS Code's own agents (Copilot) via the MCP server
 * definition provider API (VS Code 1.101+). Uses VS Code's bundled Node runtime.
 */
export function registerMcpServerProvider(context: vscode.ExtensionContext): void {
  const api = vscode as unknown as {
    lm?: { registerMcpServerDefinitionProvider?: (id: string, provider: unknown) => vscode.Disposable };
    McpStdioServerDefinition?: new (
      label: string,
      command: string,
      args?: string[],
      env?: Record<string, string | number | null>,
      version?: string
    ) => unknown;
  };
  const register = api.lm?.registerMcpServerDefinitionProvider;
  const Definition = api.McpStdioServerDefinition;
  if (!register || !Definition) {
    return;
  }
  const enabled = () => vscode.workspace.getConfiguration("npmImportValidator").get<boolean>("registerMcpServer", true);
  const changed = new vscode.EventEmitter<void>();
  context.subscriptions.push(
    changed,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("npmImportValidator.registerMcpServer")) {
        changed.fire();
      }
    }),
    register.call(api.lm, "npm-import-validator.mcp", {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions: () =>
        enabled()
          ? [
              new Definition(
                "NPM Import Validator",
                process.execPath,
                [context.asAbsolutePath(path.join("dist", "cli.js")), "mcp"],
                { ELECTRON_RUN_AS_NODE: "1" },
                extensionVersion(context)
              ),
            ]
          : [],
    })
  );
}
