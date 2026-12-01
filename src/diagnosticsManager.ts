import * as vscode from "vscode";
import type { ImportResult, PackageInfo } from "./importValidator";

export interface ConfusableCharInfo {
  char: string;
  codePoint: string;
  script: string;
  replacement: string;
}

export type SecuritySeverity = "critical" | "high" | "medium" | "low";

export interface NormalizedSecurityFinding {
  kind: string;
  severity: SecuritySeverity;
  message: string;
  suggestedPackage?: string;
  details?: string;
  confusableChars?: ConfusableCharInfo[];
}

export interface AdvisoryInfo {
  id: string;
  summary: string;
  isMalware: boolean;
}

export interface ExtendedPackageInfo extends PackageInfo {
  createdAt?: string;
  modifiedAt?: string;
  lastPublishedAt?: string;
  deprecated?: string;
  installedDeprecated?: string;
  hasInstallScripts?: boolean;
  maintainersCount?: number;
  advisories?: AdvisoryInfo[];
}

export type SupportedImportType =
  | "import"
  | "require"
  | "dynamic-import"
  | "export"
  | "export-from"
  | "package-json";

export interface UpstreamSecurityIssue {
  type: string;
  risk: "critical" | "high" | "medium" | "low" | "none";
  message: string;
  suggestedPackage?: string;
  details?: string;
}

export interface UpstreamSecurityAnalysisResult {
  packageName: string;
  highestRisk: "critical" | "high" | "medium" | "low" | "none";
  isSuspicious: boolean;
  issues: UpstreamSecurityIssue[];
  suggestedReplacement?: string;
}

export interface ExtendedImportResult
  extends Omit<
    ImportResult,
    "importType" | "packageInfo" | "security" | "securityFindings"
  > {
  rawSpecifier?: string;
  specifierRange?: vscode.Range;
  packageInfo: ExtendedPackageInfo | null;
  importType: SupportedImportType;
  isBuiltin?: boolean;
  isTypeOnly?: boolean;
  securityFindings?: NormalizedSecurityFinding[];
  security?: UpstreamSecurityAnalysisResult;
}

export interface DiagnosticActionMetadata {
  importName: string;
  rawSpecifier?: string;
  range: vscode.Range;
  specifierRange?: vscode.Range;
  existsOnNpm: boolean;
  isSecurityFinding: boolean;
  findingKind?: string;
  severity?: SecuritySeverity;
  suggestedPackage?: string;
}

const CONFUSABLE_REPLACEMENTS: Record<string, string> = {
  // Cyrillic lookalikes
  "\u0430": "a",
  "\u0435": "e",
  "\u0456": "i",
  "\u043e": "o",
  "\u0440": "p",
  "\u0441": "c",
  "\u0443": "y",
  "\u0445": "x",
  "\u0455": "s",
  "\u0458": "j",
  "\u04bb": "h",
  "\u0501": "d",
  "\u051b": "q",
  "\u051d": "w",
  "\u0410": "A",
  "\u0412": "B",
  "\u0415": "E",
  "\u041a": "K",
  "\u041c": "M",
  "\u041d": "H",
  "\u041e": "O",
  "\u0420": "P",
  "\u0421": "C",
  "\u0422": "T",
  "\u0425": "X",
  // Greek lookalikes
  "\u03b1": "a",
  "\u03b2": "b",
  "\u03b5": "e",
  "\u03b9": "i",
  "\u03ba": "k",
  "\u03bd": "v",
  "\u03bf": "o",
  "\u03c1": "p",
  "\u03c4": "t",
  "\u03c5": "u",
  "\u03c7": "x",
};

function identifyUnicodeScript(codePoint: number): string {
  if (
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x206f) ||
    codePoint === 0xfeff ||
    codePoint < 0x20 ||
    codePoint === 0x7f
  ) {
    return "Zero-Width / Control";
  }
  if (codePoint >= 0x0400 && codePoint <= 0x052f) {
    return "Cyrillic";
  }
  if (codePoint >= 0x0370 && codePoint <= 0x03ff) {
    return "Greek";
  }
  if (codePoint >= 0x0530 && codePoint <= 0x058f) {
    return "Armenian";
  }
  if (codePoint >= 0xff00 && codePoint <= 0xffef) {
    return "Fullwidth";
  }
  if (codePoint >= 0x0080 && codePoint <= 0x024f) {
    return "Latin Extended";
  }
  return "Non-ASCII Unicode";
}

