/**
 * Unified security module surface (`./security`) bridging `analyzePackageSecurity`
 * (`SecurityAnalysisResult` / `SecurityIssue`) and `analyzeImportSecurity`
 * (`SecurityFinding` with `confusableChars`) for both core validation and VS Code UI providers.
 *
 * Pure TypeScript with zero VS Code runtime dependencies.
 */

import {
  KNOWN_LEGITIMATE_LOOKALIKES,
  POPULAR_PACKAGES,
  POPULAR_PACKAGES_LIST,
  WELL_KNOWN_SCOPED_PACKAGES,
} from "../popularPackages";
import {
  analyzePackageSecurity,
  ConfusableCharDetail,
  damerauLevenshteinDistance,
  formatCodePoint,
  RegistryTrustMetadata,
  SecurityAnalysisOptions,
  SecurityAnalysisResult,
  SecurityIssue,
  SecurityIssueType,
  SecurityRiskLevel,
} from "../securityAnalyzer";

export {
  KNOWN_LEGITIMATE_LOOKALIKES,
  POPULAR_PACKAGES,
  POPULAR_PACKAGES_LIST,
  WELL_KNOWN_SCOPED_PACKAGES,
  analyzePackageSecurity,
  ConfusableCharDetail,
  damerauLevenshteinDistance,
  formatCodePoint,
  RegistryTrustMetadata,
  SecurityAnalysisOptions,
  SecurityAnalysisResult,
  SecurityIssue,
  SecurityIssueType,
  SecurityRiskLevel,
};

export type SecurityRiskSeverity = "critical" | "high" | "medium" | "low";

export type SecurityIssueKind =
  | "homograph"
  | "typosquat"
  | "slopsquat"
  | "invalid-package-name"
  | "low-trust-metadata"
  | "install-scripts"
  | "deprecated"
  | "unmaintained"
  | "ghost-dependency"
  | "malware-advisory"
  | "vulnerability-advisory";

export interface ConfusableCharInfo {
  char: string;
  codePoint: string;
  script: string;
  replacement: string;
}

export interface SecurityFinding {
  kind: SecurityIssueKind;
  severity: SecurityRiskSeverity;
  message: string;
  suggestedPackage?: string;
  details?: string;
  confusableChars?: ConfusableCharInfo[];
}

export interface TrustMetadataInput {
  existsOnNpm?: boolean;
  isInProject?: boolean;
  downloads?: number;
  createdAt?: string;
  modifiedAt?: string;
  lastPublishedAt?: string;
  deprecated?: string;
  installedDeprecated?: string;
  resolvedInNodeModules?: string;
  hasInstallScripts?: boolean;
  maintainersCount?: number;
  hasRepository?: boolean;
  license?: string;
  checkedVersion?: string;
  latestVersion?: string;
  advisories?: { id: string; summary: string; isMalware: boolean }[];
}

export interface AnalyzeImportSecurityOptions {
  enableSecurityChecks?: boolean;
  enableHomographDetection?: boolean;
  enableHomographCheck?: boolean;
  enableTyposquatDetection?: boolean;
  enableTyposquatCheck?: boolean;
  enableTrustAnalysis?: boolean;
  enableSlopsquatCheck?: boolean;
  enableDeprecatedCheck?: boolean;
  detectDeprecatedPackages?: boolean;
  enableUnmaintainedCheck?: boolean;
  detectUnmaintainedPackages?: boolean;
  enableGhostDependencyCheck?: boolean;
  detectGhostDependencies?: boolean;
  unmaintainedThresholdYears?: number;
  projectPackages?: Iterable<string>;
  trustedPackages?: Iterable<string>;
  newPackageAgeThresholdDays?: number;
  minDownloadsThreshold?: number;
}

const VALID_NPM_PACKAGE_NAME_REGEX =
  /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/**
 * True when `name` could be published to the npm registry today (lowercase, URL-safe,
 * <= 214 chars). Names that fail this can never exist on npm, so callers can skip the
 * registry round-trip.
 */
export function isValidNpmPackageName(name: string): boolean {
  return name.length > 0 && name.length <= 214 && VALID_NPM_PACKAGE_NAME_REGEX.test(name);
}

function mapIssueTypeToFindingKind(type: SecurityIssueType): SecurityIssueKind {
  switch (type) {
    case "homograph":
    case "zero-width":
      return "homograph";
    case "typosquat":
    case "combosquat":
      return "typosquat";
    case "slopsquat-risk":
      return "slopsquat";
    case "install-script":
      return "install-scripts";
    case "deprecated":
      return "deprecated";
    case "unmaintained":
      return "unmaintained";
    case "ghost-dependency":
      return "ghost-dependency";
    case "malware-advisory":
      return "malware-advisory";
    case "vulnerability-advisory":
      return "vulnerability-advisory";
    case "unlisted-package":
      return "low-trust-metadata";
  }
}

function mapRiskToSeverity(risk: SecurityRiskLevel): SecurityRiskSeverity {
  if (risk === "none") {
    return "low";
  }
  return risk;
}

/**
 * Converts a `SecurityAnalysisResult` into the `SecurityFinding[]` representation
 * consumed by VS Code UI providers (`DiagnosticsManager`, `CodeActionsProvider`, `HoverProvider`).
 */
