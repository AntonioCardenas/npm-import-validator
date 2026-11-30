/* eslint-disable @typescript-eslint/naming-convention -- fixtures use agent protocol field names and env vars */
import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import * as vscode from "vscode";
import { before, describe, it } from "mocha";

/**
 * runTest.ts points HOME at a temporary directory for the extension host, so these
 * tests write agent configs there and never touch the developer's real ones.
 */
const HOME = os.homedir();
const FIXTURE = path.resolve(__dirname, "../../../test-fixtures/vibe-app");
const read = (file: string) => JSON.parse(fs.readFileSync(path.join(HOME, file), "utf8"));

function runShell(command: string, stdin: string): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, cwd: FIXTURE });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout }));
    child.stdin.end(stdin);
  });
}

function firstMcpResponse(command: string, args: string[]): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: FIXTURE });
    let buffer = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("MCP server did not answer"));
    }, 20000);
    child.stdout.on("data", (d) => {
      buffer += String(d);
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        clearTimeout(timer);
        child.kill();
        resolve(JSON.parse(buffer.slice(0, newline)));
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
  });
}

describe("AI agent protection setup (isolated HOME)", () => {
  before(function () {
    if (!HOME.includes("niv-home-")) {
      this.skip(); // safety: never run against a real home directory
    }
    fs.mkdirSync(path.join(HOME, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(HOME, ".cursor"), { recursive: true });
    fs.mkdirSync(path.join(HOME, ".gemini", "config"), { recursive: true });
    // Pre-existing user configuration that must survive setup and removal. (Avoid keys
    // such as "model" that Claude Code itself migrates when `claude mcp add` runs.)
    fs.writeFileSync(path.join(HOME, ".claude", "settings.json"), JSON.stringify({ env: { EXAMPLE: "1" }, permissions: { allow: ["Bash(ls)"] } }));
    fs.writeFileSync(path.join(HOME, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { other: { command: "other-server" } } }));
    fs.writeFileSync(path.join(HOME, ".gemini", "config", "mcp_config.json"), "");
  });

  it("installs the CLI and writes hook, MCP and rules entries for every agent", async () => {
    const problems = await vscode.commands.executeCommand<string[]>("npm-import-validator.setupAgentProtection", [
      "claude-code",
      "cursor",
      "antigravity",
      "antigravity-hook",
    ]);
    assert.deepStrictEqual(problems, []);
    assert.ok(fs.existsSync(path.join(HOME, ".npm-import-validator", "cli.js")));

    const claude = read(".claude/settings.json");
    assert.deepStrictEqual(claude.env, { EXAMPLE: "1" }, "existing settings kept");
    assert.deepStrictEqual(claude.permissions, { allow: ["Bash(ls)"] });
    assert.strictEqual(claude.hooks.PreToolUse[0].matcher, "Bash");

    const cursorMcp = read(".cursor/mcp.json");
    assert.deepStrictEqual(Object.keys(cursorMcp.mcpServers), ["other", "npm-import-validator"]);
    assert.ok(read(".cursor/hooks.json").hooks.beforeShellExecution[0].matcher);
    assert.ok(read(".gemini/config/mcp_config.json").mcpServers["npm-import-validator"]);
    assert.ok(read(".gemini/config/hooks.json")["npm-import-validator"].PreToolUse);
    assert.match(fs.readFileSync(path.join(HOME, ".gemini", "GEMINI.md"), "utf8"), /check_install_command/);
  });

  it("the installed Claude Code hook blocks a malicious install", async () => {
    const command: string = read(".claude/settings.json").hooks.PreToolUse[0].hooks[0].command;
    const result = await runShell(
      command,
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd: FIXTURE, tool_input: { command: "npm install axois" } })
    );
    assert.strictEqual(result.code, 0);
    const out = JSON.parse(result.stdout).hookSpecificOutput;
    assert.strictEqual(out.permissionDecision, "deny");
    assert.match(out.permissionDecisionReason, /axios/);
  });

  it("the installed Cursor and Antigravity hooks block too", async () => {
    const cursor = await runShell(
      read(".cursor/hooks.json").hooks.beforeShellExecution[0].command,
      JSON.stringify({ command: "pnpm add rеact", cwd: FIXTURE })
    );
    assert.strictEqual(JSON.parse(cursor.stdout).permission, "deny");

    const antigravity = await runShell(
      read(".gemini/config/hooks.json")["npm-import-validator"].PreToolUse[0].hooks[0].command,
      JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "npm i supabase-js" } }, cwd: FIXTURE })
    );
    assert.strictEqual(JSON.parse(antigravity.stdout).decision, "deny");
  });

  it("the installed MCP server answers the MCP handshake", async () => {
    const server = read(".cursor/mcp.json").mcpServers["npm-import-validator"];
    const response = await firstMcpResponse(server.command, server.args);
    const result = response.result as { serverInfo: { name: string } };
    assert.strictEqual(result.serverInfo.name, "npm-import-validator");
  });

  it("removal deletes only its own entries", async () => {
    await vscode.commands.executeCommand("npm-import-validator.removeAgentProtection", { confirm: false });
    const claude = read(".claude/settings.json");
    assert.deepStrictEqual(claude, { env: { EXAMPLE: "1" }, permissions: { allow: ["Bash(ls)"] } });
    assert.deepStrictEqual(read(".cursor/mcp.json"), { mcpServers: { other: { command: "other-server" } } });
    assert.ok(!("npm-import-validator" in read(".gemini/config/hooks.json")));
    assert.doesNotMatch(fs.readFileSync(path.join(HOME, ".gemini", "GEMINI.md"), "utf8"), /check_install_command/);
  });
});