export function detectConfusableChars(text: string): ConfusableCharInfo[] {
  const results: ConfusableCharInfo[] = [];
  for (const char of text) {
    const cp = char.codePointAt(0);
    if (cp === undefined) {
      continue;
    }
    if (cp < 0x20 || cp > 0x7e) {
      const hex = cp.toString(16).toUpperCase().padStart(4, "0");
      let replacement = CONFUSABLE_REPLACEMENTS[char] ?? "";
      if (!replacement && cp >= 0xff01 && cp <= 0xff5e) {
        replacement = String.fromCodePoint(cp - 0xfee0);
      }
      results.push({
        char,
        codePoint: `U+${hex}`,
        script: identifyUnicodeScript(cp),
        replacement,
      });
    }
  }
  return results;
}

export function encodePackagePathForUrl(packageName: string): string {
  return packageName
    .split("/")
    .map((segment, index) => {
      if (index === 0 && segment.startsWith("@")) {
        return `@${encodeURIComponent(segment.slice(1))}`;
      }
      return encodeURIComponent(segment);
    })
    .join("/");
}

export function getSocketPackageUrl(packageName: string): string {
  return `https://socket.dev/npm/package/${encodePackagePathForUrl(packageName)}`;
}

export function getNpmPackageUrl(packageName: string): string {
  return `https://www.npmjs.com/package/${encodePackagePathForUrl(packageName)}`;
}

export function formatImportTypeLabel(importType: string): string {
  switch (importType) {
    case "import":
      return "ES6 import";
    case "require":
      return "CommonJS require";
    case "dynamic-import":
      return "Dynamic import";
    case "export":
    case "export-from":
      return "Re-export";
    case "package-json":
      return "package.json dependency";
    default:
      return "Import";
  }
}

const SEVERITY_RANK: Record<SecuritySeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

