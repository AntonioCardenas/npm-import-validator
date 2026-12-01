/**
 * Vets npm packages (and install commands) for AI coding agents: registry existence,
 * homographs, typosquats, slopsquat trust signals and OSV malware advisories, reduced
 * to a block / warn / allow verdict with messages an agent can act on.
 * Pure TypeScript, no `vscode`.
 */
import { analyzeImportSecurityDetailed, isValidNpmPackageName, type SecurityFinding } from "../security";
import { parseInstallCommand, type InstallTarget, type ParsedInstallCommand } from "./installCommand";
import { loadProjectContext, resolveInstalledVersion, type ProjectContext } from "./projectContext";
import { RegistryClient, type PackageMetadata } from "./registryClient";

export type Verdict = "block" | "warn" | "allow";

export interface PackageReport {
  packageName: string;
  /** Spec as written in the command, when checked from a command. */
  spec?: string;
  verdict: Verdict;
  /** `null` when the registry could not be reached (only offline name checks ran). */
  existsOnNpm: boolean | null;
  inProject: boolean;
  trusted: boolean;
  findings: SecurityFinding[];
  /** The package the agent most likely meant. */
  suggestion?: string;
  /** One-line reason, suitable for an agent. */
  reason: string;
  metadata?: {
    latestVersion: string;
    monthlyDownloads: number;
    createdAt?: string;
    deprecated?: string;
    hasInstallScripts?: boolean;
    license: string;
    repository: string;
  };
  registryError?: string;
}

export interface CheckOptions {
  /** Directory used to discover package.json and trusted packages (default: cwd). */
  cwd?: string;
  project?: ProjectContext;
  registry?: RegistryClient;
  /** Skip all network calls; only name-based checks run. */
  offline?: boolean;
  checkOsv?: boolean;
  newPackageAgeThresholdDays?: number;
  minDownloadsThreshold?: number;
}

export interface CommandAssessment {
  command: string;
  verdict: Verdict;
  /** True when the command installs or executes registry packages. */
  isInstallCommand: boolean;
  installOnly: boolean;
  reports: PackageReport[];
  parsed: ParsedInstallCommand;
  /** Message for the agent: what was found and what to do instead. */
  agentMessage: string;
  /** Short message for the human. */
  userMessage: string;
  /** Command with suspicious names replaced by their legitimate counterparts. */
  saferCommand?: string;
}

const SEVERITY_ORDER: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };

function worstSeverity(findings: SecurityFinding[]): number {
  return findings.reduce((max, f) => Math.max(max, SEVERITY_ORDER[f.severity] ?? 0), 0);
}

/**
 * Policy: block on critical/high findings or packages that don't exist on npm; warn
 * (ask the user) on medium findings; allow otherwise.
 */
export function decideVerdict(findings: SecurityFinding[], existsOnNpm: boolean | null, inProject: boolean): Verdict {
  if (existsOnNpm === false && !inProject) {
    return "block";
  }
  const worst = worstSeverity(findings);
  if (worst >= SEVERITY_ORDER.high) {
    return "block";
  }
  if (worst >= SEVERITY_ORDER.medium) {
    return "warn";
  }
  return "allow";
}

function describe(report: Omit<PackageReport, "reason">): string {
  const name = `'${report.packageName}'`;
  if (report.existsOnNpm === false && !report.inProject) {
    const hint = report.suggestion ? ` Did you mean '${report.suggestion}'?` : "";
    return `${name} does not exist on npm. It is likely a hallucinated or mistyped name; an attacker could register it at any time.${hint}`;
  }
  const actionable = report.findings.filter((f) => f.severity !== "low");
  if (actionable.length > 0) {
    const parts = actionable
      .sort((a, b) => (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0))
      .map((f) => `[${f.severity}] ${f.message}`);
    return `${name}: ${parts.join(" ")}`;
  }
  if (report.existsOnNpm === null) {
    return `${name}: registry unreachable, only name checks ran (no issues found).`;
  }
  const meta = report.metadata;
  return meta
    ? `${name}: OK (v${meta.latestVersion}, ${meta.monthlyDownloads.toLocaleString("en-US")} downloads/month).`
    : `${name}: OK.`;
}

