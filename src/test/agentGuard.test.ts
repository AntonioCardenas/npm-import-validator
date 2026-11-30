/* eslint-disable @typescript-eslint/naming-convention -- fixtures mirror external protocol field names */
import { describe, it, before, after } from "mocha";
import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PassThrough } from "stream";
import { assessInstallCommand, checkPackage, decideVerdict, type CheckOptions } from "../core/packageChecker";
import { RegistryClient } from "../core/registryClient";
import { OsvClient, type FetchLike } from "../osvClient";
import { loadProjectContext } from "../core/projectContext";
import { formatHookOutput, readHookCommand, neutralHookOutput, CURSOR_COMMAND_MATCHER } from "../agent/hookAdapters";
import {
  addClaudeCodeHook,
  addCursorHook,
  addMcpServer,
  addAntigravityHook,
  hasClaudeCodeHook,
  hookCommand,
  removeClaudeCodeHook,
  removeCursorHook,
  removeMcpServer,
  removeNamedEntry,
  removeRules,
  upsertRules,
  hasRules,
} from "../agent/agentConfig";
import { NpmImportValidatorMcpServer } from "../agent/mcpServer";

const DAY = 24 * 60 * 60 * 1000;

/** Fake registry: package -> metadata (missing = 404). */
const REGISTRY: Record<string, { version: string; downloads: number; createdDaysAgo: number; scripts?: Record<string, string>; deprecated?: string }> = {
  react: { version: "19.0.0", downloads: 100_000_000, createdDaysAgo: 4000 },
  lodash: { version: "4.17.21", downloads: 80_000_000, createdDaysAgo: 4000 },
  axios: { version: "1.7.0", downloads: 200_000_000, createdDaysAgo: 3000 },
  axois: { version: "1.0.0", downloads: 300, createdDaysAgo: 400, scripts: { postinstall: "node steal.js" } },
  "fresh-helper-lib": { version: "0.0.1", downloads: 5, createdDaysAgo: 2 },
  "old-lib": { version: "1.0.0", downloads: 9_000, createdDaysAgo: 2000, deprecated: "use new-lib" },
};
const OSV: Record<string, string[]> = { axois: ["MAL-2025-15245"] };

function fakeFetch(): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const respond = (status: number, body: unknown) =>
      ({ ok: status === 200, status, statusText: String(status), json: async () => body }) as Response;
    const downloads = /downloads\/point\/last-month\/(.+)$/.exec(url);
    if (downloads) {
      const pkg = REGISTRY[decodeURIComponent(downloads[1])];
      return pkg ? respond(200, { downloads: pkg.downloads }) : respond(404, {});
    }
    const latest = /registry\.npmjs\.org\/(.+)\/latest$/.exec(url);
    if (latest) {
      const name = decodeURIComponent(latest[1]);
      const pkg = REGISTRY[name];
      return pkg
        ? respond(200, { name, version: pkg.version, scripts: pkg.scripts, deprecated: pkg.deprecated, repository: "https://github.com/x/y" })
        : respond(404, {});
    }
    const packument = /registry\.npmjs\.org\/(.+)$/.exec(url);
    if (packument) {
      const pkg = REGISTRY[decodeURIComponent(packument[1])];
      return pkg ? respond(200, { time: { created: new Date(Date.now() - pkg.createdDaysAgo * DAY).toISOString() } }) : respond(404, {});
    }
    return respond(404, {});
  }) as typeof fetch;
}

const fakeOsvFetch: FetchLike = async (_url, init) => {
  const body = JSON.parse(init?.body ?? "{}");
  const ids = OSV[body.package?.name] ?? [];
  return { ok: true, status: 200, json: async () => ({ vulns: ids.map((id) => ({ id, summary: "malicious" })) }) };
};

function options(extra: Partial<CheckOptions> = {}): CheckOptions {
  return {
    registry: new RegistryClient({ fetchImpl: fakeFetch(), osvClient: new OsvClient({ fetchImpl: fakeOsvFetch }), retries: 1 }),
    project: { directories: [], dependencies: new Set(["react"]), trustedPackages: [] },
    ...extra,
  };
}

