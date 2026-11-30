/**
 * Minimal OSV.dev client used to surface known malicious packages (`MAL-*`) and
 * security advisories for npm packages. Pure TypeScript (no `vscode` dependency)
 * so it can be unit-tested and reused by a future CLI.
 */

export interface OsvAdvisory {
  id: string;
  summary: string;
  isMalware: boolean;
}

interface OsvVulnerability {
  id?: string;
  summary?: string;
  details?: string;
  aliases?: string[];
  database_specific?: { cwe_ids?: unknown };
}

/** CWE-506: Embedded Malicious Code (used by GitHub for pre-`MAL-*` malware advisories). */
const MALICIOUS_CODE_CWE = "CWE-506";
const MALWARE_SUMMARY_REGEX = /\bmalware\b|\bmalicious (?:package|code)\b/i;

function isMalwareVulnerability(vuln: OsvVulnerability & { id: string }): boolean {
  if (isMalwareAdvisoryId(vuln.id)) {
    return true;
  }
  if (Array.isArray(vuln.aliases) && vuln.aliases.some((alias) => isMalwareAdvisoryId(alias))) {
    return true;
  }
  const cweIds = vuln.database_specific?.cwe_ids;
  if (Array.isArray(cweIds) && cweIds.includes(MALICIOUS_CODE_CWE)) {
    return true;
  }
  return MALWARE_SUMMARY_REGEX.test(vuln.summary ?? "");
}

interface OsvQueryResponse {
  vulns?: OsvVulnerability[];
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface OsvClientOptions {
  endpoint?: string;
  timeoutMs?: number;
  cacheTtlMs?: number;
  fetchImpl?: FetchLike;
}

const DEFAULT_ENDPOINT = "https://api.osv.dev/v1/query";
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_SUMMARY_LENGTH = 200;

export function isMalwareAdvisoryId(id: string): boolean {
  return id.toUpperCase().startsWith("MAL-");
}

function summarize(vuln: OsvVulnerability): string {
  const text = (vuln.summary || vuln.details || "").replace(/\s+/g, " ").trim();
  return text.length > MAX_SUMMARY_LENGTH ? `${text.slice(0, MAX_SUMMARY_LENGTH - 1)}…` : text;
}

/**
 * Converts an OSV `/v1/query` response body into advisories.
 */
export function parseOsvResponse(body: unknown): OsvAdvisory[] {
  const vulns = (body as OsvQueryResponse | null)?.vulns;
  if (!Array.isArray(vulns)) {
    return [];
  }
  const advisories: OsvAdvisory[] = [];
  const seen = new Set<string>();
  for (const vuln of vulns) {
    if (!vuln || typeof vuln.id !== "string" || seen.has(vuln.id)) {
      continue;
    }
    seen.add(vuln.id);
    advisories.push({
      id: vuln.id,
      summary: summarize(vuln),
      isMalware: isMalwareVulnerability(vuln as OsvVulnerability & { id: string }),
    });
  }
  // Malware first so it is never truncated away by consumers.
  advisories.sort((a, b) => Number(b.isMalware) - Number(a.isMalware));
  return advisories;
}

export class OsvClient {
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly cache = new Map<string, { advisories: OsvAdvisory[]; timestamp: number }>();
  private readonly inFlight = new Map<string, Promise<OsvAdvisory[]>>();

  constructor(options: OsvClientOptions = {}) {
    this.endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.fetchImpl =
      options.fetchImpl ??
      (typeof globalThis.fetch === "function" ? (globalThis.fetch.bind(globalThis) as unknown as FetchLike) : undefined);
  }

  /**
   * Returns advisories affecting `packageName` (at `version`, when given). Querying
   * with a version avoids reporting long-fixed vulnerabilities of old releases;
   * malicious-package (`MAL-*`) entries cover every version and are always returned.
   * Never throws: network errors and timeouts yield `[]`.
   */
  async queryPackage(packageName: string, version?: string): Promise<OsvAdvisory[]> {
    const fetchImpl = this.fetchImpl;
    if (!packageName || !fetchImpl) {
      return [];
    }
    const cleanVersion = version && /^\d+\.\d+\.\d+/.test(version) ? version : undefined;
    const key = `${packageName}@${cleanVersion ?? "*"}`;

    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.timestamp < this.cacheTtlMs) {
      return cached.advisories;
    }
    const pending = this.inFlight.get(key);
    if (pending) {
      return pending;
    }

    const request = this.doQuery(fetchImpl, packageName, cleanVersion)
      .then((advisories) => {
        if (advisories !== null) {
          this.cache.set(key, { advisories, timestamp: Date.now() });
        }
        return advisories ?? [];
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, request);
    return request;
  }

  clearCache(): void {
    this.cache.clear();
  }

  /** Returns `null` on failure so failures are not cached. */
  private async doQuery(
    fetchImpl: FetchLike,
    packageName: string,
    version?: string
  ): Promise<OsvAdvisory[] | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const payload: Record<string, unknown> = { package: { name: packageName, ecosystem: "npm" } };
      if (version) {
        payload.version = version;
      }
      const response = await fetchImpl(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      return parseOsvResponse(await response.json());
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