/** Checks a single package name. Never throws; network failures degrade to name-only checks. */
export async function checkPackage(packageName: string, options: CheckOptions = {}): Promise<PackageReport> {
  const project = options.project ?? loadProjectContext(options.cwd ?? process.cwd());
  const inProject = project.dependencies.has(packageName);
  const trusted = project.trustedPackages.includes(packageName);

  let metadata: PackageMetadata | null | undefined;
  let registryError: string | undefined;
  if (!options.offline && isValidNpmPackageName(packageName.toLowerCase())) {
    try {
      const registry = options.registry ?? new RegistryClient({ retries: 2 });
      metadata = await registry.fetchPackage(packageName, {
        isInProject: inProject,
        advisoryVersion: resolveInstalledVersion(project, packageName),
        checkOsv: options.checkOsv,
      });
    } catch (error) {
      registryError = error instanceof Error ? error.message : String(error);
    }
  } else if (!options.offline) {
    // A name npm can't even publish (homograph, spaces, ...) cannot exist on the registry.
    metadata = null;
  }

  const existsOnNpm: boolean | null = metadata === undefined ? null : metadata !== null;
  const { result, findings } = analyzeImportSecurityDetailed(
    packageName,
    existsOnNpm === null
      ? undefined
      : {
          existsOnNpm: existsOnNpm || inProject,
          isInProject: inProject,
          ...(metadata
            ? {
                downloads: metadata.downloads,
                createdAt: metadata.createdAt,
                modifiedAt: metadata.modifiedAt,
                lastPublishedAt: metadata.lastPublishedAt,
                deprecated: metadata.deprecated,
                installedDeprecated: metadata.installedDeprecated,
                hasInstallScripts: metadata.hasInstallScripts,
                maintainersCount: metadata.maintainersCount,
                hasRepository: metadata.hasRepository,
                checkedVersion: metadata.advisoryVersion ?? metadata.version,
                latestVersion: metadata.version,
                advisories: metadata.advisories,
              }
            : {}),
        },
    {
      projectPackages: project.dependencies,
      trustedPackages: project.trustedPackages,
      newPackageAgeThresholdDays: options.newPackageAgeThresholdDays,
      minDownloadsThreshold: options.minDownloadsThreshold,
    }
  );

  const partial: Omit<PackageReport, "reason"> = {
    packageName,
    verdict: decideVerdict(findings, existsOnNpm, inProject),
    existsOnNpm,
    inProject,
    trusted,
    findings,
    suggestion: result.suggestedReplacement,
    metadata: metadata
      ? {
          latestVersion: metadata.version,
          monthlyDownloads: metadata.downloads,
          createdAt: metadata.createdAt,
          deprecated: metadata.deprecated,
          hasInstallScripts: metadata.hasInstallScripts,
          license: metadata.license,
          repository: metadata.repository,
        }
      : undefined,
    registryError,
  };
  return { ...partial, reason: describe(partial) };
}

/** Checks several packages in parallel (deduplicated, order preserved). */
export async function checkPackages(packageNames: string[], options: CheckOptions = {}): Promise<PackageReport[]> {
  const project = options.project ?? loadProjectContext(options.cwd ?? process.cwd());
  const unique = Array.from(new Set(packageNames.filter(Boolean)));
  // Promise.all preserves input order.
  return Promise.all(unique.map((name) => checkPackage(name, { ...options, project })));
}

function worstVerdict(verdicts: Verdict[]): Verdict {
  if (verdicts.includes("block")) {
    return "block";
  }
  return verdicts.includes("warn") ? "warn" : "allow";
}