export function toSecurityFindings(result: SecurityAnalysisResult): SecurityFinding[] {
  return result.issues.map((issue) => ({
    kind: mapIssueTypeToFindingKind(issue.type),
    severity: mapRiskToSeverity(issue.risk),
    message: issue.message,
    suggestedPackage: issue.suggestedPackage,
    details: issue.details,
    confusableChars: issue.confusableChars,
  }));
}

/**
 * Analyzes an imported npm package name and optional registry trust metadata,
 * returning structured `SecurityFinding[]` entries.
 */
export function analyzeImportSecurity(
  packageName: string,
  metadata?: TrustMetadataInput | null,
  options?: AnalyzeImportSecurityOptions
): SecurityFinding[] {
  return analyzeImportSecurityDetailed(packageName, metadata, options).findings;
}

export interface DetailedImportSecurity {
  /** Raw analyzer output (`ImportResult.security`). */
  result: SecurityAnalysisResult;
  /** UI-facing findings, including structural name validation (`ImportResult.securityFindings`). */
  findings: SecurityFinding[];
}

/**
 * Same analysis as `analyzeImportSecurity`, but also returns the underlying
 * `SecurityAnalysisResult` so callers can populate both result shapes in one pass.
 */
export function analyzeImportSecurityDetailed(
  packageName: string,
  metadata?: TrustMetadataInput | null,
  options?: AnalyzeImportSecurityOptions
): DetailedImportSecurity {
  if (options?.enableSecurityChecks === false || !packageName) {
    return {
      result: { packageName, highestRisk: "none", isSuspicious: false, issues: [] },
      findings: [],
    };
  }

  const normalizedMetadata: RegistryTrustMetadata | undefined =
    metadata !== undefined && metadata !== null
      ? {
          existsOnNpm: metadata.existsOnNpm ?? true,
          isInProject: metadata.isInProject ?? false,
          downloads: metadata.downloads,
          createdAt: metadata.createdAt,
          modifiedAt: metadata.modifiedAt,
          lastPublishedAt: metadata.lastPublishedAt,
          deprecated: metadata.deprecated,
          installedDeprecated: metadata.installedDeprecated,
          resolvedInNodeModules: metadata.resolvedInNodeModules,
          hasInstallScripts: metadata.hasInstallScripts,
          maintainersCount: metadata.maintainersCount,
          hasRepository: metadata.hasRepository,
          checkedVersion: metadata.checkedVersion,
          latestVersion: metadata.latestVersion,
          advisories: metadata.advisories,
        }
      : undefined;

  const analyzerOptions: SecurityAnalysisOptions = {
    enableHomographCheck:
      options?.enableHomographDetection ?? options?.enableHomographCheck ?? true,
    enableTyposquatCheck:
      options?.enableTyposquatDetection ?? options?.enableTyposquatCheck ?? true,
    enableSlopsquatCheck:
      options?.enableTrustAnalysis ?? options?.enableSlopsquatCheck ?? true,
    enableDeprecatedCheck:
      options?.detectDeprecatedPackages ?? options?.enableDeprecatedCheck ?? true,
    enableUnmaintainedCheck:
      options?.detectUnmaintainedPackages ?? options?.enableUnmaintainedCheck ?? true,
    enableGhostDependencyCheck:
      options?.detectGhostDependencies ?? options?.enableGhostDependencyCheck ?? false,
    unmaintainedThresholdYears: options?.unmaintainedThresholdYears,
    projectPackages: options?.projectPackages,
    trustedPackages: options?.trustedPackages,
    newPackageAgeThresholdDays: options?.newPackageAgeThresholdDays,
    minDownloadsThreshold: options?.minDownloadsThreshold,
  };

  const result = analyzePackageSecurity(packageName, normalizedMetadata, analyzerOptions);
  const findings = toSecurityFindings(result);

  // Check structural npm package naming validity if not already caught as homograph/typosquat
  const trustedSet = new Set<string>();
  if (options?.trustedPackages) {
    for (const pkg of options.trustedPackages) {
      trustedSet.add(pkg.toLowerCase());
    }
  }

  const isTrusted =
    packageName === packageName.toLowerCase() && trustedSet.has(packageName.toLowerCase());

  // Legacy registry names (e.g. `JSONStream`) predate the lowercase rule: if the
  // registry knows the package, its name is valid by definition.
  const knownToRegistry = metadata?.existsOnNpm === true;

  if (
    !isTrusted &&
    !knownToRegistry &&
    findings.length === 0 &&
    (packageName.length > 214 || !VALID_NPM_PACKAGE_NAME_REGEX.test(packageName))
  ) {
    const suggestedLower =
      packageName !== packageName.toLowerCase() &&
      VALID_NPM_PACKAGE_NAME_REGEX.test(packageName.toLowerCase())
        ? packageName.toLowerCase()
        : undefined;

    findings.push({
      kind: "invalid-package-name",
      severity: "medium",
      message: `Invalid npm package name '${packageName}'.${
        suggestedLower ? ` Did you mean '${suggestedLower}'?` : ""
      }`,
      suggestedPackage: suggestedLower,
      details:
        "Valid npm package names must be <= 214 characters, lowercase, URL-safe, and cannot start with '.' or '_'.",
    });
  }

  return { result, findings };
}
