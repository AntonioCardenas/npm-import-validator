import * as vscode from "vscode";
import * as path from "path";
import type { PackageInfoProvider } from "./packageInfoProvider";
import {
  parseImports,
  parsePackageJsonDependencies,
  type ParsedImport,
  type ParsedImportType,
  type TextLocation,
} from "./importParser";
import type { SecurityAnalysisResult } from "./securityAnalyzer";
import {
  analyzeImportSecurityDetailed,
  isValidNpmPackageName,
  type SecurityFinding,
  type TrustMetadataInput,
} from "./security";
import type { PackageMetadata } from "./core/registryClient";

export type ImportType = ParsedImportType | "export-from";

export interface ImportResult {
  /** Package name (`lodash` for `lodash/debounce`, `@babel/core` for `@babel/core/lib/x`). */
  importName: string;
  /** Specifier exactly as written in source (or the dependency key in package.json). */
  rawSpecifier?: string;
  /** Whole statement / dependency entry. */
  range: vscode.Range;
  /** Text of the specifier only, without quotes. Used for precise diagnostics and quick fixes. */
  specifierRange?: vscode.Range;
  existsOnNpm: boolean;
  packageInfo: PackageInfo | null;
  importType: ImportType;
  isFramework: boolean;
  isInProject: boolean;
  /** Node/Bun/Deno/Cloudflare runtime module (`fs`, `node:path`, ...). Never queried against npm. */
  isBuiltin?: boolean;
  isTypeOnly?: boolean;
  /** Raw security analysis (`./securityAnalyzer` shape). */
  security?: SecurityAnalysisResult;
  /** UI-facing security findings (`./security` shape), including OSV advisories. */
  securityFindings?: SecurityFinding[];
}

/** Registry metadata and trust signals (shared with the CLI / MCP server). */
export type PackageInfo = PackageMetadata;

interface DocumentCacheEntry {
  version: number;
  results: ImportResult[];
  timestamp: number;
}

interface PackageResolution {
  existsOnNpm: boolean;
  packageInfo: PackageInfo | null;
  isInProject: boolean;
}

/** Bare-module prefixes historically treated as project-relative (baseUrl-style imports). */
const LEGACY_LOCAL_PREFIXES = [
  "~",
  "src/",
  "components/",
  "pages/",
  "utils/",
  "hooks/",
  "lib/",
  "assets/",
  "styles/",
  "config/",
  "constants/",
];

const FRAMEWORK_PREFIXES = [
  "react-",
  "angular",
  "@angular/",
  "next",
  "vue",
  "@vue/",
  "nuxt",
  "svelte",
  "@mui/",
  "@material-ui/",
];

const PACKAGE_LOOKUP_TIMEOUT_MS = 15000;

export const JS_TS_FILE_GLOB = "**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}";

export function isPackageJsonDocument(document: vscode.TextDocument): boolean {
  return path.basename(document.uri.fsPath).toLowerCase() === "package.json";
}

function toRange(location: TextLocation): vscode.Range {
  return new vscode.Range(
    location.start.line,
    location.start.character,
    location.end.line,
    location.end.character
  );
}

function matchesPattern(packageName: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    if (pattern === packageName) {
      return true;
    }
    if (pattern.includes("*")) {
      const regex = new RegExp(
        `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`
      );
      if (regex.test(packageName)) {
        return true;
      }
    }
  }
  return false;
}

export class ImportValidator {
  private documentImportsCache: Map<string, DocumentCacheEntry> = new Map();
  private inFlightValidations: Map<string, { version: number; promise: Promise<ImportResult[]> }> =
    new Map();
  private packageResolutionCache: Map<string, { resolution: PackageResolution; timestamp: number }> =
    new Map();

  constructor(private packageInfoProvider: PackageInfoProvider) {}

  /**
   * Validates every external import (or package.json dependency) in `document`.
   * Results are cached per document *version*, so edits always re-validate while
   * repeated calls from hovers, code lenses and tree views stay cheap.
   */
  async validateDocument(document: vscode.TextDocument): Promise<ImportResult[]> {
    const documentUri = document.uri.toString();
    const version = document.version;
    const config = vscode.workspace.getConfiguration("npmImportValidator");
    const cacheTimeout = (config.get<number>("cacheTimeout") || 86400) * 1000;

    const cached = this.documentImportsCache.get(documentUri);
    if (cached && cached.version === version && Date.now() - cached.timestamp < cacheTimeout) {
      return cached.results;
    }

    const pending = this.inFlightValidations.get(documentUri);
    if (pending && pending.version === version) {
      return pending.promise;
    }

    const promise = this.doValidateDocument(document).then((results) => {
      this.documentImportsCache.set(documentUri, { version, results, timestamp: Date.now() });
      return results;
    });
    this.inFlightValidations.set(documentUri, { version, promise });
    try {
      return await promise;
    } finally {
      if (this.inFlightValidations.get(documentUri)?.promise === promise) {
        this.inFlightValidations.delete(documentUri);
      }
    }
  }

