import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import type { PackageInfo } from "./importValidator";
import { extractTsConfigPathAliases } from "./importParser";
import { RegistryClient } from "./core/registryClient";

export { encodeRegistryPackageName } from "./core/registryClient";

interface ProjectPackageJson {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

interface CacheEntry {
  info: PackageInfo | null;
  timestamp: number;
}

/** Bumped whenever PackageInfo's shape or cache keying changes so stale entries are dropped. */
const CACHE_STORAGE_KEY = "npmPackageInfoCache.v4";
const LEGACY_CACHE_STORAGE_KEYS = ["npmPackageInfoCache", "npmPackageInfoCache.v2", "npmPackageInfoCache.v3"];
/** Transient failures (offline, timeouts) are only remembered briefly. */
const FAILURE_CACHE_MS = 5 * 60 * 1000;

export class PackageInfoProvider {
  private packageInfoCache: Map<string, CacheEntry> = new Map();
  private failureCache: Map<string, number> = new Map();
  private inFlight: Map<string, Promise<PackageInfo | null>> = new Map();
  /** package name -> declared version range */
  private projectPackages: Map<string, string> = new Map();
  private pathAliases: string[] = [];
  private workspaceRoots: string[] = [];
  private projectPackagesReady: Promise<void> = Promise.resolve();
  private readonly watchers: vscode.FileSystemWatcher[] = [];
  private readonly registry = new RegistryClient({ userAgent: "npm-import-validator-vscode-extension" });

  constructor(private storage: vscode.Memento) {
    const cachedData = this.storage.get<Record<string, CacheEntry>>(CACHE_STORAGE_KEY);
    if (cachedData) {
      this.packageInfoCache = new Map(Object.entries(cachedData));
    }
    for (const legacyKey of LEGACY_CACHE_STORAGE_KEYS) {
      if (this.storage.get(legacyKey) !== undefined) {
        void this.storage.update(legacyKey, undefined);
      }
    }

    this.projectPackagesReady = this.loadProjectPackages();
    this.watchProjectFiles();
  }

  // ---------------------------------------------------------------------------
  // Project discovery (package.json dependencies, tsconfig/jsconfig path aliases)
  // ---------------------------------------------------------------------------

  /** Resolves once the initial (or latest) package.json / tsconfig scan has finished. */
  ensureProjectPackagesLoaded(): Promise<void> {
    return this.projectPackagesReady;
  }

  /** Alias of {@link ensureProjectPackagesLoaded}. */
  ensureLoaded(): Promise<void> {
    return this.ensureProjectPackagesLoaded();
  }

  getProjectPackages(): string[] {
    return Array.from(this.projectPackages.keys());
  }

  /** `compilerOptions.paths` keys from every tsconfig/jsconfig in the workspace. */
  getPathAliases(): string[] {
    return [...this.pathAliases];
  }

  isPackageInProject(packageName: string): boolean {
    return this.projectPackages.has(packageName);
  }

  getInstalledVersion(packageName: string): string | undefined {
    return this.projectPackages.get(packageName);
  }

  /** Exact version installed in a workspace-root `node_modules`, if any. */
  getResolvedVersion(packageName: string): string | undefined {
    for (const root of this.workspaceRoots) {
      try {
        const manifestPath = path.join(root, "node_modules", ...packageName.split("/"), "package.json");
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { version?: string };
        if (typeof manifest.version === "string") {
          return manifest.version;
        }
      } catch {
        // not installed under this root
      }
    }
    return undefined;
  }

  private watchProjectFiles(): void {
    const reload = () => {
      this.projectPackagesReady = this.loadProjectPackages();
    };
    for (const pattern of ["**/package.json", "**/{tsconfig,jsconfig}*.json"]) {
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      watcher.onDidChange(reload);
      watcher.onDidCreate(reload);
      watcher.onDidDelete(reload);
      this.watchers.push(watcher);
    }
  }

  private async loadProjectPackages(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders;
    const packages = new Map<string, string>();
    const aliases = new Set<string>();
    this.workspaceRoots = folders ? folders.map((f) => f.uri.fsPath) : [];

    if (!folders) {
      this.projectPackages = packages;
      this.pathAliases = [];
      return;
    }

    try {
      const [packageJsonFiles, tsconfigFiles] = await Promise.all([
        vscode.workspace.findFiles("**/package.json", "**/node_modules/**"),
        vscode.workspace.findFiles("**/{tsconfig,jsconfig}*.json", "**/node_modules/**"),
      ]);

      await Promise.all(
        packageJsonFiles.map(async (fileUri) => {
          try {
            const packageJson = JSON.parse(await fs.promises.readFile(fileUri.fsPath, "utf8")) as ProjectPackageJson;
            for (const deps of [
              packageJson.dependencies,
              packageJson.devDependencies,
              packageJson.peerDependencies,
              packageJson.optionalDependencies,
            ]) {
              for (const [name, version] of Object.entries(deps ?? {})) {
                packages.set(name, String(version));
              }
            }
            // Monorepo/workspace packages are importable by name but are not on npm.
            if (packageJson.name && !packages.has(packageJson.name)) {
              packages.set(packageJson.name, "workspace");
            }
          } catch (error) {
            console.error(`Error loading package.json from ${fileUri.fsPath}:`, error);
          }
        })
      );

      await Promise.all(
        tsconfigFiles.map(async (fileUri) => {
          try {
            for (const alias of extractTsConfigPathAliases(await fs.promises.readFile(fileUri.fsPath, "utf8"))) {
              aliases.add(alias);
            }
          } catch (error) {
            console.error(`Error loading path aliases from ${fileUri.fsPath}:`, error);
          }
        })
      );
    } catch (error) {
      console.error("Error discovering project packages:", error);
    }

    this.projectPackages = packages;
    this.pathAliases = Array.from(aliases);
  }

