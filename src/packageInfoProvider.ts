import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import type { PackageInfo } from "./importValidator";
import { extractTsConfigPathAliases } from "./importParser";
import { OsvClient } from "./osvClient";

/** Version manifest as returned by `https://registry.npmjs.org/<pkg>/latest`. */
interface NpmVersionManifest {
  name?: string;
  version?: string;
  description?: string;
  homepage?: string;
  repository?: string | { url?: string };
  license?: string | { type?: string };
  author?: string | { name?: string };
  keywords?: string[];
  deprecated?: string;
  scripts?: Record<string, string>;
  maintainers?: unknown[];
}

/** Subset of the full packument (`https://registry.npmjs.org/<pkg>`). */
interface NpmPackument {
  name?: string;
  "dist-tags"?: { latest?: string };
  time?: { created?: string; modified?: string };
  versions?: Record<string, NpmVersionManifest>;
  maintainers?: unknown[];
}

interface NpmDownloadsData {
  downloads?: number;
}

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

const REGISTRY_URL = "https://registry.npmjs.org";
const DOWNLOADS_URL = "https://api.npmjs.org/downloads/point/last-month";
const USER_AGENT = "npm-import-validator-vscode-extension";
const REQUEST_TIMEOUT_MS = 10000;
/** Bumped whenever PackageInfo's shape changes so stale persisted entries are dropped. */
const CACHE_STORAGE_KEY = "npmPackageInfoCache.v2";
const LEGACY_CACHE_STORAGE_KEY = "npmPackageInfoCache";
/** Transient failures (offline, timeouts) are only remembered briefly. */
const FAILURE_CACHE_MS = 5 * 60 * 1000;
/**
 * Creation dates only matter for slopsquat checks on little-used packages, and the full
 * packument can be several MB for popular ones, so it is fetched only below this.
 */
const PACKUMENT_FETCH_MAX_DOWNLOADS = 50_000;

/** `@scope/name` -> `@scope%2Fname`, `name` -> `name` (registry document URLs). */
export function encodeRegistryPackageName(packageName: string): string {
  return encodeURIComponent(packageName).replace(/^%40/, "@");
}

/** `@scope/name` -> `@scope/name` with each segment URL-encoded (downloads API, `/latest`). */
function encodePackagePath(packageName: string): string {
  return packageName
    .split("/")
    .map((segment, index) =>
      index === 0 && segment.startsWith("@") ? `@${encodeURIComponent(segment.slice(1))}` : encodeURIComponent(segment)
    )
    .join("/");
}

function readString(value: string | { url?: string; name?: string; type?: string } | undefined): string {
  if (!value) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  return value.url ?? value.name ?? value.type ?? "";
}

class HttpStatusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class PackageInfoProvider {
  private packageInfoCache: Map<string, CacheEntry> = new Map();
  private failureCache: Map<string, number> = new Map();
  private inFlight: Map<string, Promise<PackageInfo | null>> = new Map();
  /** package name -> declared version range */
  private projectPackages: Map<string, string> = new Map();
  private pathAliases: string[] = [];
  private workspaceRoots: string[] = [];
  private projectPackagesReady: Promise<void> = Promise.resolve();
  private readonly fetchRetryCount = 3;
  private readonly fetchRetryDelay = 1000; // ms
  private readonly watchers: vscode.FileSystemWatcher[] = [];
  private readonly osvClient = new OsvClient();

