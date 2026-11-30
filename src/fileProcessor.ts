import * as vscode from "vscode";
import { performance } from "perf_hooks";
import * as path from "path";
import { JS_TS_FILE_GLOB, type ImportResult, type ImportValidator } from "./importValidator";
import type { DiagnosticsManager } from "./diagnosticsManager";
import type { StatusBarManager } from "./statusBarManager";

export interface ProcessingStats {
  totalFiles: number;
  processedFiles: number;
  skippedFiles: number;
  totalImports: number;
  validImports: number;
  invalidImports: number;
  projectImports: number;
  frameworkImports: number;
  processingTime: number;
  /** Imports whose security analysis is critical/high/medium. */
  suspiciousImports: number;
  /** Imports with at least one security finding (any severity). */
  securityWarnings: number;
}

type FileStats = Omit<ProcessingStats, "totalFiles" | "processedFiles" | "skippedFiles">;

const JS_TS_FILE_REGEX = /\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$/i;

function summarizeResults(results: ImportResult[], processingTime: number): FileStats {
  const external = results.filter((r) => !r.isBuiltin);
  return {
    totalImports: external.length,
    validImports: external.filter((r) => r.existsOnNpm).length,
    invalidImports: external.filter((r) => !r.existsOnNpm).length,
    projectImports: external.filter((r) => r.isInProject).length,
    frameworkImports: external.filter((r) => r.isFramework).length,
    processingTime,
    suspiciousImports: external.filter((r) => r.security?.isSuspicious).length,
    securityWarnings: external.filter((r) => (r.securityFindings?.length ?? 0) > 0).length,
  };
}