export function getEffectiveSecurityFindings(
  result: ExtendedImportResult
): NormalizedSecurityFinding[] {
  if (result.isBuiltin) {
    return [];
  }

  const config = vscode.workspace.getConfiguration("npmImportValidator");
  const enableSecurityChecks = config.get<boolean>("enableSecurityChecks", true);
  if (!enableSecurityChecks) {
    return [];
  }

  // Trusting a package silences the name/trust heuristics, but never a known-malware
  // or vulnerability advisory: a trusted package can still be compromised later.
  const trustedPackages = config.get<string[]>("trustedPackages") || [];
  const isTrusted = trustedPackages.includes(result.importName);

  const enableHomograph = config.get<boolean>("enableHomographDetection", true);
  const enableTyposquat = config.get<boolean>("enableTyposquatDetection", true);
  const enableTrust = config.get<boolean>("enableTrustAnalysis", true);
  const detectGhost = config.get<boolean>("detectGhostDependencies", true);
  const detectDeprecated = config.get<boolean>("detectDeprecatedPackages", true);
  const detectUnmaintained = config.get<boolean>(
    "detectUnmaintainedPackages",
    true
  );
  const showVulnerabilityAdvisories = config.get<boolean>(
    "showVulnerabilityAdvisories",
    true
  );

  const rawFindings: NormalizedSecurityFinding[] = [];

  if (result.securityFindings && result.securityFindings.length > 0) {
    for (const finding of result.securityFindings) {
      rawFindings.push({
        kind: finding.kind,
        severity: finding.severity,
        message: finding.message,
        suggestedPackage: finding.suggestedPackage,
        details: finding.details,
        confusableChars:
          finding.confusableChars && finding.confusableChars.length > 0
            ? finding.confusableChars
            : finding.kind === "homograph" || finding.kind === "zero-width"
            ? detectConfusableChars(result.importName)
            : undefined,
      });
    }
  } else if (result.security && result.security.issues.length > 0) {
    for (const issue of result.security.issues) {
      if (issue.risk === "none") {
        continue;
      }
      rawFindings.push({
        kind: issue.type,
        severity: issue.risk,
        message: issue.message,
        suggestedPackage:
          issue.suggestedPackage || result.security.suggestedReplacement,
        details: issue.details,
        confusableChars:
          issue.type === "homograph" || issue.type === "zero-width"
            ? detectConfusableChars(result.importName)
            : undefined,
      });
    }
  }

  // Ensure OSV advisories on packageInfo are surfaced even if not already in findings
  const advisories = result.packageInfo?.advisories;
  if (advisories && advisories.length > 0) {
    const hasAdvisoryFinding = rawFindings.some(
      (f) =>
        f.kind === "malware-advisory" || f.kind === "vulnerability-advisory"
    );
    if (!hasAdvisoryFinding) {
      for (const advisory of advisories) {
        const isMalware =
          advisory.isMalware || advisory.id.toUpperCase().startsWith("MAL-");
        rawFindings.push({
          kind: isMalware ? "malware-advisory" : "vulnerability-advisory",
          severity: isMalware ? "critical" : "low",
          message: isMalware
            ? `Known malicious npm package (${advisory.id}): ${advisory.summary}`
            : `Vulnerability advisory (${advisory.id}): ${advisory.summary}`,
        });
      }
    }
  }

  // Filter findings according to granular user configuration
  const filtered = rawFindings.filter((finding) => {
    if (isTrusted) {
      return finding.kind === "malware-advisory";
    }
    if (finding.kind === "vulnerability-advisory") {
      return showVulnerabilityAdvisories;
    }
    if (finding.kind === "ghost-dependency") {
      return detectGhost;
    }
    if (finding.kind === "deprecated") {
      return detectDeprecated;
    }
    if (finding.kind === "unmaintained") {
      return detectUnmaintained;
    }
    if (finding.kind === "homograph" || finding.kind === "zero-width") {
      return enableHomograph;
    }
    if (finding.kind === "typosquat" || finding.kind === "combosquat") {
      return enableTyposquat;
    }
    if (
      finding.kind === "slopsquat" ||
      finding.kind === "slopsquat-risk" ||
      finding.kind === "low-trust-metadata" ||
      finding.kind === "install-script" ||
      finding.kind === "install-scripts" ||
      finding.kind === "unlisted-package"
    ) {
      return enableTrust;
    }
    return true;
  });

  // Deduplicate by kind + message and sort highest severity first
  const seen = new Set<string>();
  const unique: NormalizedSecurityFinding[] = [];
  for (const finding of filtered) {
    const key = `${finding.kind}::${finding.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(finding);
    }
  }

  unique.sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]
  );

  return unique;
}

/**
 * Findings that make an import "suspicious" (critical / high / medium). Low-severity
 * findings, such as an established package that merely resembles a popular name, are
 * informational and do not count towards suspicious-import totals.
 */
export function getSuspiciousSecurityFindings(
  result: ExtendedImportResult
): NormalizedSecurityFinding[] {
  return getEffectiveSecurityFindings(result).filter((f) => f.severity !== "low");
}

export function isDependencyHealthKind(kind: string): boolean {
  return (
    kind === "ghost-dependency" ||
    kind === "deprecated" ||
    kind === "unmaintained" ||
    kind === "vulnerability-advisory"
  );
}

export class DiagnosticsManager {
  private diagnosticCollection: vscode.DiagnosticCollection;
  private extensionId = "npm-import-validator";
  private diagnosticMetadataWeakMap = new WeakMap<
    vscode.Diagnostic,
    DiagnosticActionMetadata
  >();
  private documentMetadataMap = new Map<
    string,
    Array<{ diagnostic: vscode.Diagnostic; metadata: DiagnosticActionMetadata }>
  >();

  constructor() {
    this.diagnosticCollection = vscode.languages.createDiagnosticCollection(
      this.extensionId
    );
  }

  private mapSecuritySeverity(
    findingSeverity: SecuritySeverity,
    configuredCeiling: string
  ): vscode.DiagnosticSeverity {
    if (configuredCeiling === "info") {
      return vscode.DiagnosticSeverity.Information;
    }
    if (configuredCeiling === "warning") {
      if (findingSeverity === "low") {
        return vscode.DiagnosticSeverity.Information;
      }
      return vscode.DiagnosticSeverity.Warning;
    }
    // Default ("error"): critical / high -> Error, medium -> Warning, low -> Information
    switch (findingSeverity) {
      case "critical":
      case "high":
        return vscode.DiagnosticSeverity.Error;
      case "medium":
        return vscode.DiagnosticSeverity.Warning;
      case "low":
      default:
        return vscode.DiagnosticSeverity.Information;
    }
  }

  // Update diagnostics for a document
  updateDiagnostics(
    document: vscode.TextDocument,
    results: ImportResult[]
  ): void {
    const diagnostics: vscode.Diagnostic[] = [];
    const docEntries: Array<{
      diagnostic: vscode.Diagnostic;
      metadata: DiagnosticActionMetadata;
    }> = [];

    const config = vscode.workspace.getConfiguration("npmImportValidator");

    // Get severity level for missing imports
    const severityLevel = config.get<string>("severityLevel") || "warning";
    let missingSeverity: vscode.DiagnosticSeverity;
    switch (severityLevel) {
      case "error":
        missingSeverity = vscode.DiagnosticSeverity.Error;
        break;
      case "info":
        missingSeverity = vscode.DiagnosticSeverity.Information;
        break;
      case "warning":
      default:
        missingSeverity = vscode.DiagnosticSeverity.Warning;
        break;
    }

    // Get framework severity level
    const frameworkSeverityLevel =
      config.get<string>("frameworkSeverityLevel") || "info";
    let frameworkSeverity: vscode.DiagnosticSeverity;
    switch (frameworkSeverityLevel) {
      case "error":
        frameworkSeverity = vscode.DiagnosticSeverity.Error;
        break;
      case "warning":
        frameworkSeverity = vscode.DiagnosticSeverity.Warning;
        break;
      case "info":
      default:
        frameworkSeverity = vscode.DiagnosticSeverity.Information;
        break;
    }

    const securitySeverityLevel =
      config.get<string>("securitySeverityLevel") || "warning";
    const ignoredPackages = config.get<string[]>("ignoredPackages") || [];
    const trustedPackages = config.get<string[]>("trustedPackages") || [];

    for (const rawResult of results) {
      const result = rawResult as ExtendedImportResult;

      // 1. Always skip Node.js / runtime built-in modules
      if (result.isBuiltin) {
        continue;
      }

      const targetRange = result.specifierRange ?? result.range;
      const findings = getEffectiveSecurityFindings(result);
      let primarySuggestedPackage: string | undefined;

      // 2. Emit security diagnostics EVEN if existsOnNpm or isInProject is true
      for (const finding of findings) {
        if (finding.suggestedPackage && !primarySuggestedPackage) {
          primarySuggestedPackage = finding.suggestedPackage;
        }

        // Avoid duplicate "not on npm" diagnostic if finding is merely unlisted-package
        if (finding.kind === "unlisted-package" && !result.existsOnNpm) {
          continue;
        }

        const diagSeverity =
          finding.kind === "deprecated" ||
          finding.kind === "unmaintained" ||
          finding.kind === "ghost-dependency"
            ? vscode.DiagnosticSeverity.Warning
            : this.mapSecuritySeverity(finding.severity, securitySeverityLevel);

        let message = finding.message;
        if (
          finding.suggestedPackage &&
          !message.includes(finding.suggestedPackage)
        ) {
          message = `${message} Did you mean '${finding.suggestedPackage}'?`;
        }

        const diagnostic = new vscode.Diagnostic(
          targetRange,
          message,
          diagSeverity
        );

        const firstAdvisoryId =
          finding.kind === "vulnerability-advisory"
            ? finding.message.match(/\b(?:GHSA|CVE|OSV)-[A-Za-z0-9-]+\b/)?.[0]
            : undefined;
        const targetUrl = firstAdvisoryId
          ? `https://osv.dev/vulnerability/${encodeURIComponent(firstAdvisoryId)}`
          : getSocketPackageUrl(result.importName);

        diagnostic.code = {
          value: `security:${finding.kind}${
            finding.suggestedPackage ? `:${finding.suggestedPackage}` : ""
          }`,
          target: vscode.Uri.parse(targetUrl),
        };
        diagnostic.source = this.extensionId;

        // Only attach Unnecessary/Deprecated tags on deprecated packages, never on homographs/typosquats
        if (finding.kind === "deprecated") {
          diagnostic.tags = [vscode.DiagnosticTag.Deprecated];
        }

        const metadata: DiagnosticActionMetadata = {
          importName: result.importName,
          rawSpecifier: result.rawSpecifier,
          range: result.range,
          specifierRange: result.specifierRange,
          existsOnNpm: result.existsOnNpm,
          isSecurityFinding: true,
          findingKind: finding.kind,
          severity: finding.severity,
          suggestedPackage: finding.suggestedPackage,
        };

        this.diagnosticMetadataWeakMap.set(diagnostic, metadata);
        docEntries.push({ diagnostic, metadata });
        diagnostics.push(diagnostic);
      }

      // 3. Emit missing-package diagnostic when !existsOnNpm && !isInProject
      if (
        !result.existsOnNpm &&
        !result.isInProject &&
        !ignoredPackages.includes(result.importName) &&
        !trustedPackages.includes(result.importName)
      ) {
        const currentSeverity = result.isFramework
          ? frameworkSeverity
          : missingSeverity;

        const importTypeText = formatImportTypeLabel(result.importType);
        const frameworkText = result.isFramework ? " (Framework package)" : "";
        const suggestionText = primarySuggestedPackage
          ? `. Did you mean '${primarySuggestedPackage}'?`
          : "";

        const diagnostic = new vscode.Diagnostic(
          targetRange,
          `${importTypeText} '${result.importName}' not found on npm registry${frameworkText}${suggestionText}`,
          currentSeverity
        );

        diagnostic.code = {
          value: "npm-import-validator",
          target: vscode.Uri.parse(getNpmPackageUrl(result.importName)),
        };
        diagnostic.source = this.extensionId;

        // Only attach Unnecessary on genuinely missing imports without homograph/security errors
        if (findings.length === 0) {
          diagnostic.tags = [vscode.DiagnosticTag.Unnecessary];
        }

        const metadata: DiagnosticActionMetadata = {
          importName: result.importName,
          rawSpecifier: result.rawSpecifier,
          range: result.range,
          specifierRange: result.specifierRange,
          existsOnNpm: false,
          isSecurityFinding: false,
          suggestedPackage: primarySuggestedPackage,
        };

        this.diagnosticMetadataWeakMap.set(diagnostic, metadata);
        docEntries.push({ diagnostic, metadata });
        diagnostics.push(diagnostic);
      }
    }

    this.documentMetadataMap.set(document.uri.toString(), docEntries);
    this.diagnosticCollection.set(document.uri, diagnostics);
  }

  // Retrieve metadata for a diagnostic so CodeActionsProvider can offer exact Quick Fixes
  getDiagnosticMetadata(
    document: vscode.TextDocument,
    diagnostic: vscode.Diagnostic
  ): DiagnosticActionMetadata | undefined {
    const direct = this.diagnosticMetadataWeakMap.get(diagnostic);
    if (direct) {
      return direct;
    }

    const entries = this.documentMetadataMap.get(document.uri.toString());
    if (!entries) {
      return undefined;
    }

    const codeValue =
      typeof diagnostic.code === "object" && diagnostic.code !== null
        ? String(diagnostic.code.value)
        : String(diagnostic.code ?? "");

    const matched = entries.find((entry) => {
      const entryCode =
        typeof entry.diagnostic.code === "object" &&
        entry.diagnostic.code !== null
          ? String(entry.diagnostic.code.value)
          : String(entry.diagnostic.code ?? "");
      return (
        entry.diagnostic.range.isEqual(diagnostic.range) &&
        (entryCode === codeValue ||
          entry.diagnostic.message === diagnostic.message)
      );
    });

    return matched?.metadata;
  }

  // Clear diagnostics for a document
  clearDiagnostics(document: vscode.TextDocument): void {
    this.documentMetadataMap.delete(document.uri.toString());
    this.diagnosticCollection.delete(document.uri);
  }

  // Get diagnostics for a document
  getDiagnostics(document: vscode.TextDocument): vscode.Diagnostic[] {
    return Array.from(this.diagnosticCollection.get(document.uri) || []);
  }

  // Dispose of the diagnostic collection
  dispose(): void {
    this.documentMetadataMap.clear();
    this.diagnosticCollection.dispose();
  }
}