function buildSaferCommand(command: string, targets: InstallTarget[], reports: PackageReport[]): string | undefined {
  let safer = command;
  let changed = false;
  for (const target of targets) {
    const report = reports.find((r) => r.packageName === target.packageName);
    if (report?.verdict === "block" && report.suggestion && report.suggestion !== target.packageName) {
      const replacement = target.version ? `${report.suggestion}@${target.version}` : report.suggestion;
      if (safer.includes(target.spec)) {
        safer = safer.replace(target.spec, replacement);
        changed = true;
      }
    }
  }
  return changed ? safer : undefined;
}

/**
 * Assesses a shell command an agent wants to run. Commands that don't install or
 * execute packages get verdict `allow` with `isInstallCommand: false`.
 */
export async function assessInstallCommand(command: string, options: CheckOptions = {}): Promise<CommandAssessment> {
  const parsed = parseInstallCommand(command);
  const base = {
    command,
    isInstallCommand: parsed.isInstallCommand,
    installOnly: parsed.installOnly,
    parsed,
  };
  if (!parsed.isInstallCommand || (parsed.targets.length === 0 && parsed.unverifiable.length === 0)) {
    return { ...base, verdict: "allow", reports: [], agentMessage: "", userMessage: "" };
  }

  const reports = await checkPackages(
    parsed.targets.map((t) => t.packageName),
    options
  );
  for (const report of reports) {
    report.spec = parsed.targets.find((t) => t.packageName === report.packageName)?.spec;
  }

  const verdicts = reports.map((r) => r.verdict);
  // Git/URL/file sources and custom registries can't be vetted by name: ask the human.
  if (parsed.unverifiable.length > 0 || parsed.customRegistry) {
    verdicts.push("warn");
  }
  const verdict = worstVerdict(verdicts);
  const saferCommand = buildSaferCommand(command, parsed.targets, reports);

  const lines: string[] = [];
  const flagged = reports.filter((r) => r.verdict !== "allow");
  for (const report of flagged) {
    lines.push(`- ${report.reason}`);
  }
  for (const u of parsed.unverifiable) {
    lines.push(`- '${u.spec}' installs from a ${u.reason === "github-shorthand" ? "GitHub repository" : u.reason} source that npm-import-validator cannot vet.`);
  }
  if (parsed.customRegistry) {
    lines.push(`- Uses a non-default registry (${parsed.customRegistry}); check it is the one you intend (dependency confusion risk).`);
  }
  const offline = reports.some((r) => r.existsOnNpm === null);
  if (offline) {
    lines.push("- The npm registry was unreachable, so only name-based checks ran.");
  }
  const scripts = reports.filter((r) => r.metadata?.hasInstallScripts && r.verdict !== "allow");
  if (scripts.length > 0 && verdict !== "block") {
    lines.push("- Consider installing with --ignore-scripts to stop lifecycle scripts from running.");
  }

  let agentMessage: string;
  let userMessage: string;
  const names = reports.map((r) => `'${r.packageName}'`).join(", ");
  if (verdict === "block") {
    agentMessage = [
      "npm-import-validator blocked this command because it would install a suspicious package:",
      ...lines,
      saferCommand ? `Safer command: ${saferCommand}` : "Find the correct, legitimate package name before installing (check npmjs.com or the library's official docs).",
      "Do not retry with the same package name.",
    ].join("\n");
    userMessage = `Blocked: ${flagged.map((r) => r.packageName).join(", ") || "unverifiable source"} looks like a supply-chain attack (npm-import-validator).`;
  } else if (verdict === "warn") {
    agentMessage = ["npm-import-validator found risks in this install that need the user's confirmation:", ...lines].join("\n");
    userMessage = `npm-import-validator: please review before installing:\n${lines.join("\n")}`;
  } else {
    agentMessage = `npm-import-validator checked ${names}: no supply-chain issues found.${offline ? " (registry unreachable: name checks only)" : ""}`;
    userMessage = agentMessage;
  }

  return { ...base, verdict, reports, agentMessage, userMessage, saferCommand };
}