/** Converts a glob (`**`, `*`, `?`, `{a,b}`) into an anchored-anywhere RegExp source. */
export function globToRegExpSource(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        // `**/` matches zero or more directories; a trailing `**` matches anything.
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "{") {
      const close = glob.indexOf("}", i);
      if (close === -1) {
        out += "\\{";
      } else {
        const alternatives = glob
          .slice(i + 1, close)
          .split(",")
          .map((alt) => globToRegExpSource(alt));
        out += `(?:${alternatives.join("|")})`;
        i = close;
      }
    } else if ("\\^$.|+()[]}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export class FileProcessor {
  private processingQueue: Set<string> = new Set();
  /** Latest stats per file, so re-validating a file replaces (not adds to) its numbers. */
  private fileStats: Map<string, FileStats> = new Map();
  private totalFiles = 0;
  private skippedFiles = 0;
  private isProcessing = false;
  private abortController: AbortController | null = null;
  private extensionContext: vscode.ExtensionContext;
  public validator: ImportValidator; // public for the statistics provider

  constructor(
    validator: ImportValidator,
    private diagnosticsManager: DiagnosticsManager,
    private statusBarManager: StatusBarManager,
    context: vscode.ExtensionContext
  ) {
    this.validator = validator;
    this.extensionContext = context;
  }

  /**
   * Validates a single file, publishes its diagnostics with the real import ranges,
   * and updates the status bar.
   */
  async processFile(document: vscode.TextDocument): Promise<void> {
    const filePath = document.uri.fsPath;

    if (this.processingQueue.has(filePath) || !this.shouldProcessFile(filePath)) {
      return;
    }

    this.processingQueue.add(filePath);
    this.statusBarManager.setValidating();

    try {
      const startTime = performance.now();
      let results: ImportResult[];

      try {
        results = await this.validator.validateDocument(document);
      } catch (validationError) {
        console.error(`Error validating document ${filePath}:`, validationError);
        this.statusBarManager.setError();
        vscode.window.showErrorMessage(
          `Error validating imports in ${path.basename(filePath)}. See console for details.`
        );
        results = [];
      }

      this.fileStats.set(filePath, summarizeResults(results, performance.now() - startTime));
      this.diagnosticsManager.updateDiagnostics(document, results);

      const external = results.filter((r) => !r.isBuiltin);
      const invalidCount = external.filter((r) => !r.existsOnNpm && !r.isInProject).length;
      const suspiciousCount = external.filter((r) => r.security?.isSuspicious).length;
      this.statusBarManager.setValidationSummary(invalidCount, suspiciousCount);
    } catch (error) {
      console.error(`Error processing file ${filePath}:`, error);
      this.statusBarManager.setError();
      this.skippedFiles++;
    } finally {
      this.processingQueue.delete(filePath);
    }
  }

  /** Validates all JS/TS files in the workspace, in batches, with optional progress UI. */
  async processWorkspace(showProgress = true): Promise<ProcessingStats> {
    if (this.isProcessing) {
      return this.getStats();
    }

    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders) {
      return this.getStats();
    }

    this.isProcessing = true;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    this.fileStats.clear();
    this.totalFiles = 0;
    this.skippedFiles = 0;

    const config = vscode.workspace.getConfiguration("npmImportValidator");
    const maxFiles = config.get<number>("maxFilesToProcess") || 1000;
    const batchSize = config.get<number>("processingBatchSize") || 20;
    const excludePatterns = this.getExcludePatterns();

    try {
      if (showProgress) {
        return await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "NPM Import Validator",
            cancellable: true,
          },
          async (progress, token) => {
            token.onCancellationRequested(() => this.abortController?.abort());
            return this.doProcessWorkspace(workspaceFolders, maxFiles, batchSize, excludePatterns, progress, signal);
          }
        );
      }
      return await this.doProcessWorkspace(workspaceFolders, maxFiles, batchSize, excludePatterns, null, signal);
    } catch (error) {
      console.error("Error processing workspace:", error);
      this.statusBarManager.setError();
      return this.getStats();
    } finally {
      this.isProcessing = false;
      this.abortController = null;
    }
  }

  private async doProcessWorkspace(
    workspaceFolders: readonly vscode.WorkspaceFolder[],
    maxFiles: number,
    batchSize: number,
    excludePatterns: string[],
    progress: vscode.Progress<{ message?: string; increment?: number }> | null,
    signal: AbortSignal
  ): Promise<ProcessingStats> {
    const startTime = performance.now();

    const allFiles: vscode.Uri[] = [];
    for (const folder of workspaceFolders) {
      try {
        const files = await vscode.workspace.findFiles(
          new vscode.RelativePattern(folder, JS_TS_FILE_GLOB),
          `{${excludePatterns.join(",")}}`,
          maxFiles - allFiles.length
        );
        allFiles.push(...files);
        if (allFiles.length >= maxFiles) {
          break;
        }
      } catch (error) {
        console.error(`Error finding files in workspace folder ${folder.uri.fsPath}:`, error);
      }
    }

    const filesToProcess = allFiles.slice(0, maxFiles);
    this.totalFiles = filesToProcess.length;
    progress?.report({ message: `Found ${filesToProcess.length} files to process` });

    for (let i = 0; i < filesToProcess.length; i += batchSize) {
      if (signal.aborted) {
        console.log("Processing aborted by user");
        break;
      }

      const batch = filesToProcess.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (file) => {
          if (signal.aborted) {
            return;
          }
          if (!this.shouldProcessFile(file.fsPath)) {
            this.skippedFiles++;
            return;
          }
          try {
            const document = await vscode.workspace.openTextDocument(file);
            await this.processFile(document);
          } catch (error) {
            console.error(`Error processing file ${file.fsPath}:`, error);
            this.skippedFiles++;
          }
        })
      );

      if (progress) {
        const done = i + batch.length;
        progress.report({
          message: `Processed ${done} of ${filesToProcess.length} files (${Math.min(
            100,
            Math.round((done / filesToProcess.length) * 100)
          )}%)`,
          increment: (batch.length / filesToProcess.length) * 100,
        });
      }

      // Yield so the extension host stays responsive.
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const stats = this.getStats();
    stats.processingTime = performance.now() - startTime;
    this.statusBarManager.setValidationSummary(stats.invalidImports, stats.suspiciousImports);

    console.log(
      `NPM Import Validator: ${stats.processedFiles}/${stats.totalFiles} files, ${stats.totalImports} imports, ` +
        `${stats.invalidImports} invalid, ${stats.suspiciousImports} suspicious, ${Math.round(stats.processingTime)}ms`
    );
    return stats;
  }

  cancelProcessing(): void {
    this.abortController?.abort();
  }

  private getExcludePatterns(): string[] {
    const config = vscode.workspace.getConfiguration("npmImportValidator");
    const excludePatterns = config.get<string[]>("excludePatterns") || [];
    const excludeCommonFrameworks = config.get<boolean>("excludeCommonFrameworks", true);
    const excludeReactNextjs = config.get<boolean>("excludeReactNextjs", true);
    const excludeOtherExtensions = config.get<boolean>("excludeOtherExtensions", true);

    const standardExclusions = ["**/node_modules/**", "**/dist/**", "**/out/**", "**/build/**", "**/.git/**"];

    // Generated framework output only. Source folders that happen to be named
    // `react/` or `next/` must still be scanned for malicious imports.
    const frameworkExclusions = excludeCommonFrameworks
      ? ["**/.nuxt/**", "**/.svelte-kit/**", "**/.output/**", "**/.vercel/**", "**/.turbo/**", "**/coverage/**"]
      : [];
    const reactNextExclusions = excludeReactNextjs ? ["**/.next/**", "**/.expo/**"] : [];
    const otherExtensionsExclusions = excludeOtherExtensions
      ? ["**/.vscode-test/**", "**/.vscode/extensions/**"]
      : [];

    return [
      ...standardExclusions,
      ...frameworkExclusions,
      ...reactNextExclusions,
      ...otherExtensionsExclusions,
      ...(config.get<string[]>("customExcludePatterns") || []),
      ...excludePatterns,
    ];
  }

  shouldProcessFile(filePath: string): boolean {
    if (!JS_TS_FILE_REGEX.test(filePath) || this.isFileFromOtherExtension(filePath)) {
      return false;
    }
    const normalized = filePath.replace(/\\/g, "/");
    return !this.getExcludePatterns().some((pattern) => new RegExp(globToRegExpSource(pattern)).test(normalized));
  }

  private isFileFromOtherExtension(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, "/");
    if (normalized.includes(".vscode/extensions")) {
      return !filePath.startsWith(this.extensionContext.extensionPath);
    }
    return [/\/\.vscode-test\//, /\/vscode-extension\//, /\/vscode-insiders\//].some((pattern) =>
      pattern.test(normalized)
    );
  }

  getStats(): ProcessingStats {
    const stats: ProcessingStats = {
      totalFiles: this.totalFiles,
      processedFiles: this.fileStats.size,
      skippedFiles: this.skippedFiles,
      totalImports: 0,
      validImports: 0,
      invalidImports: 0,
      projectImports: 0,
      frameworkImports: 0,
      processingTime: 0,
      suspiciousImports: 0,
      securityWarnings: 0,
    };
    for (const file of this.fileStats.values()) {
      stats.totalImports += file.totalImports;
      stats.validImports += file.validImports;
      stats.invalidImports += file.invalidImports;
      stats.projectImports += file.projectImports;
      stats.frameworkImports += file.frameworkImports;
      stats.processingTime += file.processingTime;
      stats.suspiciousImports += file.suspiciousImports;
      stats.securityWarnings += file.securityWarnings;
    }
    stats.totalFiles = Math.max(stats.totalFiles, stats.processedFiles);
    return stats;
  }

  clearCaches(): void {
    this.fileStats.clear();
    this.totalFiles = 0;
    this.skippedFiles = 0;
    this.validator.clearCaches();
  }
}
