import * as vscode from "vscode";
import * as path from "path";
import { ImportValidator } from "./importValidator";
import {
  DiagnosticsManager,
  type ExtendedImportResult,
  getSuspiciousSecurityFindings,
  getNpmPackageUrl,
  getSocketPackageUrl,
} from "./diagnosticsManager";
import { StatusBarManager } from "./statusBarManager";
import { CommandManager } from "./commandManager";
import { PackageInfoProvider } from "./packageInfoProvider";
import { ImportsTreeDataProvider } from "./importsTreeDataProvider";
import { CodeLensProvider } from "./codeLensProvider";
import { CodeActionsProvider } from "./codeActionsProvider";
import { HoverProvider } from "./hoverProvider";
import { FileProcessor } from "./fileProcessor";
import { ensureActivation } from "./activation";
import { StatisticsTreeDataProvider } from "./statisticsTreeDataProvider";
import { SettingsTreeDataProvider } from "./settingsTreeDataProvider";
import {
  ensureAgentCli,
  maybeSuggestAgentProtection,
  registerMcpServerProvider,
  removeAgentProtection,
  setupAgentProtection,
} from "./agentSetup";

interface ExtendedStats {
  totalFiles: number;
  processedFiles: number;
  skippedFiles: number;
  totalImports: number;
  validImports: number;
  invalidImports: number;
  projectImports: number;
  frameworkImports: number;
  processingTime: number;
  securityWarnings?: number;
  suspiciousImports?: number;
}

