/**
 * Minimal, dependency-free MCP server (JSON-RPC 2.0 over newline-delimited stdio)
 * exposing the package checker to AI coding agents. Kept dependency-free on purpose:
 * a supply-chain guard should not pull in a supply chain of its own.
 */
import * as path from "path";
import {
  assessInstallCommand,
  checkPackages,
  type CheckOptions,
  type PackageReport,
  type Verdict,
} from "../core/packageChecker";
import { scanCode, scanPaths, type ImportOccurrence } from "../core/importScanner";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export const SERVER_INSTRUCTIONS =
  "Use these tools to avoid installing malicious npm packages (homographs, typosquats, AI-hallucinated names, known malware). " +
  "Call check_install_command BEFORE running any npm/pnpm/yarn/bun install or npx/dlx/create command. " +
  "Call check_packages before adding a dependency you have not verified, and scan_imports after writing code that imports new packages. " +
  "If a verdict is 'block', do not install the package: use the suggested package or find the official name. " +
  "If the verdict is 'warn', explain the risk to the user and get confirmation first.";

const TOOLS = [
  {
    name: "check_install_command",
    title: "Check an install command",
    description:
      "Vet a shell command BEFORE running it (npm/pnpm/yarn/bun install or add, npx, dlx, create). Returns a verdict " +
      "(block / warn / allow) for every package it would download, the reasons, and a safer command when a " +
      "suspicious name has a legitimate counterpart.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The exact shell command you intend to run." },
        cwd: { type: "string", description: "Project directory (to read package.json and trusted packages)." },
      },
      required: ["command"],
    },
  },
  {
    name: "check_packages",
    title: "Check npm packages",
    description:
      "Check npm package names before adding them as dependencies or importing them: does the package exist, is it a " +
      "homograph (look-alike letters from other alphabets), a typosquat of a popular package, brand new with almost no " +
      "downloads (likely AI-hallucination squatting), deprecated, or flagged as malware by OSV.dev?",
    inputSchema: {
      type: "object",
      properties: {
        packages: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 50,
          description: "Package names, e.g. [\"axios\", \"@supabase/supabase-js\"].",
        },
        cwd: { type: "string", description: "Project directory (to read package.json and trusted packages)." },
      },
      required: ["packages"],
    },
  },
  {
    name: "scan_imports",
    title: "Scan imports in code",
    description:
      "Find and check every external npm package imported by a file, directory or code snippet (import, require, " +
      "dynamic import, re-exports, package.json dependencies). Use after writing or reviewing code.",
    inputSchema: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" }, description: "Files or directories to scan." },
        code: { type: "string", description: "Source code to scan instead of files." },
        fileName: { type: "string", description: "Name for the snippet (e.g. package.json or app.tsx)." },
        cwd: { type: "string", description: "Project directory (default: server working directory)." },
      },
    },
  },
].map((tool) => ({ ...tool, annotations: { readOnlyHint: true, openWorldHint: true } }));

const VERDICT_LABEL: Record<Verdict, string> = { block: "BLOCK", warn: "WARN", allow: "OK" };

function overall(reports: PackageReport[]): Verdict {
  if (reports.some((r) => r.verdict === "block")) {
    return "block";
  }
  return reports.some((r) => r.verdict === "warn") ? "warn" : "allow";
}

function reportLines(reports: PackageReport[]): string[] {
  return reports.map((r) => `${VERDICT_LABEL[r.verdict]} ${r.reason}${r.suggestion && r.verdict !== "allow" ? ` Suggested: '${r.suggestion}'.` : ""}`);
}

function compactReport(r: PackageReport): Record<string, unknown> {
  return {
    package: r.packageName,
    verdict: r.verdict,
    existsOnNpm: r.existsOnNpm,
    inProject: r.inProject,
    suggestion: r.suggestion,
    reason: r.reason,
    findings: r.findings.map((f) => ({ kind: f.kind, severity: f.severity, message: f.message, suggestedPackage: f.suggestedPackage })),
    latestVersion: r.metadata?.latestVersion,
    monthlyDownloads: r.metadata?.monthlyDownloads,
    createdAt: r.metadata?.createdAt,
    hasInstallScripts: r.metadata?.hasInstallScripts,
    deprecated: r.metadata?.deprecated,
  };
}

export interface McpServerOptions extends CheckOptions {
  version?: string;
}

export class NpmImportValidatorMcpServer {
  private protocolVersion = SUPPORTED_PROTOCOL_VERSIONS[0];

  constructor(private readonly options: McpServerOptions = {}) {}