describe("agent guard", () => {
  describe("packageChecker", () => {
    it("applies the block / warn / allow policy", () => {
      assert.strictEqual(decideVerdict([], false, false), "block");
      assert.strictEqual(decideVerdict([], false, true), "allow");
      assert.strictEqual(decideVerdict([{ kind: "typosquat", severity: "high", message: "" }], true, false), "block");
      assert.strictEqual(decideVerdict([{ kind: "deprecated", severity: "medium", message: "" }], true, false), "warn");
      assert.strictEqual(decideVerdict([{ kind: "typosquat", severity: "low", message: "" }], true, false), "allow");
    });

    it("blocks typosquats with malware advisories and suggests the real package", async () => {
      const report = await checkPackage("axois", options());
      assert.strictEqual(report.verdict, "block");
      assert.strictEqual(report.suggestion, "axios");
      assert.ok(report.findings.some((f) => f.kind === "malware-advisory" && f.severity === "critical"));
    });

    it("blocks names that don't exist and homographs", async () => {
      assert.strictEqual((await checkPackage("react-auth-helpers-pro-xyz", options())).verdict, "block");
      const homograph = await checkPackage("rеact", options());
      assert.strictEqual(homograph.verdict, "block");
      assert.strictEqual(homograph.existsOnNpm, false);
      assert.strictEqual(homograph.suggestion, "react");
    });

    it("blocks brand-new barely downloaded packages and warns on deprecated ones", async () => {
      assert.strictEqual((await checkPackage("fresh-helper-lib", options())).verdict, "block");
      assert.strictEqual((await checkPackage("old-lib", options())).verdict, "warn");
      assert.strictEqual((await checkPackage("lodash", options())).verdict, "allow");
    });

    it("degrades to name checks when offline", async () => {
      const typo = await checkPackage("axois", options({ offline: true }));
      assert.strictEqual(typo.existsOnNpm, null);
      assert.strictEqual(typo.verdict, "block");
      const unknown = await checkPackage("some-unknown-lib", options({ offline: true }));
      assert.strictEqual(unknown.verdict, "allow");
      assert.match(unknown.reason, /registry unreachable/);
    });

    it("assesses commands and builds a safer command", async () => {
      const assessment = await assessInstallCommand("npm i -D axois@^1 lodash", options());
      assert.strictEqual(assessment.verdict, "block");
      assert.strictEqual(assessment.saferCommand, "npm i -D axios@^1 lodash");
      assert.match(assessment.agentMessage, /Do not retry/);

      const clean = await assessInstallCommand("pnpm add lodash", options());
      assert.strictEqual(clean.verdict, "allow");

      const git = await assessInstallCommand("npm i github:someone/thing", options());
      assert.strictEqual(git.verdict, "warn");

      const none = await assessInstallCommand("npm test", options());
      assert.strictEqual(none.isInstallCommand, false);
      assert.strictEqual(none.verdict, "allow");
    });
  });

  describe("projectContext", () => {
    let dir: string;
    before(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "niv-project-"));
      fs.mkdirSync(path.join(dir, ".git"));
      fs.mkdirSync(path.join(dir, ".vscode"));
      fs.mkdirSync(path.join(dir, "packages", "web"), { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "mono", devDependencies: { typescript: "5" } }));
      fs.writeFileSync(path.join(dir, "packages", "web", "package.json"), JSON.stringify({ name: "@mono/web", dependencies: { react: "19" } }));
      fs.writeFileSync(
        path.join(dir, ".vscode", "settings.json"),
        '{\n  // trusted by the team\n  "npmImportValidator.trustedPackages": ["internal-tool",],\n}'
      );
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    it("collects dependencies up to the repository root and reads JSONC trusted packages", () => {
      const context = loadProjectContext(path.join(dir, "packages", "web"), { NPM_IMPORT_VALIDATOR_TRUSTED: "a, b" });
      assert.strictEqual(context.root, path.join(dir, "packages", "web"));
      for (const name of ["react", "@mono/web", "typescript", "mono"]) {
        assert.ok(context.dependencies.has(name), name);
      }
      assert.deepStrictEqual(context.trustedPackages.sort(), ["a", "b", "internal-tool"]);
    });
  });

  describe("hook adapters", () => {
    const blocked = { isInstallCommand: true, verdict: "block", agentMessage: "AGENT", userMessage: "USER" } as const;
    const warned = { ...blocked, verdict: "warn" } as const;
    const clean = { ...blocked, verdict: "allow" } as const;
    const notInstall = { ...blocked, isInstallCommand: false, verdict: "allow" } as const;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fmt = (agent: "claude-code" | "cursor" | "antigravity", a: any) => formatHookOutput(agent, a);

    it("reads each agent's payload", () => {
      assert.deepStrictEqual(readHookCommand("claude-code", { tool_name: "Bash", tool_input: { command: "npm i x" }, cwd: "/p" }), {
        command: "npm i x",
        cwd: "/p",
      });
      assert.strictEqual(readHookCommand("claude-code", { tool_name: "Edit", tool_input: {} }), null);
      assert.deepStrictEqual(readHookCommand("cursor", { command: "npm i x", cwd: "/p" }), { command: "npm i x", cwd: "/p" });
      assert.deepStrictEqual(
        readHookCommand("antigravity", { toolCall: { name: "run_command", args: { CommandLine: "npm i x" } }, cwd: "/p" }),
        { command: "npm i x", cwd: "/p" }
      );
      assert.strictEqual(readHookCommand("antigravity", { toolCall: { name: "view_file", args: {} } }), null);
    });

    it("Claude Code: deny / ask / silent, never allow", () => {
      const deny = JSON.parse(fmt("claude-code", blocked).stdout).hookSpecificOutput;
      assert.deepStrictEqual([deny.permissionDecision, deny.permissionDecisionReason], ["deny", "AGENT"]);
      const ask = JSON.parse(fmt("claude-code", warned).stdout).hookSpecificOutput;
      assert.deepStrictEqual([ask.permissionDecision, ask.additionalContext], ["ask", "AGENT"]);
      assert.strictEqual(fmt("claude-code", clean).stdout, "");
      assert.strictEqual(fmt("claude-code", notInstall).stdout, "");
    });

    it("Cursor: deny or ask with snake_case fields, never allow", () => {
      assert.deepStrictEqual(JSON.parse(fmt("cursor", blocked).stdout), { permission: "deny", user_message: "USER", agent_message: "AGENT" });
      assert.strictEqual(JSON.parse(fmt("cursor", clean).stdout).permission, "ask");
      assert.strictEqual(JSON.parse(neutralHookOutput("cursor").stdout).permission, "ask");
    });

    it("Antigravity: deny / ask / neutral {}", () => {
      assert.deepStrictEqual(JSON.parse(fmt("antigravity", blocked).stdout), { decision: "deny", reason: "AGENT" });
      assert.deepStrictEqual(JSON.parse(fmt("antigravity", warned).stdout), { decision: "ask", reason: "USER" });
      assert.strictEqual(fmt("antigravity", clean).stdout, "{}");
      assert.strictEqual(fmt("antigravity", notInstall).stdout, "{}");
    });

    it("Cursor matcher only selects install / execute commands", () => {
      const matcher = new RegExp(CURSOR_COMMAND_MATCHER);
      for (const cmd of ["npm install x", "npm i -D x", "pnpm add x", "yarn add x", "bun add x", "npx x", "pnpm dlx x", "npm create vite"]) {
        assert.ok(matcher.test(cmd), cmd);
      }
      for (const cmd of ["npm test", "npm run build", "ls", "git status", "yarn build"]) {
        assert.ok(!matcher.test(cmd), cmd);
      }
    });
  });

  describe("agent config merging", () => {
    const cmd = hookCommand("/usr/local/bin/node", "/Users/me/.npm-import-validator/cli.js", "claude-code");

    it("quotes paths with spaces", () => {
      assert.strictEqual(
        hookCommand("/opt/node", "/Users/me/Application Support/npm-import-validator/cli.js", "cursor"),
        '/opt/node "/Users/me/Application Support/npm-import-validator/cli.js" hook cursor'
      );
    });

    it("adds and removes the Claude Code hook without touching other hooks or settings", () => {
      const existing = {
        model: "opus",
        hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-own-guard.sh" }] }], Stop: [] },
      };
      const added = addClaudeCodeHook(existing, cmd);
      const again = addClaudeCodeHook(added, cmd);
      assert.strictEqual((again.hooks as { PreToolUse: unknown[] }).PreToolUse.length, 2, "idempotent");
      assert.ok(hasClaudeCodeHook(again));
      const removed = removeClaudeCodeHook(again);
      assert.deepStrictEqual(removed, existing);
      assert.ok(!hasClaudeCodeHook(removed));
    });

    it("adds and removes Cursor hooks, MCP servers, Antigravity hooks and rules", () => {
      const cursor = addCursorHook({ version: 1, hooks: { afterFileEdit: [{ command: "fmt" }] } }, cmd);
      assert.strictEqual((cursor.hooks as { beforeShellExecution: unknown[] }).beforeShellExecution.length, 1);
      assert.deepStrictEqual(removeCursorHook(cursor), { version: 1, hooks: { afterFileEdit: [{ command: "fmt" }] } });

      const mcp = addMcpServer({ mcpServers: { other: { command: "x" } } }, { command: "node", args: ["cli.js", "mcp"] });
      assert.deepStrictEqual(Object.keys(mcp.mcpServers as object), ["other", "npm-import-validator"]);
      assert.deepStrictEqual(removeMcpServer(mcp), { mcpServers: { other: { command: "x" } } });

      const ag = addAntigravityHook({ "lint-checker": {} }, cmd);
      assert.deepStrictEqual(removeNamedEntry(ag), { "lint-checker": {} });

      const rules = upsertRules("# My rules\n");
      assert.ok(hasRules(rules));
      assert.strictEqual(upsertRules(rules), rules, "idempotent");
      assert.strictEqual(removeRules(rules), "# My rules\n");
    });
  });

  describe("MCP server", () => {
    const server = new NpmImportValidatorMcpServer({ ...options(), version: "9.9.9" });

    it("negotiates the protocol and lists read-only tools", async () => {
      const init = await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
      const result = init?.result as { protocolVersion: string; serverInfo: { version: string }; instructions: string };
      assert.strictEqual(result.protocolVersion, "2025-03-26");
      assert.strictEqual(result.serverInfo.version, "9.9.9");
      assert.match(result.instructions, /check_install_command/);
      assert.strictEqual(await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);

      const list = await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const tools = (list?.result as { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> }).tools;
      assert.deepStrictEqual(tools.map((t) => t.name), ["check_install_command", "check_packages", "scan_imports"]);
      assert.ok(tools.every((t) => t.annotations.readOnlyHint));
    });

    it("runs tools and reports errors", async () => {
      const call = async (name: string, args: unknown) =>
        (await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } }))?.result as {
          structuredContent: { verdict: string; saferCommand?: string };
          isError?: boolean;
        };
      const cmd = await call("check_install_command", { command: "npm install axois" });
      assert.strictEqual(cmd.structuredContent.verdict, "block");
      assert.strictEqual(cmd.structuredContent.saferCommand, "npm install axios");
      assert.strictEqual((await call("check_packages", { packages: ["lodash"] })).structuredContent.verdict, "allow");
      const scan = await call("scan_imports", { code: 'import x from "axois";\nimport fs from "node:fs";', fileName: "a.ts" });
      assert.strictEqual(scan.structuredContent.verdict, "block");
      assert.strictEqual((await call("check_packages", { packages: [] })).isError, true);

      const unknown = await server.handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope" } });
      assert.strictEqual(unknown?.error?.code, -32602);
      const missing = await server.handle({ jsonrpc: "2.0", id: 5, method: "does/not/exist" });
      assert.strictEqual(missing?.error?.code, -32601);
    });

    it("speaks newline-delimited JSON-RPC over streams", async () => {
      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: string[] = [];
      output.on("data", (c) => chunks.push(String(c)));
      const done = server.serve(input, output);
      input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n{not json}\n');
      input.end('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
      await done;
      const responses = chunks.join("").trim().split("\n").map((l) => JSON.parse(l));
      assert.deepStrictEqual(responses.map((r) => r.id), [1, null, 2]);
      assert.strictEqual(responses[1].error.code, -32700);
    });
  });
});