  private async doValidateDocument(document: vscode.TextDocument): Promise<ImportResult[]> {
    await this.packageInfoProvider.ensureProjectPackagesLoaded();

    const config = vscode.workspace.getConfiguration("npmImportValidator");
    const text = document.getText();
    const isPkgJson = isPackageJsonDocument(document);
    const parsed = isPkgJson
      ? parsePackageJsonDependencies(text)
      : parseImports(text, { pathAliases: this.getPathAliases(config) });

    if (parsed.length === 0) {
      return [];
    }

    // Resolve each unique external package once, in parallel.
    const uniqueNames = Array.from(
      new Set(parsed.filter((p) => !p.isBuiltin).map((p) => p.packageName))
    );
    const resolutions = new Map<string, PackageResolution>();
    await Promise.all(
      uniqueNames.map(async (name) => {
        resolutions.set(name, await this.resolvePackage(name, config));
      })
    );

    const ignoredPackages = config.get<string[]>("ignoredPackages") || [];
    const securityOptions = this.getSecurityOptions(config);
    const securityByPackage = new Map<string, Pick<ImportResult, "security" | "securityFindings">>();

    return parsed.map((entry) => {
      if (entry.isBuiltin) {
        return this.toResult(entry, {
          existsOnNpm: true,
          packageInfo: null,
          isInProject: false,
          isFramework: false,
        });
      }

      const resolution = resolutions.get(entry.packageName) ?? {
        existsOnNpm: false,
        packageInfo: null,
        isInProject: false,
      };

      let security = securityByPackage.get(entry.packageName);
      if (!security) {
        security = this.analyzeSecurity(entry.packageName, resolution, securityOptions, isPkgJson);
        securityByPackage.set(entry.packageName, security);
      }

      return this.toResult(entry, {
        ...resolution,
        isFramework: this.isFrameworkPackage(entry.packageName, ignoredPackages),
        ...security,
      });
    });
  }

  private toResult(
    entry: ParsedImport,
    fields: Omit<ImportResult, "importName" | "rawSpecifier" | "range" | "specifierRange" | "importType">
  ): ImportResult {
    return {
      importName: entry.packageName,
      rawSpecifier: entry.rawSpecifier,
      range: toRange(entry.statementLocation),
      specifierRange: toRange(entry.specifierLocation),
      importType: entry.importType,
      isBuiltin: entry.isBuiltin,
      isTypeOnly: entry.isTypeOnly,
      ...fields,
    };
  }

  private async resolvePackage(
    packageName: string,
    config: vscode.WorkspaceConfiguration
  ): Promise<PackageResolution> {
    const isInProject = this.packageInfoProvider.isPackageInProject(packageName);
    const cacheTimeout = (config.get<number>("cacheTimeout") || 86400) * 1000;
    // Version-scoped so upgrading a package in node_modules drops its stale deprecation/advisory result.
    const cacheKey = `${packageName}@${this.packageInfoProvider.getResolvedVersion(packageName) ?? "latest"}`;
    const cached = this.packageResolutionCache.get(cacheKey);
    if (cached && cached.resolution.isInProject === isInProject && Date.now() - cached.timestamp < cacheTimeout) {
      return cached.resolution;
    }

    let packageInfo: PackageInfo | null = null;
    // Names that can never be published (homographs, spaces, ...) are not looked up.
    // Lowercased so legacy mixed-case names such as `JSONStream` are still queried.
    if (isValidNpmPackageName(packageName.toLowerCase())) {
      try {
        packageInfo = await Promise.race([
          this.packageInfoProvider.getPackageInfo(packageName),
          new Promise<null>((_, reject) =>
            setTimeout(
              () => reject(new Error(`Timeout getting package info for ${packageName}`)),
              PACKAGE_LOOKUP_TIMEOUT_MS
            )
          ),
        ]);
      } catch (error) {
        console.error(`Error validating import ${packageName}:`, error);
      }
    }

    const resolution: PackageResolution = {
      existsOnNpm: packageInfo !== null || isInProject,
      packageInfo,
      isInProject,
    };
    this.packageResolutionCache.set(cacheKey, { resolution, timestamp: Date.now() });
    return resolution;
  }