  /** Handles one JSON-RPC message; returns the response, or undefined for notifications. */
  async handle(message: JsonRpcRequest): Promise<JsonRpcResponse | undefined> {
    const isNotification = message.id === undefined || message.id === null;
    const reply = (result: unknown): JsonRpcResponse | undefined =>
      isNotification ? undefined : { jsonrpc: "2.0", id: message.id as string | number, result };
    const fail = (code: number, text: string): JsonRpcResponse | undefined =>
      isNotification ? undefined : { jsonrpc: "2.0", id: message.id as string | number, error: { code, message: text } };

    switch (message.method) {
      case "initialize": {
        const requested = message.params?.protocolVersion;
        this.protocolVersion =
          typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0];
        return reply({
          protocolVersion: this.protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "npm-import-validator", title: "NPM Import Validator", version: this.options.version ?? "dev" },
          instructions: SERVER_INSTRUCTIONS,
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: TOOLS });
      case "resources/list":
        return reply({ resources: [] });
      case "prompts/list":
        return reply({ prompts: [] });
      case "tools/call": {
        const name = message.params?.name;
        const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
        if (typeof name !== "string" || !TOOLS.some((t) => t.name === name)) {
          return fail(-32602, `Unknown tool: ${String(name)}`);
        }
        try {
          return reply(await this.callTool(name, args));
        } catch (error) {
          return reply({
            content: [{ type: "text", text: `npm-import-validator error: ${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          } satisfies ToolResult);
        }
      }
      default:
        if (message.method?.startsWith("notifications/")) {
          return undefined;
        }
        return fail(-32601, `Method not found: ${message.method}`);
    }
  }

  private checkOptions(cwd: unknown): CheckOptions {
    return { ...this.options, cwd: typeof cwd === "string" && cwd ? cwd : this.options.cwd };
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const invalid = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

    if (name === "check_install_command") {
      if (typeof args.command !== "string" || !args.command.trim()) {
        return invalid("'command' must be a non-empty string.");
      }
      const assessment = await assessInstallCommand(args.command, this.checkOptions(args.cwd));
      const text = !assessment.isInstallCommand
        ? "This command does not install or execute npm packages; nothing to check."
        : [`Verdict: ${VERDICT_LABEL[assessment.verdict]}`, assessment.agentMessage, ...reportLines(assessment.reports.filter((r) => r.verdict === "allow"))]
            .filter(Boolean)
            .join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          verdict: assessment.verdict,
          isInstallCommand: assessment.isInstallCommand,
          saferCommand: assessment.saferCommand,
          packages: assessment.reports.map(compactReport),
          unverifiable: assessment.parsed.unverifiable,
          customRegistry: assessment.parsed.customRegistry,
        },
      };
    }

    if (name === "check_packages") {
      const packages = Array.isArray(args.packages) ? args.packages.filter((p): p is string => typeof p === "string" && p.trim() !== "") : [];
      if (packages.length === 0 || packages.length > 50) {
        return invalid("'packages' must be an array of 1-50 package names.");
      }
      const reports = await checkPackages(packages.map((p) => p.trim()), this.checkOptions(args.cwd));
      const verdict = overall(reports);
      return {
        content: [{ type: "text", text: [`Verdict: ${VERDICT_LABEL[verdict]}`, ...reportLines(reports)].join("\n") }],
        structuredContent: { verdict, packages: reports.map(compactReport) },
      };
    }

    // scan_imports
    const cwd = typeof args.cwd === "string" && args.cwd ? args.cwd : this.options.cwd ?? process.cwd();
    let occurrences: ImportOccurrence[];
    let filesScanned = 0;
    if (typeof args.code === "string") {
      occurrences = scanCode(args.code, typeof args.fileName === "string" ? args.fileName : "snippet.ts");
    } else if (Array.isArray(args.paths) && args.paths.length > 0) {
      const result = scanPaths(args.paths.filter((p): p is string => typeof p === "string"), cwd);
      occurrences = result.occurrences;
      filesScanned = result.filesScanned;
    } else {
      return invalid("Provide 'code' or a non-empty 'paths' array.");
    }

    const names = Array.from(new Set(occurrences.map((o) => o.packageName)));
    if (names.length === 0) {
      return {
        content: [{ type: "text", text: `No external npm imports found${filesScanned ? ` in ${filesScanned} file(s)` : ""}.` }],
        structuredContent: { verdict: "allow", packages: [], filesScanned },
      };
    }
    const reports = await checkPackages(names, this.checkOptions(cwd));
    const verdict = overall(reports);
    const where = (pkg: string) =>
      occurrences
        .filter((o) => o.packageName === pkg)
        .slice(0, 3)
        .map((o) => `${o.file ? path.normalize(o.file) : "snippet"}:${o.line}`)
        .join(", ");
    const lines = reports.map((r) => `${reportLines([r])[0]} (${where(r.packageName)})`);
    return {
      content: [{ type: "text", text: [`Verdict: ${VERDICT_LABEL[verdict]} (${names.length} package(s)${filesScanned ? `, ${filesScanned} file(s)` : ""})`, ...lines].join("\n") }],
      structuredContent: {
        verdict,
        filesScanned,
        packages: reports.map((r) => ({ ...compactReport(r), locations: occurrences.filter((o) => o.packageName === r.packageName).slice(0, 20) })),
      },
    };
  }

  /** Serves newline-delimited JSON-RPC on the given streams (stdio by default). */
  serve(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
    let buffer = "";
    let queue = Promise.resolve();
    const send = (response: JsonRpcResponse | undefined) => {
      if (response) {
        output.write(`${JSON.stringify(response)}\n`);
      }
    };
    const processLine = async (line: string) => {
      let message: JsonRpcRequest;
      try {
        message = JSON.parse(line) as JsonRpcRequest;
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      if (Array.isArray(message)) {
        for (const item of message as JsonRpcRequest[]) {
          send(await this.handle(item));
        }
        return;
      }
      send(await this.handle(message));
    };

    return new Promise((resolve) => {
      input.setEncoding?.("utf8");
      input.on("data", (chunk: string | Buffer) => {
        buffer += chunk.toString();
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) {
            // Process sequentially but don't block reading.
            queue = queue.then(() => processLine(line)).catch(() => undefined);
          }
        }
      });
      input.on("end", () => {
        void queue.then(() => resolve());
      });
    });
  }
}