  // ---------------------------------------------------------------------------
  // Registry metadata
  // ---------------------------------------------------------------------------

  /** Version-scoped cache key so upgrading a package in node_modules refreshes its OSV advisories. */
  private getCacheKey(packageName: string): string {
    return `${packageName}@${this.getResolvedVersion(packageName) ?? "latest"}`;
  }

  async getPackageInfo(packageName: string): Promise<PackageInfo | null> {
    const cacheTimeout =
      vscode.workspace.getConfiguration("npmImportValidator").get<number>("cacheTimeout") || 86400;
    const now = Date.now();
    const cacheKey = this.getCacheKey(packageName);

    const cached = this.packageInfoCache.get(cacheKey);
    if (cached && now - cached.timestamp < cacheTimeout * 1000) {
      return this.withProjectState(cached.info, packageName);
    }

    const failedAt = this.failureCache.get(cacheKey);
    if (failedAt !== undefined && now - failedAt < FAILURE_CACHE_MS) {
      return this.minimalProjectInfo(packageName);
    }

    const pending = this.inFlight.get(cacheKey);
    if (pending) {
      return pending;
    }

    const request = this.resolvePackageInfo(packageName, cacheKey).finally(() => {
      this.inFlight.delete(cacheKey);
    });
    this.inFlight.set(cacheKey, request);
    return request;
  }

  private async resolvePackageInfo(packageName: string, cacheKey: string): Promise<PackageInfo | null> {
    try {
      const info = await this.fetchPackageInfoFromNpm(packageName);
      this.packageInfoCache.set(cacheKey, { info, timestamp: Date.now() });
      this.failureCache.delete(cacheKey);
      this.saveCache();
      return this.withProjectState(info, packageName);
    } catch (error) {
      console.error(`Error fetching package info for ${packageName}:`, error);
      // Don't persist transient failures; retry after FAILURE_CACHE_MS.
      this.failureCache.set(cacheKey, Date.now());
      return this.minimalProjectInfo(packageName);
    }
  }

  /** `isInProject` can change after caching (package.json edits), so it is applied on read. */
  private withProjectState(info: PackageInfo | null, packageName: string): PackageInfo | null {
    if (!info) {
      return null;
    }
    return { ...info, isInProject: this.isPackageInProject(packageName) };
  }

  private minimalProjectInfo(packageName: string): PackageInfo | null {
    const installedVersion = this.getInstalledVersion(packageName);
    if (!installedVersion) {
      return null;
    }
    return {
      name: packageName,
      version: this.getResolvedVersion(packageName) ?? installedVersion,
      description: "Package found in project dependencies (registry unavailable)",
      homepage: "",
      repository: "",
      license: "Unknown",
      author: "",
      keywords: [],
      downloads: 0,
      isInProject: true,
      source: "project",
    };
  }

  /**
   * Fetches registry + trust metadata. Returns `null` when the package does not exist
   * (HTTP 404); throws on network errors after retries.
   */
  private fetchPackageInfoFromNpm(packageName: string): Promise<PackageInfo | null> {
    return this.registry.fetchPackage(packageName, {
      isInProject: this.isPackageInProject(packageName),
      advisoryVersion: this.getResolvedVersion(packageName),
      checkOsv: vscode.workspace.getConfiguration("npmImportValidator").get<boolean>("checkOsvVulnerabilities", true),
    });
  }

  // ---------------------------------------------------------------------------
  // Cache & lifecycle
  // ---------------------------------------------------------------------------

  private saveCache(): void {
    void this.storage.update(CACHE_STORAGE_KEY, Object.fromEntries(this.packageInfoCache));
  }

  clearCache(): void {
    this.packageInfoCache.clear();
    this.failureCache.clear();
    this.registry.osv.clearCache();
    void this.storage.update(CACHE_STORAGE_KEY, {});
  }

  dispose(): void {
    for (const watcher of this.watchers) {
      watcher.dispose();
    }
    this.watchers.length = 0;
  }
}
