import * as vscode from "vscode";
import type { ImportValidator, ImportResult } from "./importValidator";
import type { FileProcessor } from "./fileProcessor";
import {
  type ExtendedImportResult,
  getEffectiveSecurityFindings,
} from "./diagnosticsManager";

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

function getSecurityWarningsFromStats(stats: ExtendedStats): number {
  return stats.securityWarnings ?? stats.suspiciousImports ?? 0;
}

export class ImportsTreeItem extends vscode.TreeItem {
  constructor(
    public readonly label: string,
    public readonly collapsibleState: vscode.TreeItemCollapsibleState,
    public readonly importResult?: ImportResult,
    public readonly contextValue?: string,
    public readonly command?: vscode.Command
  ) {
    super(label, collapsibleState);
  }
}

export class ImportsTreeDataProvider
  implements vscode.TreeDataProvider<ImportsTreeItem>
{
  private _onDidChangeTreeData: vscode.EventEmitter<
    ImportsTreeItem | undefined | null | void
  > = new vscode.EventEmitter<ImportsTreeItem | undefined | null | void>();
  readonly onDidChangeTreeData: vscode.Event<
    ImportsTreeItem | undefined | null | void
  > = this._onDidChangeTreeData.event;

  private rootItems: ImportsTreeItem[] = [];

  constructor(
    private validator: ImportValidator,
    private fileProcessor: FileProcessor
  ) {}

  getRootItem(): ImportsTreeItem | undefined {
    return this.rootItems.length > 0 ? this.rootItems[0] : undefined;
  }

  getParent(_element: ImportsTreeItem): vscode.ProviderResult<ImportsTreeItem> {
    return null;
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: ImportsTreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: ImportsTreeItem): Promise<ImportsTreeItem[]> {
    if (!element) {
      const items: ImportsTreeItem[] = [];

      const editor = vscode.window.activeTextEditor;
      if (editor) {
        items.push(
          new ImportsTreeItem(
            "Current File",
            vscode.TreeItemCollapsibleState.Expanded,
            undefined,
            "currentFile"
          )
        );
      }

      items.push(
        new ImportsTreeItem(
          "Workspace",
          vscode.TreeItemCollapsibleState.Collapsed,
          undefined,
          "workspace"
        )
      );

      items.push(
        new ImportsTreeItem(
          "Statistics",
          vscode.TreeItemCollapsibleState.Collapsed,
          undefined,
          "stats",
          {
            command: "npm-import-validator.showStats",
            title: "Show Statistics",
            arguments: [],
          }
        )
      );

      this.rootItems = items;
      return items;
    }

    if (element.contextValue === "currentFile") {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return [];
      }

      const results = (await this.validator.validateDocument(
        editor.document
      )) as ExtendedImportResult[];

      const securityImports = results.filter(
        (r) => !r.isBuiltin && getEffectiveSecurityFindings(r).length > 0
      );
      const builtinImports = results.filter((r) => Boolean(r.isBuiltin));
      const externalResults = results.filter((r) => !r.isBuiltin);

      const validImports = externalResults.filter(
        (r) => r.existsOnNpm && !r.isFramework
      );
      const invalidImports = externalResults.filter(
        (r) => !r.existsOnNpm && !r.isFramework
      );
      const frameworkImports = externalResults.filter((r) => r.isFramework);
      const projectImports = externalResults.filter((r) => r.isInProject);

      const items: ImportsTreeItem[] = [];

      // 1. Security Warnings at top when present
      if (securityImports.length > 0) {
        const secGroup = new ImportsTreeItem(
          `Security Warnings (${securityImports.length})`,
          vscode.TreeItemCollapsibleState.Expanded,
          undefined,
          "securityWarnings"
        );
        secGroup.iconPath = new vscode.ThemeIcon(
          "shield",
          new vscode.ThemeColor("problemsErrorIcon.foreground")
        );
        secGroup.tooltip =
          "Suspicious or risky package imports detected in this file";
        items.push(secGroup);
      }

      // 2. Import Types breakdown
      if (results.length > 0) {
        const typesItem = new ImportsTreeItem(
          "Import Types",
          vscode.TreeItemCollapsibleState.Collapsed,
          undefined,
          "importTypes"
        );
        typesItem.tooltip = "Breakdown of import types in this file";
        items.push(typesItem);
      }

      // 3. Node.js Built-ins
      if (builtinImports.length > 0) {
        const builtinGroup = new ImportsTreeItem(
          `Node.js Built-ins (${builtinImports.length})`,
          vscode.TreeItemCollapsibleState.Collapsed,
          undefined,
          "builtinImports"
        );
        builtinGroup.iconPath = new vscode.ThemeIcon("server-environment");
        builtinGroup.tooltip = "Built-in Node.js / runtime module imports";
        items.push(builtinGroup);
      }

      // 4. Project Imports
      if (projectImports.length > 0) {
        items.push(
          new ImportsTreeItem(
            `Project Imports (${projectImports.length})`,
            vscode.TreeItemCollapsibleState.Collapsed,
            undefined,
            "projectImports"
          )
        );
      }

      // 5. Framework Imports
      if (frameworkImports.length > 0) {
        items.push(
          new ImportsTreeItem(
            `Framework Imports (${frameworkImports.length})`,
            vscode.TreeItemCollapsibleState.Collapsed,
            undefined,
            "frameworkImports"
          )
        );
      }

      // 6. Valid Imports
      if (validImports.length > 0) {
        items.push(
          new ImportsTreeItem(
            `Valid Imports (${validImports.length})`,
            vscode.TreeItemCollapsibleState.Collapsed,
            undefined,
            "validImports"
          )
        );
      }

      // 7. Invalid Imports
      if (invalidImports.length > 0) {
        items.push(
          new ImportsTreeItem(
            `Invalid Imports (${invalidImports.length})`,
            vscode.TreeItemCollapsibleState.Expanded,
            undefined,
            "invalidImports"
          )
        );
      }

      return items;
    }

    if (element.contextValue === "securityWarnings") {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return [];
      }

      const results = (await this.validator.validateDocument(
        editor.document
      )) as ExtendedImportResult[];
      const securityImports = results.filter(
        (r) => !r.isBuiltin && getEffectiveSecurityFindings(r).length > 0
      );

      return securityImports.map((result) => {
        const findings = getEffectiveSecurityFindings(result);
        const top = findings[0];
        const command: vscode.Command = {
          command: "npm-import-validator.showPackageInfo",
          title: "Show Package Security Info",
          arguments: [result.importName],
        };

        const item = new ImportsTreeItem(
          result.importName,
          vscode.TreeItemCollapsibleState.None,
          result as unknown as ImportResult,
          "securityImport",
          command
        );
        item.description = top.suggestedPackage
          ? `${top.kind} → ${top.suggestedPackage}`
          : `${top.kind} (${top.severity})`;
        item.tooltip = findings.map((f) => `[${f.severity}] ${f.message}`).join("\n");
        item.iconPath = new vscode.ThemeIcon(
          "shield",
          new vscode.ThemeColor(
            top.severity === "critical" || top.severity === "high"
              ? "problemsErrorIcon.foreground"
              : "problemsWarningIcon.foreground"
          )
        );
        return item;
      });
    }

    if (element.contextValue === "builtinImports") {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return [];
      }

      const results = (await this.validator.validateDocument(
        editor.document
      )) as ExtendedImportResult[];
      const builtinImports = results.filter((r) => Boolean(r.isBuiltin));

      return builtinImports.map((result) => {
        const item = new ImportsTreeItem(
          result.rawSpecifier || result.importName,
          vscode.TreeItemCollapsibleState.None,
          result as unknown as ImportResult,
          "builtinImport"
        );
        item.description = `built-in (${result.importType})`;
        item.tooltip = "Built-in Node.js / runtime module";
        item.iconPath = new vscode.ThemeIcon("server-environment");
        return item;
      });
    }

    if (element.contextValue === "projectImports") {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return [];
      }

      const results = (await this.validator.validateDocument(
        editor.document
      )) as ExtendedImportResult[];
      const projectImports = results.filter((r) => !r.isBuiltin && r.isInProject);

      return projectImports.map((result) => {
        const command = {
          command: "npm-import-validator.showPackageInfo",
          title: "Show Package Info",
          arguments: [result.importName],
        };

        const item = new ImportsTreeItem(
          result.importName,
          vscode.TreeItemCollapsibleState.None,
          result as unknown as ImportResult,
          "projectImport",
          command
        );

        item.description = `${result.packageInfo?.version || ""} (${
          result.importType
        })`;
        item.tooltip = "Package found in project dependencies";
        item.iconPath = new vscode.ThemeIcon("package");

        return item;
      });
    }

    if (element.contextValue === "frameworkImports") {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return [];
      }

      const results = (await this.validator.validateDocument(
        editor.document
      )) as ExtendedImportResult[];
      const frameworkImports = results.filter(
        (r) => !r.isBuiltin && r.isFramework
      );

      const validFrameworkImports = frameworkImports.filter(
        (r) => r.existsOnNpm
      );
      const invalidFrameworkImports = frameworkImports.filter(
        (r) => !r.existsOnNpm
      );

      const items: ImportsTreeItem[] = [];

      if (validFrameworkImports.length > 0) {
        items.push(
          new ImportsTreeItem(
            `Valid Framework (${validFrameworkImports.length})`,
            vscode.TreeItemCollapsibleState.Collapsed,
            undefined,
            "validFrameworkImports"
          )
        );
      }

      if (invalidFrameworkImports.length > 0) {
        items.push(
          new ImportsTreeItem(
            `Invalid Framework (${invalidFrameworkImports.length})`,
            vscode.TreeItemCollapsibleState.Expanded,
            undefined,
            "invalidFrameworkImports"
          )
        );
      }

      return items;
    }

    if (element.contextValue === "validFrameworkImports") {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return [];
      }

      const results = (await this.validator.validateDocument(
        editor.document
      )) as ExtendedImportResult[];
      const validFrameworkImports = results.filter(
        (r) => !r.isBuiltin && r.isFramework && r.existsOnNpm
      );

      return validFrameworkImports.map((result) => {
        const command = {
          command: "npm-import-validator.showPackageInfo",
          title: "Show Package Info",
          arguments: [result.importName],
        };

        const item = new ImportsTreeItem(
          result.importName,
          vscode.TreeItemCollapsibleState.None,
          result as unknown as ImportResult,
          "frameworkImport",
          command
        );

        item.description = `${result.packageInfo?.version || ""} (${
          result.importType
        })`;
        item.tooltip = result.packageInfo?.description || "";
        item.iconPath = new vscode.ThemeIcon("library");

        return item;
      });
    }

    if (element.contextValue === "invalidFrameworkImports") {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return [];
      }

      const results = (await this.validator.validateDocument(
        editor.document
      )) as ExtendedImportResult[];
      const invalidFrameworkImports = results.filter(
        (r) => !r.isBuiltin && r.isFramework && !r.existsOnNpm
      );

      return invalidFrameworkImports.map((result) => {
        const command = {
          command: "npm-import-validator.showPackageInfo",
          title: "Show Package Info",
          arguments: [result.importName],
        };

        const item = new ImportsTreeItem(
          result.importName,
          vscode.TreeItemCollapsibleState.None,
          result as unknown as ImportResult,
          "invalidFrameworkImport",
          command
        );

        item.description = `Not found (${result.importType})`;
        item.iconPath = new vscode.ThemeIcon("warning");
        item.tooltip =
          "Framework package not found on npm registry - may be misspelled or deprecated";

        return item;
      });
    }

    if (element.contextValue === "importTypes") {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return [];
      }

      const results = (await this.validator.validateDocument(
        editor.document
      )) as ExtendedImportResult[];

      const esImports = results.filter((r) => r.importType === "import").length;
      const requireImports = results.filter(
        (r) => r.importType === "require"
      ).length;
      const dynamicImports = results.filter(
        (r) => r.importType === "dynamic-import"
      ).length;
      const reExports = results.filter(
        (r) => r.importType === "export" || r.importType === "export-from"
      ).length;
      const pkgJsonDeps = results.filter(
        (r) => r.importType === "package-json"
      ).length;

      const typeItems: ImportsTreeItem[] = [
        new ImportsTreeItem(
          `ES6 Imports: ${esImports}`,
          vscode.TreeItemCollapsibleState.None,
          undefined,
          "importTypeCount"
        ),
        new ImportsTreeItem(
          `CommonJS Requires: ${requireImports}`,
          vscode.TreeItemCollapsibleState.None,
          undefined,
          "importTypeCount"
        ),
      ];

      if (dynamicImports > 0) {
        typeItems.push(
          new ImportsTreeItem(
            `Dynamic Imports: ${dynamicImports}`,
            vscode.TreeItemCollapsibleState.None,
            undefined,
            "importTypeCount"
          )
        );
      }
      if (reExports > 0) {
        typeItems.push(
          new ImportsTreeItem(
            `Re-exports: ${reExports}`,
            vscode.TreeItemCollapsibleState.None,
            undefined,
            "importTypeCount"
          )
        );
      }
      if (pkgJsonDeps > 0) {
        typeItems.push(
          new ImportsTreeItem(
            `package.json Dependencies: ${pkgJsonDeps}`,
            vscode.TreeItemCollapsibleState.None,
            undefined,
            "importTypeCount"
          )
        );
      }

      return typeItems;
    }

    if (element.contextValue === "validImports") {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return [];
      }

      const results = (await this.validator.validateDocument(
        editor.document
      )) as ExtendedImportResult[];
      const validImports = results.filter(
        (r) => !r.isBuiltin && r.existsOnNpm && !r.isFramework
      );

      return validImports.map((result) => {
        const command = {
          command: "npm-import-validator.showPackageInfo",
          title: "Show Package Info",
          arguments: [result.importName],
        };

        const item = new ImportsTreeItem(
          result.importName,
          vscode.TreeItemCollapsibleState.None,
          result as unknown as ImportResult,
          "import",
          command
        );

        item.description = `${result.packageInfo?.version || ""} (${
          result.importType
        })`;
        item.tooltip = result.packageInfo?.description || "";
        item.iconPath = new vscode.ThemeIcon("package");

        return item;
      });
    }

    if (element.contextValue === "invalidImports") {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        return [];
      }

      const results = (await this.validator.validateDocument(
        editor.document
      )) as ExtendedImportResult[];
      const invalidImports = results.filter(
        (r) => !r.isBuiltin && !r.existsOnNpm && !r.isFramework
      );

      return invalidImports.map((result) => {
        const command = {
          command: "npm-import-validator.showPackageInfo",
          title: "Show Package Info",
          arguments: [result.importName],
        };

        const item = new ImportsTreeItem(
          result.importName,
          vscode.TreeItemCollapsibleState.None,
          result as unknown as ImportResult,
          "invalidImport",
          command
        );

        item.description = `Not found (${result.importType})`;
        item.iconPath = new vscode.ThemeIcon("error");
        item.tooltip = "Package not found on npm registry";

        return item;
      });
    }

    if (element.contextValue === "workspace") {
      const stats = this.fileProcessor.getStats() as ExtendedStats;
      const securityWarnings = getSecurityWarningsFromStats(stats);

      const securityItem = new ImportsTreeItem(
        `Security Warnings: ${securityWarnings}`,
        vscode.TreeItemCollapsibleState.None,
        undefined,
        undefined,
        {
          command: "npm-import-validator.showStats",
          title: "Show Statistics",
          arguments: [],
        }
      );
      if (securityWarnings > 0) {
        securityItem.iconPath = new vscode.ThemeIcon(
          "shield",
          new vscode.ThemeColor("problemsErrorIcon.foreground")
        );
      }

      return [
        new ImportsTreeItem(
          "Scan Workspace",
          vscode.TreeItemCollapsibleState.None,
          undefined,
          undefined,
          {
            command: "npm-import-validator.validateWorkspace",
            title: "Scan Workspace",
            arguments: [],
          }
        ),
        new ImportsTreeItem(
          `Total Files: ${stats.totalFiles}`,
          vscode.TreeItemCollapsibleState.None
        ),
        new ImportsTreeItem(
          `Processed Files: ${stats.processedFiles}`,
          vscode.TreeItemCollapsibleState.None
        ),
        new ImportsTreeItem(
          `Total Imports: ${stats.totalImports}`,
          vscode.TreeItemCollapsibleState.None
        ),
        securityItem,
        new ImportsTreeItem(
          `Project Imports: ${stats.projectImports}`,
          vscode.TreeItemCollapsibleState.None,
          undefined,
          undefined,
          {
            command: "npm-import-validator.showAllImports",
            title: "Show All Imports",
            arguments: [],
          }
        ),
        new ImportsTreeItem(
          `Valid Imports: ${stats.validImports}`,
          vscode.TreeItemCollapsibleState.None,
          undefined,
          undefined,
          {
            command: "npm-import-validator.showAllImports",
            title: "Show All Imports",
            arguments: [],
          }
        ),
        new ImportsTreeItem(
          `Invalid Imports: ${stats.invalidImports}`,
          vscode.TreeItemCollapsibleState.None,
          undefined,
          undefined,
          {
            command: "npm-import-validator.showAllImports",
            title: "Show All Imports",
            arguments: [],
          }
        ),
      ];
    }

    if (element.contextValue === "stats") {
      const stats = this.fileProcessor.getStats();

      return [
        new ImportsTreeItem(
          "View Detailed Statistics",
          vscode.TreeItemCollapsibleState.None,
          undefined,
          undefined,
          {
            command: "npm-import-validator.showStats",
            title: "Show Statistics",
            arguments: [],
          }
        ),
        new ImportsTreeItem(
          `Processing Time: ${Math.round(stats.processingTime)}ms`,
          vscode.TreeItemCollapsibleState.None
        ),
        new ImportsTreeItem(
          `Skipped Files: ${stats.skippedFiles}`,
          vscode.TreeItemCollapsibleState.None
        ),
      ];
    }

    return [];
  }
}
