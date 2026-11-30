/**
 * npm-import-validator CLI: vets npm packages for humans, CI and AI coding agents.
 *
 *   npm-import-validator check <package...>        check package names
 *   npm-import-validator check-command "<cmd>"     check an install / npx command
 *   npm-import-validator scan [path...]            check every package your code imports
 *   npm-import-validator hook <agent>              agent pre-command hook (stdin/stdout)
 *   npm-import-validator mcp                       MCP server over stdio
 *
 * Exit codes (check / check-command / scan): 0 = no blocking issues, 1 = blocked
 * (or warnings with --strict), 2 = usage error.
 */
import * as path from "path";
import { assessInstallCommand, checkPackages, type CheckOptions, type PackageReport, type Verdict } from "./core/packageChecker";
import { scanPaths } from "./core/importScanner";
import { formatHookOutput, HOOK_AGENTS, neutralHookOutput, readHookCommand, type HookAgent } from "./agent/hookAdapters";
import { NpmImportValidatorMcpServer } from "./agent/mcpServer";

// eslint-disable-next-line @typescript-eslint/naming-convention -- injected by webpack DefinePlugin
declare const __NIV_VERSION__: string | undefined;
export const VERSION = typeof __NIV_VERSION__ === "string" ? __NIV_VERSION__ : "dev";

const HELP = `npm-import-validator ${VERSION}
Catch malicious npm packages (homographs, typosquats, hallucinated names, malware) before they are installed.

Usage:
  npm-import-validator check <package...>        Check package names
  npm-import-validator check-command "<cmd>"     Check an install/npx command before running it
  npm-import-validator scan [path...]            Check every package imported by files/directories (default: .)
  npm-import-validator hook <agent>              Pre-command hook for ${HOOK_AGENTS.join(", ")} (reads stdin)
  npm-import-validator mcp                       Run the MCP server over stdio

Options:
  --json        Machine-readable output
  --strict      Exit 1 on warnings too
  --offline     Skip network lookups (name checks only)
  --cwd <dir>   Project directory (package.json, trusted packages)
  -h, --help    Show help
  -v, --version Show version

Exit codes: 0 ok, 1 blocked (or warnings with --strict), 2 usage error.`;

interface Flags {
  json: boolean;
  strict: boolean;
  offline: boolean;
  cwd?: string;
  positionals: string[];
}

function parseFlags(args: string[]): Flags {
  const flags: Flags = { json: false, strict: false, offline: false, positionals: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") {
      flags.json = true;
    } else if (arg === "--strict") {
      flags.strict = true;
    } else if (arg === "--offline") {
      flags.offline = true;
    } else if (arg === "--cwd") {
      flags.cwd = args[++i];
    } else if (arg.startsWith("--cwd=")) {
      flags.cwd = arg.slice("--cwd=".length);
    } else {
      flags.positionals.push(arg);
    }
  }
  return flags;
}

const ICON: Record<Verdict, string> = { block: "✖ BLOCK", warn: "▲ WARN ", allow: "✔ OK   " };

function printReports(reports: PackageReport[]): void {
  for (const report of reports) {
    const suggestion = report.suggestion && report.verdict !== "allow" ? `\n         → use '${report.suggestion}' instead` : "";
    console.log(`${ICON[report.verdict]}  ${report.reason}${suggestion}`);
  }
}

function exitCodeFor(verdict: Verdict, strict: boolean): number {
  return verdict === "block" || (strict && verdict === "warn") ? 1 : 0;
}

function overall(reports: PackageReport[]): Verdict {
  return reports.some((r) => r.verdict === "block") ? "block" : reports.some((r) => r.verdict === "warn") ? "warn" : "allow";
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function runHook(agent: string | undefined): Promise<number> {
  if (!agent || !(HOOK_AGENTS as readonly string[]).includes(agent)) {
    console.error(`Usage: npm-import-validator hook <${HOOK_AGENTS.join("|")}>`);
    return 2;
  }
  const hookAgent = agent as HookAgent;
  let output = neutralHookOutput(hookAgent);
  try {
    const raw = await readStdin();
    const hookCommand = readHookCommand(hookAgent, raw.trim() ? JSON.parse(raw) : {});
    if (hookCommand) {
      const assessment = await assessInstallCommand(hookCommand.command, { cwd: hookCommand.cwd });
      output = formatHookOutput(hookAgent, assessment);
    }
  } catch (error) {
    // Never break the agent because the guard failed: log and stay neutral.
    console.error(`npm-import-validator hook error: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (output.stdout) {
    process.stdout.write(output.stdout);
  }
  return output.exitCode;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help" || command === "help") {
    console.log(HELP);
    return command ? 0 : 2;
  }
  if (command === "-v" || command === "--version") {
    console.log(VERSION);
    return 0;
  }
  if (command === "hook") {
    return runHook(rest[0]);
  }
  if (command === "mcp") {
    const flags = parseFlags(rest);
    await new NpmImportValidatorMcpServer({ version: VERSION, offline: flags.offline, cwd: flags.cwd }).serve();
    return 0;
  }

  const flags = parseFlags(rest);
  const options: CheckOptions = { offline: flags.offline, cwd: flags.cwd };

  if (command === "check") {
    if (flags.positionals.length === 0) {
      console.error("Usage: npm-import-validator check <package...>");
      return 2;
    }
    const reports = await checkPackages(flags.positionals, options);
    const verdict = overall(reports);
    if (flags.json) {
      console.log(JSON.stringify({ verdict, packages: reports }, null, 2));
    } else {
      printReports(reports);
    }
    return exitCodeFor(verdict, flags.strict);
  }

  if (command === "check-command") {
    const cmd = flags.positionals.join(" ");
    if (!cmd) {
      console.error('Usage: npm-import-validator check-command "<command>"');
      return 2;
    }
    const assessment = await assessInstallCommand(cmd, options);
    if (flags.json) {
      const { parsed, ...rest } = assessment;
      console.log(JSON.stringify({ ...rest, unverifiable: parsed.unverifiable, customRegistry: parsed.customRegistry }, null, 2));
    } else if (!assessment.isInstallCommand) {
      console.log("This command does not install or execute npm packages.");
    } else {
      printReports(assessment.reports);
      if (assessment.verdict !== "allow") {
        console.log(`\n${assessment.agentMessage}`);
      }
    }
    return exitCodeFor(assessment.verdict, flags.strict);
  }

  if (command === "scan") {
    const root = path.resolve(flags.cwd ?? process.cwd());
    const { occurrences, filesScanned } = scanPaths(flags.positionals.length > 0 ? flags.positionals : ["."], root);
    const names = Array.from(new Set(occurrences.map((o) => o.packageName)));
    const reports = names.length > 0 ? await checkPackages(names, { ...options, cwd: root }) : [];
    const verdict = overall(reports);
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            verdict,
            filesScanned,
            packages: reports.map((r) => ({ ...r, locations: occurrences.filter((o) => o.packageName === r.packageName) })),
          },
          null,
          2
        )
      );
    } else {
      console.log(`Scanned ${filesScanned} file(s), ${names.length} external package(s).`);
      for (const report of reports) {
        printReports([report]);
        if (report.verdict !== "allow") {
          for (const o of occurrences.filter((x) => x.packageName === report.packageName).slice(0, 5)) {
            console.log(`         at ${o.file}:${o.line}`);
          }
        }
      }
    }
    return exitCodeFor(verdict, flags.strict);
  }

  console.error(`Unknown command: ${command}\n\n${HELP}`);
  return 2;
}