  private analyzeSecurity(
    packageName: string,
    resolution: PackageResolution,
    options: ReturnType<ImportValidator["getSecurityOptions"]>,
    isPackageJson = false
  ): Pick<ImportResult, "security" | "securityFindings"> {
    if (!options.enableSecurityChecks) {
      return {};
    }
    const info = resolution.packageInfo;
    const resolvedInNodeModules = !resolution.isInProject
      ? this.packageInfoProvider.getResolvedVersion(packageName)
      : undefined;
    // Only describe registry trust when the registry actually answered; a package that
    // is only declared in package.json (offline) must not look "new" or "unpopular".
    const metadata: TrustMetadataInput = {
      existsOnNpm: resolution.existsOnNpm,
      isInProject: resolution.isInProject,
      resolvedInNodeModules,
      ...(info && info.source !== "project"
        ? {
            downloads: info.downloads,
            createdAt: info.createdAt,
            modifiedAt: info.modifiedAt,
            lastPublishedAt: info.lastPublishedAt,
            deprecated: info.deprecated,
            installedDeprecated: info.installedDeprecated,
            hasInstallScripts: info.hasInstallScripts,
            maintainersCount: info.maintainersCount,
            hasRepository: info.hasRepository,
            checkedVersion: info.advisoryVersion ?? info.version,
            latestVersion: info.version,
            advisories: info.advisories,
          }
        : {}),
    };

    const { result, findings } = analyzeImportSecurityDetailed(packageName, metadata, {
      ...options,
      // Ghost dependencies only apply to code imports, never to entries inside package.json itself.
      detectGhostDependencies: !isPackageJson && options.detectGhostDependencies,
      projectPackages: this.packageInfoProvider.getProjectPackages(),
    });
    return {
      security: result,
      securityFindings: findings.length > 0 ? findings : undefined,
    };
  }

  private getSecurityOptions(config: vscode.WorkspaceConfiguration) {
    return {
      enableSecurityChecks: config.get<boolean>("enableSecurityChecks", true),
      enableHomographDetection: config.get<boolean>("enableHomographDetection", true),
      enableTyposquatDetection: config.get<boolean>("enableTyposquatDetection", true),
      enableTrustAnalysis: config.get<boolean>("enableTrustAnalysis", true),
      detectGhostDependencies: config.get<boolean>("detectGhostDependencies", true),
      detectDeprecatedPackages: config.get<boolean>("detectDeprecatedPackages", true),
      detectUnmaintainedPackages: config.get<boolean>("detectUnmaintainedPackages", true),
      unmaintainedThresholdYears: config.get<number>("unmaintainedThresholdYears", 3),
      trustedPackages: config.get<string[]>("trustedPackages") || [],
      newPackageAgeThresholdDays: config.get<number>("newPackageAgeThresholdDays", 30),
      minDownloadsThreshold: config.get<number>("minDownloadsThreshold", 100),
    };
  }

  private getPathAliases(config: vscode.WorkspaceConfiguration): string[] {
    return [
      ...LEGACY_LOCAL_PREFIXES,
      ...this.packageInfoProvider.getPathAliases(),
      ...(config.get<string[]>("pathAliases") || []),
    ];
  }

  private isFrameworkPackage(packageName: string, ignoredPackages: string[]): boolean {
    return (
      matchesPattern(packageName, ignoredPackages) ||
      FRAMEWORK_PREFIXES.some((prefix) => packageName.startsWith(prefix))
    );
  }

  /** Validates every JS/TS file in the workspace (bounded by `maxFilesToProcess`). */
  async getAllImportsInWorkspace(): Promise<Map<string, ImportResult[]>> {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders) {
      return new Map();
    }

    const allImports = new Map<string, ImportResult[]>();
    const config = vscode.workspace.getConfiguration("npmImportValidator");
    const maxFiles = config.get<number>("maxFilesToProcess") || 1000;
    let processedCount = 0;

    for (const folder of workspaceFolders) {
      if (processedCount >= maxFiles) {
        break;
      }
      const files = await vscode.workspace.findFiles(
        new vscode.RelativePattern(folder, JS_TS_FILE_GLOB),
        "**/node_modules/**",
        maxFiles - processedCount
      );

      for (const file of files) {
        try {
          const document = await vscode.workspace.openTextDocument(file);
          const results = await this.validateDocument(document);
          if (results.length > 0) {
            allImports.set(file.fsPath, results);
          }
        } catch (error) {
          console.error(`Error processing file ${file.fsPath}:`, error);
        }
        processedCount++;
      }
    }

    return allImports;
  }

  clearCaches(): void {
    this.documentImportsCache.clear();
    this.inFlightValidations.clear();
    this.packageResolutionCache.clear();
  }
}
