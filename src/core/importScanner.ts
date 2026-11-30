/**
 * Finds the external packages imported by source files or code snippets (outside
 * VS Code), for the CLI `scan` command and the MCP `scan_imports` tool.
 */
import * as fs from "fs";
import * as path from "path";
import { extractTsConfigPathAliases, parseImports, parsePackageJsonDependencies } from "../importParser";

export interface ImportOccurrence {
  packageName: string;
  rawSpecifier: string;
  file?: string;
  /** 1-based line. */
  line: number;
}

const SOURCE_FILE = /\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$/i;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", "coverage", ".next", ".nuxt", ".svelte-kit", ".turbo", ".vercel"]);
const MAX_FILES = 5000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export function scanCode(code: string, fileName = "snippet.ts", pathAliases?: string[]): ImportOccurrence[] {
  const parsed =
    path.basename(fileName).toLowerCase() === "package.json"
      ? parsePackageJsonDependencies(code)
      : parseImports(code, { pathAliases });
  return parsed
    .filter((p) => !p.isBuiltin)
    .map((p) => ({
      packageName: p.packageName,
      rawSpecifier: p.rawSpecifier,
      line: p.specifierLocation.start.line + 1,
    }));
}

function collectFiles(target: string, files: string[]): void {
  if (files.length >= MAX_FILES) {
    return;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(target);
  } catch {
    return;
  }
  if (stat.isFile()) {
    if ((SOURCE_FILE.test(target) || path.basename(target) === "package.json") && stat.size <= MAX_FILE_BYTES) {
      files.push(target);
    }
    return;
  }
  if (!stat.isDirectory() || SKIP_DIRS.has(path.basename(target))) {
    return;
  }
  for (const entry of fs.readdirSync(target)) {
    collectFiles(path.join(target, entry), files);
  }
}

function loadPathAliases(root: string): string[] {
  const aliases: string[] = [];
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    try {
      aliases.push(...extractTsConfigPathAliases(fs.readFileSync(path.join(root, name), "utf8")));
    } catch {
      // no config
    }
  }
  return aliases;
}

/** Scans files and/or directories (recursively, skipping node_modules and build output). */
export function scanPaths(targets: string[], root = process.cwd()): { occurrences: ImportOccurrence[]; filesScanned: number } {
  const files: string[] = [];
  for (const target of targets) {
    collectFiles(path.resolve(root, target), files);
  }
  const aliases = loadPathAliases(root);
  const occurrences: ImportOccurrence[] = [];
  for (const file of files) {
    try {
      for (const occurrence of scanCode(fs.readFileSync(file, "utf8"), file, aliases)) {
        occurrences.push({ ...occurrence, file: path.relative(root, file) || file });
      }
    } catch {
      // unreadable file
    }
  }
  return { occurrences, filesScanned: files.length };
}
