/**
 * Project discovery for the CLI / MCP server / agent hooks (outside VS Code).
 * Pure Node: walks up from a directory collecting package.json dependencies,
 * workspace package names and `npmImportValidator.trustedPackages`.
 */
import * as fs from "fs";
import * as path from "path";
import { stripJsonCommentsAndTrailingCommas } from "../importParser";

export interface ProjectContext {
  /** Nearest directory containing a package.json, if any. */
  root?: string;
  /** Directories searched, nearest first (stops at the repository root). */
  directories: string[];
  /** Declared dependencies plus workspace package names. */
  dependencies: Set<string>;
  trustedPackages: string[];
}

interface PackageJson {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

const TRUSTED_ENV = "NPM_IMPORT_VALIDATOR_TRUSTED";
const MAX_LEVELS = 25;

function readJson<T>(file: string, jsonc = false): T | undefined {
  try {
    const text = fs.readFileSync(file, "utf8");
    return JSON.parse(jsonc ? stripJsonCommentsAndTrailingCommas(text) : text) as T;
  } catch {
    return undefined;
  }
}

/** Collects project context from `cwd` upwards, stopping at the git root. */
export function loadProjectContext(cwd: string, env: NodeJS.ProcessEnv = process.env): ProjectContext {
  const context: ProjectContext = { directories: [], dependencies: new Set(), trustedPackages: [] };
  const trusted = new Set<string>(
    (env[TRUSTED_ENV] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );

  let dir = path.resolve(cwd);
  for (let level = 0; level < MAX_LEVELS; level++) {
    context.directories.push(dir);

    const pkg = readJson<PackageJson>(path.join(dir, "package.json"));
    if (pkg) {
      context.root ??= dir;
      for (const deps of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies, pkg.optionalDependencies]) {
        for (const name of Object.keys(deps ?? {})) {
          context.dependencies.add(name);
        }
      }
      if (pkg.name) {
        context.dependencies.add(pkg.name);
      }
    }

    const settings = readJson<Record<string, unknown>>(path.join(dir, ".vscode", "settings.json"), true);
    const fromSettings = settings?.["npmImportValidator.trustedPackages"];
    if (Array.isArray(fromSettings)) {
      for (const name of fromSettings) {
        if (typeof name === "string") {
          trusted.add(name);
        }
      }
    }

    const parent = path.dirname(dir);
    if (fs.existsSync(path.join(dir, ".git")) || parent === dir) {
      break;
    }
    dir = parent;
  }

  context.trustedPackages = Array.from(trusted);
  return context;
}

/** Exact version installed in the nearest `node_modules`, if any. */
export function resolveInstalledVersion(context: ProjectContext, packageName: string): string | undefined {
  for (const dir of context.directories) {
    const manifest = readJson<{ version?: string }>(
      path.join(dir, "node_modules", ...packageName.split("/"), "package.json")
    );
    if (typeof manifest?.version === "string") {
      return manifest.version;
    }
  }
  return undefined;
}