const SUPPORTED_CODE_SELECTORS: vscode.DocumentSelector = [
  { language: "javascript" },
  { language: "javascriptreact" },
  { language: "typescript" },
  { language: "typescriptreact" },
  { language: "json", pattern: "**/package.json" },
];

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  console.log("NPM Import Validator is now active");

  const activationSuccessful = await ensureActivation();
  if (!activationSuccessful) {
    vscode.window.showErrorMessage(
      "NPM Import Validator could not be fully activated. Some features may not work."
    );
  }

  // Create instances of managers and providers
  const packageInfoProvider = new PackageInfoProvider(context.globalState);
  const validator = new ImportValidator(packageInfoProvider);
  const diagnosticsManager = new DiagnosticsManager();
  const statusBarManager = new StatusBarManager();
  const commandManager = new CommandManager(
    validator,
    diagnosticsManager,
    packageInfoProvider
  );
  const fileProcessor = new FileProcessor(
    validator,
    diagnosticsManager,
    statusBarManager,
    context
  );
  const importsTreeDataProvider = new ImportsTreeDataProvider(
    validator,
    fileProcessor
  );
  const statisticsTreeDataProvider = new StatisticsTreeDataProvider(
    fileProcessor
  );
  const settingsTreeDataProvider = new SettingsTreeDataProvider();
  const codeLensProvider = new CodeLensProvider(validator, packageInfoProvider);
  const codeActionsProvider = new CodeActionsProvider(diagnosticsManager);
  const hoverProvider = new HoverProvider(validator);

  // Debounce timers for live typing validation
  const debounceTimers = new Map<string, NodeJS.Timeout>();

  const updateDocumentStatusSummary = async (
    document: vscode.TextDocument
  ): Promise<void> => {
    const results = (await validator.validateDocument(
      document
    )) as ExtendedImportResult[];
    const external = results.filter((r) => !r.isBuiltin);
    const suspiciousCount = external.filter(
      (r) => getSuspiciousSecurityFindings(r).length > 0
    ).length;
    const invalidCount = external.filter(
      (r) => !r.existsOnNpm && !r.isInProject
    ).length;
    statusBarManager.setValidationSummary(invalidCount, suspiciousCount);
  };

  const validateAndRefreshDocument = async (
    document: vscode.TextDocument
  ): Promise<void> => {
    if (isPackageJsonDocument(document)) {
      // Directly validate package.json even if FileProcessor skips non-JS/TS extensions
      statusBarManager.setValidating();
      try {
        const results = await validator.validateDocument(document);
        diagnosticsManager.updateDiagnostics(document, results);
        await updateDocumentStatusSummary(document);
      } catch (err) {
        console.error("Error validating package.json:", err);
        statusBarManager.setError();
      }
    } else if (fileProcessor.shouldProcessFile(document.uri.fsPath)) {
      await fileProcessor.processFile(document);
      await updateDocumentStatusSummary(document);
    }
    importsTreeDataProvider.refresh();
    statisticsTreeDataProvider.refresh();
    codeLensProvider.refresh();
  };

  // Register tree views
  const importsTreeView = vscode.window.createTreeView("npmImports", {
    treeDataProvider: importsTreeDataProvider,
    showCollapseAll: true,
  });

  const statisticsTreeView = vscode.window.createTreeView("npmStatistics", {
    treeDataProvider: statisticsTreeDataProvider,
    showCollapseAll: true,
  });

  const settingsTreeView = vscode.window.createTreeView("npmSettings", {
    treeDataProvider: settingsTreeDataProvider,
    showCollapseAll: true,
  });

  context.subscriptions.push(
    diagnosticsManager,
    importsTreeView,
    statisticsTreeView,
    settingsTreeView
  );

  importsTreeDataProvider.refresh();
  statisticsTreeDataProvider.refresh();
  settingsTreeDataProvider.refresh();

  // Register language providers: CodeLens, CodeActions (Quick Fixes), and Hover
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider(
      [
        { language: "javascript" },
        { language: "javascriptreact" },
        { language: "typescript" },
        { language: "typescriptreact" },
      ],
      codeLensProvider
    ),
    vscode.languages.registerCodeActionsProvider(
      SUPPORTED_CODE_SELECTORS,
      codeActionsProvider,
      {
        providedCodeActionKinds: CodeActionsProvider.providedCodeActionKinds,
      }
    ),
    vscode.languages.registerHoverProvider(
      SUPPORTED_CODE_SELECTORS,
      hoverProvider
    )
  );

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "npm-import-validator.validateImports",
      async () => {
        const editor = vscode.window.activeTextEditor;
        if (editor && isValidFileType(editor.document)) {
          await validateAndRefreshDocument(editor.document);
        } else {
          vscode.window.showInformationMessage(
            "No active JavaScript, TypeScript, or package.json file to validate."
          );
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "npm-import-validator.validateWorkspace",
      async () => {
        const stats = (await fileProcessor.processWorkspace(
          true
        )) as ExtendedStats;
        const secWarnings =
          stats.securityWarnings ?? stats.suspiciousImports ?? 0;
        const secSuffix =
          secWarnings > 0 ? `, ${secWarnings} security warnings` : "";
        vscode.window.showInformationMessage(
          `Validation complete: ${stats.processedFiles} files processed, ` +
            `${stats.totalImports} imports found, ${stats.invalidImports} invalid imports` +
            `${secSuffix}, ${stats.projectImports} project imports.`
        );
        importsTreeDataProvider.refresh();
        statisticsTreeDataProvider.refresh();
        codeLensProvider.refresh();
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "npm-import-validator.cancelValidation",
      () => {
        fileProcessor.cancelProcessing();
        vscode.window.showInformationMessage("Import validation cancelled.");
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("npm-import-validator.clearCache", () => {
      validator.clearCaches();
      packageInfoProvider.clearCache();
      fileProcessor.clearCaches();
      codeLensProvider.refresh();
      importsTreeDataProvider.refresh();
      statisticsTreeDataProvider.refresh();
      vscode.window.showInformationMessage(
        "NPM Import Validator cache cleared."
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "npm-import-validator.showPackageInfo",
      async (
        packageNameArg?: string | { importResult?: { importName?: string } }
      ) => {
        // Tree-view inline actions pass the tree item, not a package name.
        const packageName =
          typeof packageNameArg === "string"
            ? packageNameArg
            : packageNameArg?.importResult?.importName;
        await commandManager.showPackageInfo(packageName);
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "npm-import-validator.openNpmPage",
      async (packageNameArg?: string | { importResult?: { importName?: string } }) => {
        let packageName =
          typeof packageNameArg === "string"
            ? packageNameArg
            : packageNameArg?.importResult?.importName;

        if (!packageName) {
          const resolved =
            await commandManager.resolvePackageNameFromEditorOrPrompt(
              "Select a package to open on npmjs.com"
            );
          packageName = resolved.packageName;
        }

        if (packageName) {
          await vscode.env.openExternal(
            vscode.Uri.parse(getNpmPackageUrl(packageName))
          );
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "npm-import-validator.openSocketPage",
      async (packageNameArg?: string | { importResult?: { importName?: string } }) => {
        let packageName =
          typeof packageNameArg === "string"
            ? packageNameArg
            : packageNameArg?.importResult?.importName;

        if (!packageName) {
          const resolved =
            await commandManager.resolvePackageNameFromEditorOrPrompt(
              "Select a package to inspect on Socket.dev"
            );
          packageName = resolved.packageName;
        }

        if (packageName) {
          await vscode.env.openExternal(
            vscode.Uri.parse(getSocketPackageUrl(packageName))
          );
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "npm-import-validator.trustPackage",
      async (
        packageNameArg?: string | { importResult?: { importName?: string } },
        documentUri?: vscode.Uri
      ) => {
        let packageName =
          typeof packageNameArg === "string"
            ? packageNameArg
            : packageNameArg?.importResult?.importName;
        if (!packageName) {
          const resolved =
            await commandManager.resolvePackageNameFromEditorOrPrompt(
              "Select a package to trust in NPM Import Validator"
            );
          packageName = resolved.packageName;
        }
        if (!packageName) {
          return;
        }

        const config = vscode.workspace.getConfiguration("npmImportValidator");
        const existingTrusted = config.get<string[]>("trustedPackages") || [];
        if (!existingTrusted.includes(packageName)) {
          const updated = [...existingTrusted, packageName];
          const target =
            vscode.workspace.workspaceFolders &&
            vscode.workspace.workspaceFolders.length > 0
              ? vscode.ConfigurationTarget.Workspace
              : vscode.ConfigurationTarget.Global;
          await config.update("trustedPackages", updated, target);
        }

        validator.clearCaches();
        fileProcessor.clearCaches();

        if (documentUri) {
          const targetDoc = vscode.workspace.textDocuments.find(
            (d) => d.uri.toString() === documentUri.toString()
          );
          if (targetDoc && isValidFileType(targetDoc)) {
            await validateAndRefreshDocument(targetDoc);
          }
        } else if (
          vscode.window.activeTextEditor &&
          isValidFileType(vscode.window.activeTextEditor.document)
        ) {
          await validateAndRefreshDocument(
            vscode.window.activeTextEditor.document
          );
        }

        settingsTreeDataProvider.refresh();
        codeLensProvider.refresh();
        vscode.window.showInformationMessage(
          `Trusted '${packageName}' in NPM Import Validator.`
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "npm-import-validator.showAllImports",
      async () => {
        await vscode.commands.executeCommand(
          "workbench.view.extension.npm-import-validator"
        );
        importsTreeDataProvider.refresh();
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "npm-import-validator.showStats",
      async () => {
        const stats = fileProcessor.getStats() as ExtendedStats;
        const securityWarnings =
          stats.securityWarnings ?? stats.suspiciousImports ?? 0;
        const progressPercent = Math.min(
          100,
          Math.max(
            0,
            (stats.processedFiles / Math.max(stats.totalFiles, 1)) * 100
          )
        );

        const panel = vscode.window.createWebviewPanel(
          "npmImportStats",
          "NPM Import Validator Stats",
          vscode.ViewColumn.One,
          { enableScripts: false }
        );

        panel.webview.html = `<!DOCTYPE html>
        <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>NPM Import Validator Stats</title>
          <style>
            body {
              font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, 'Open Sans', 'Helvetica Neue', sans-serif;
              padding: 20px;
              color: var(--vscode-foreground);
              background-color: var(--vscode-editor-background);
            }
            .stat-card {
              background-color: var(--vscode-editor-inactiveSelectionBackground);
              border-radius: 5px;
              padding: 15px;
              margin-bottom: 15px;
            }
            .stat-card-alert {
              border-left: 4px solid #f85149;
            }
            .stat-title {
              font-size: 14px;
              color: var(--vscode-descriptionForeground);
              margin-bottom: 5px;
            }
            .stat-value {
              font-size: 24px;
              font-weight: bold;
            }
            .grid {
              display: grid;
              grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
              gap: 15px;
            }
            .progress-container {
              margin-top: 20px;
              background-color: var(--vscode-editor-inactiveSelectionBackground);
              border-radius: 10px;
              height: 10px;
              overflow: hidden;
            }
            .progress-bar {
              height: 100%;
              background-color: var(--vscode-progressBar-background);
              width: ${progressPercent}%;
            }
            h1 {
              margin-bottom: 20px;
            }
            .time {
              font-size: 12px;
              color: var(--vscode-descriptionForeground);
              margin-top: 5px;
            }
            .section {
              margin-bottom: 30px;
            }
            .section-title {
              font-size: 18px;
              font-weight: bold;
              margin-bottom: 15px;
              color: var(--vscode-descriptionForeground);
            }
          </style>
        </head>
        <body>
          <h1>NPM Import Validator Statistics</h1>

          <div class="section">
            <div class="section-title">FILE STATISTICS</div>
            <div class="grid">
              <div class="stat-card">
                <div class="stat-title">Total Files</div>
                <div class="stat-value">${stats.totalFiles}</div>
              </div>
              <div class="stat-card">
                <div class="stat-title">Processed Files</div>
                <div class="stat-value">${stats.processedFiles}</div>
              </div>
              <div class="stat-card">
                <div class="stat-title">Skipped Files</div>
                <div class="stat-value">${stats.skippedFiles}</div>
              </div>
            </div>
          </div>

          <div class="section">
            <div class="section-title">IMPORT &amp; SECURITY STATISTICS</div>
            <div class="grid">
              <div class="stat-card">
                <div class="stat-title">Total Imports</div>
                <div class="stat-value">${stats.totalImports}</div>
              </div>
              <div class="stat-card">
                <div class="stat-title">Valid Imports</div>
                <div class="stat-value">${stats.validImports}</div>
              </div>
              <div class="stat-card">
                <div class="stat-title">Invalid Imports</div>
                <div class="stat-value">${stats.invalidImports}</div>
              </div>
              <div class="stat-card ${
                securityWarnings > 0 ? "stat-card-alert" : ""
              }">
                <div class="stat-title">Security Warnings</div>
                <div class="stat-value">${securityWarnings}</div>
              </div>
              <div class="stat-card">
                <div class="stat-title">Project Imports</div>
                <div class="stat-value">${stats.projectImports}</div>
              </div>
              <div class="stat-card">
                <div class="stat-title">Framework Imports</div>
                <div class="stat-value">${stats.frameworkImports}</div>
              </div>
            </div>
          </div>

          <div class="section">
            <div class="section-title">PROCESSING PROGRESS</div>
            <div class="stat-card">
              <div class="stat-title">Processing Progress</div>
              <div class="progress-container">
                <div class="progress-bar"></div>
              </div>
              <div class="time">Processing time: ${Math.round(
                stats.processingTime
              )}ms</div>
            </div>
          </div>
        </body>
        </html>`;
      }
    )
  );

  // Register status bar item
  context.subscriptions.push(statusBarManager.getStatusBarItem());

  // Event listeners: save, open, debounced text change, config change, close
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((document) => {
      const validateOnSave = vscode.workspace
        .getConfiguration("npmImportValidator")
        .get<boolean>("validateOnSave", true);
      if (validateOnSave && isValidFileType(document)) {
        void validateAndRefreshDocument(document);
      }
    }),
    vscode.workspace.onDidOpenTextDocument((document) => {
      const validateOnOpen = vscode.workspace
        .getConfiguration("npmImportValidator")
        .get<boolean>("validateOnOpen", true);
      if (validateOnOpen && isValidFileType(document)) {
        void validateAndRefreshDocument(document);
      }
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      const document = event.document;
      if (event.contentChanges.length === 0 || !isValidFileType(document)) {
        return;
      }
      const validateOnType = vscode.workspace
        .getConfiguration("npmImportValidator")
        .get<boolean>("validateOnType", true);
      if (!validateOnType) {
        return;
      }

      const key = document.uri.toString();
      const existing = debounceTimers.get(key);
      if (existing) {
        clearTimeout(existing);
      }
      const timer = setTimeout(() => {
        debounceTimers.delete(key);
        void validateAndRefreshDocument(document);
      }, 500);
      debounceTimers.set(key, timer);
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      const key = document.uri.toString();
      const existing = debounceTimers.get(key);
      if (existing) {
        clearTimeout(existing);
        debounceTimers.delete(key);
      }
      diagnosticsManager.clearDiagnostics(document);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("npmImportValidator")) {
        validator.clearCaches();
        fileProcessor.clearCaches();
        settingsTreeDataProvider.refresh();
        codeLensProvider.refresh();

        const editor = vscode.window.activeTextEditor;
        if (editor && isValidFileType(editor.document)) {
          void validateAndRefreshDocument(editor.document);
        } else {
          importsTreeDataProvider.refresh();
          statisticsTreeDataProvider.refresh();
        }
      }
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor && isValidFileType(editor.document)) {
        importsTreeDataProvider.refresh();
        statisticsTreeDataProvider.refresh();
      }
    })
  );

  // AI agent protection: commands, MCP server for VS Code agents, CLI refresh
  context.subscriptions.push(
    vscode.commands.registerCommand("npm-import-validator.setupAgentProtection", (ids?: unknown) =>
      setupAgentProtection(context, ids)
    ),
    vscode.commands.registerCommand("npm-import-validator.removeAgentProtection", (options?: unknown) =>
      removeAgentProtection(options)
    )
  );
  registerMcpServerProvider(context);
  try {
    // Keep an existing ~/.npm-import-validator/cli.js in step with this version.
    ensureAgentCli(context, false);
  } catch (error) {
    console.error("Could not refresh the npm-import-validator agent CLI:", error);
  }
  setTimeout(() => void maybeSuggestAgentProtection(context), 5000);

  // Validate the current file if one is open on activation
  if (
    vscode.window.activeTextEditor &&
    isValidFileType(vscode.window.activeTextEditor.document)
  ) {
    void validateAndRefreshDocument(vscode.window.activeTextEditor.document);
  }

  // Register disposable for cleanup
  context.subscriptions.push({
    dispose: () => {
      for (const timer of debounceTimers.values()) {
        clearTimeout(timer);
      }
      debounceTimers.clear();
      if (packageInfoProvider.dispose) {
        packageInfoProvider.dispose();
      }
    },
  });
}

function isPackageJsonDocument(document: vscode.TextDocument): boolean {
  return (
    document.languageId === "json" &&
    path.basename(document.uri.fsPath) === "package.json"
  );
}

function isValidFileType(document: vscode.TextDocument): boolean {
  // Skip read-only views such as git diffs (`git:`), output panes and remote VFS.
  if (document.uri.scheme !== "file" && document.uri.scheme !== "untitled") {
    return false;
  }
  if (
    [
      "javascript",
      "javascriptreact",
      "typescript",
      "typescriptreact",
    ].includes(document.languageId)
  ) {
    return true;
  }
  return isPackageJsonDocument(document);
}

export function deactivate(): void {
  console.log("NPM Import Validator is now deactivated");
}