  constructor(private storage: vscode.Memento) {
    const cachedData = this.storage.get<Record<string, CacheEntry>>(CACHE_STORAGE_KEY);
    if (cachedData) {
      this.packageInfoCache = new Map(Object.entries(cachedData));
    }
    if (this.storage.get(LEGACY_CACHE_STORAGE_KEY) !== undefined) {
      void this.storage.update(LEGACY_CACHE_STORAGE_KEY, undefined);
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

  async getPackageInfo(packageName: string): Promise<PackageInfo | null> {
    const cacheTimeout =
      vscode.workspace.getConfiguration("npmImportValidator").get<number>("cacheTimeout") || 86400;
    const now = Date.now();

    const cached = this.packageInfoCache.get(packageName);
    if (cached && now - cached.timestamp < cacheTimeout * 1000) {
      return this.withProjectState(cached.info, packageName);
    }

    const failedAt = this.failureCache.get(packageName);
    if (failedAt !== undefined && now - failedAt < FAILURE_CACHE_MS) {
      return this.minimalProjectInfo(packageName);
    }

    const pending = this.inFlight.get(packageName);
    if (pending) {
      return pending;
    }

    const request = this.resolvePackageInfo(packageName).finally(() => {
      this.inFlight.delete(packageName);
    });
    this.inFlight.set(packageName, request);
    return request;
  }

  private async resolvePackageInfo(packageName: string): Promise<PackageInfo | null> {
    try {
      const info = await this.fetchPackageInfoFromNpm(packageName);
      this.packageInfoCache.set(packageName, { info, timestamp: Date.now() });
      this.failureCache.delete(packageName);
      this.saveCache();
      return this.withProjectState(info, packageName);
    } catch (error) {
      console.error(`Error fetching package info for ${packageName}:`, error);
      // Don't persist transient failures; retry after FAILURE_CACHE_MS.
      this.failureCache.set(packageName, Date.now());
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
  private async fetchPackageInfoFromNpm(packageName: string): Promise<PackageInfo | null> {
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.fetchRetryCount; attempt++) {
      try {
        const manifest = await this.fetchJson<NpmVersionManifest>(
          `${REGISTRY_URL}/${encodePackagePath(packageName)}/latest`
        );
        if (manifest === null) {
          return null;
        }

        const isInProject = this.isPackageInProject(packageName);
        const config = vscode.workspace.getConfiguration("npmImportValidator");
        const checkOsv = config.get<boolean>("checkOsvVulnerabilities", true);
        const advisoryVersion = this.getResolvedVersion(packageName) ?? manifest.version;

        const [downloads, advisories] = await Promise.all([
          this.fetchDownloads(packageName),
          checkOsv ? this.osvClient.queryPackage(packageName, advisoryVersion) : Promise.resolve([]),
        ]);

        let createdAt: string | undefined;
        let modifiedAt: string | undefined;
        let maintainers = manifest.maintainers;
        if (!isInProject && (downloads === undefined || downloads < PACKUMENT_FETCH_MAX_DOWNLOADS)) {
          try {
            const packument = await this.fetchJson<NpmPackument>(
              `${REGISTRY_URL}/${encodeRegistryPackageName(packageName)}`
            );
            createdAt = packument?.time?.created;
            modifiedAt = packument?.time?.modified;
            maintainers = packument?.maintainers ?? maintainers;
          } catch (error) {
            console.error(`Error fetching publish history for ${packageName}:`, error);
          }
        }

        const scripts = manifest.scripts ?? {};
        const repository = readString(manifest.repository);

        return {
          name: manifest.name ?? packageName,
          version: manifest.version ?? "",
          description: manifest.description ?? "",
          homepage: manifest.homepage ?? "",
          repository,
          license: readString(manifest.license) || "Unknown",
          author: readString(manifest.author),
          keywords: Array.isArray(manifest.keywords) ? manifest.keywords : [],
          downloads: downloads ?? 0,
          isInProject,
          source: "registry",
          createdAt,
          modifiedAt,
          deprecated: typeof manifest.deprecated === "string" ? manifest.deprecated : undefined,
          hasInstallScripts: Boolean(scripts.preinstall || scripts.install || scripts.postinstall),
          maintainersCount: Array.isArray(maintainers) ? maintainers.length : undefined,
          hasRepository: repository.length > 0,
          advisories,
        };
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        console.error(
          `Error fetching package info for ${packageName} (attempt ${attempt}/${this.fetchRetryCount}):`,
          lastError.name === "AbortError" ? "timeout" : lastError
        );
        if (attempt < this.fetchRetryCount) {
          await new Promise((resolve) => setTimeout(resolve, this.fetchRetryDelay * attempt));
        }
      }
    }

    throw lastError ?? new Error(`Failed to fetch package info for ${packageName}`);
  }

  private async fetchDownloads(packageName: string): Promise<number | undefined> {
    try {
      const data = await this.fetchJson<NpmDownloadsData>(`${DOWNLOADS_URL}/${encodePackagePath(packageName)}`);
      return typeof data?.downloads === "number" ? data.downloads : undefined;
    } catch {
      return undefined;
    }
  }

  /** GET JSON with timeout. Returns `null` on 404, throws on other failures. */
  private async fetchJson<T>(url: string): Promise<T | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { accept: "application/json", "user-agent": USER_AGENT },
      });
      if (response.status === 404) {
        return null;
      }
      if (!response.ok) {
        throw new HttpStatusError(response.status, `${url} -> ${response.status} ${response.statusText}`);
      }
      return (await response.json()) as T;
    } finally {
      clearTimeout(timer);
    }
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
    this.osvClient.clearCache();
    void this.storage.update(CACHE_STORAGE_KEY, {});
  }

  dispose(): void {
    for (const watcher of this.watchers) {
      watcher.dispose();
    }
    this.watchers.length = 0;
  }
}
