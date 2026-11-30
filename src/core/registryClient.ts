/**
 * npm registry + OSV metadata client. Pure TypeScript (no `vscode`), shared by the
 * VS Code extension and the CLI / MCP server used by AI coding agents.
 */
import { OsvClient, type OsvAdvisory } from "../osvClient";

/** Registry metadata and supply-chain trust signals for one package. */
export interface PackageMetadata {
  name: string;
  version: string;
  description: string;
  homepage: string;
  repository: string;
  license: string;
  author: string;
  keywords: string[];
  /** Downloads over the last month. */
  downloads: number;
  isInProject?: boolean;
  /** `project` = synthesized from package.json because the registry was unreachable. */
  source?: "registry" | "project";
  createdAt?: string;
  modifiedAt?: string;
  deprecated?: string;
  hasInstallScripts?: boolean;
  maintainersCount?: number;
  hasRepository?: boolean;
  advisories?: OsvAdvisory[];
}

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

interface NpmPackument {
  time?: { created?: string; modified?: string };
  maintainers?: unknown[];
}

export interface FetchPackageOptions {
  /** Declared in the project's package.json (skips the large packument download). */
  isInProject?: boolean;
  /** Version to check advisories for (installed version); defaults to latest. */
  advisoryVersion?: string;
  /** Query OSV.dev for advisories (default true). */
  checkOsv?: boolean;
}

export interface RegistryClientOptions {
  fetchImpl?: typeof fetch;
  osvClient?: OsvClient;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  userAgent?: string;
}

const REGISTRY_URL = "https://registry.npmjs.org";
const DOWNLOADS_URL = "https://api.npmjs.org/downloads/point/last-month";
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
export function encodePackagePath(packageName: string): string {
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

export class RegistryHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class RegistryClient {
  private readonly fetchImpl: typeof fetch;
  private readonly osvClient: OsvClient;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly userAgent: string;

  constructor(options: RegistryClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.osvClient = options.osvClient ?? new OsvClient();
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.retries = options.retries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 1000;
    this.userAgent = options.userAgent ?? "npm-import-validator";
  }

  get osv(): OsvClient {
    return this.osvClient;
  }

  /**
   * Fetches registry + trust metadata. Returns `null` when the package does not exist
   * (HTTP 404); throws after retries on network errors.
   */
  async fetchPackage(packageName: string, options: FetchPackageOptions = {}): Promise<PackageMetadata | null> {
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.retries; attempt++) {
      try {
        const manifest = await this.fetchJson<NpmVersionManifest>(
          `${REGISTRY_URL}/${encodePackagePath(packageName)}/latest`
        );
        if (manifest === null) {
          return null;
        }

        const isInProject = options.isInProject ?? false;
        const advisoryVersion = options.advisoryVersion ?? manifest.version;
        const [downloads, advisories] = await Promise.all([
          this.fetchDownloads(packageName),
          options.checkOsv === false
            ? Promise.resolve([] as OsvAdvisory[])
            : this.osvClient.queryPackage(packageName, advisoryVersion),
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
          } catch {
            // Publish history is optional; trust checks degrade gracefully without it.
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
        if (attempt < this.retries) {
          await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * attempt));
        }
      }
    }

    throw lastError ?? new Error(`Failed to fetch package info for ${packageName}`);
  }

  private async fetchDownloads(packageName: string): Promise<number | undefined> {
    try {
      const data = await this.fetchJson<{ downloads?: number }>(`${DOWNLOADS_URL}/${encodePackagePath(packageName)}`);
      return typeof data?.downloads === "number" ? data.downloads : undefined;
    } catch {
      return undefined;
    }
  }

  /** GET JSON with timeout. Returns `null` on 404, throws on other failures. */
  private async fetchJson<T>(url: string): Promise<T | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        signal: controller.signal,
        // eslint-disable-next-line @typescript-eslint/naming-convention -- HTTP header name
        headers: { accept: "application/json", "user-agent": this.userAgent },
      });
      if (response.status === 404) {
        return null;
      }
      if (!response.ok) {
        throw new RegistryHttpError(response.status, `${url} -> ${response.status} ${response.statusText}`);
      }
      return (await response.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }
}
