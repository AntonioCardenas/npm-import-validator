import * as vscode from "vscode";
import type { FileProcessor } from "./fileProcessor";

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

function getSecurityWarnings(stats: ExtendedStats): number {
  return stats.securityWarnings ?? stats.suspiciousImports ?? 0;
}

export class StatisticsTreeItem extends vscode.TreeItem {
  constructor(
    public readonly label: string,
    public readonly collapsibleState: vscode.TreeItemCollapsibleState,
    public readonly contextValue?: string,
    public readonly command?: vscode.Command
  ) {
    super(label, collapsibleState);
  }
}

export class StatisticsTreeDataProvider
  implements vscode.TreeDataProvider<StatisticsTreeItem>
{
  private _onDidChangeTreeData: vscode.EventEmitter<
    StatisticsTreeItem | undefined | null | void
  > = new vscode.EventEmitter<StatisticsTreeItem | undefined | null | void>();
  readonly onDidChangeTreeData: vscode.Event<
    StatisticsTreeItem | undefined | null | void
  > = this._onDidChangeTreeData.event;

  constructor(private fileProcessor: FileProcessor) {}

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: StatisticsTreeItem): vscode.TreeItem {
    return element;
  }

  getParent(
    _element: StatisticsTreeItem
  ): vscode.ProviderResult<StatisticsTreeItem> {
    return null;
  }

  async getChildren(
    element?: StatisticsTreeItem
  ): Promise<StatisticsTreeItem[]> {
    if (!element) {
      return [
        new StatisticsTreeItem(
          "Security & Supply-Chain",
          vscode.TreeItemCollapsibleState.Expanded,
          "securityStats"
        ),
        new StatisticsTreeItem(
          "File Statistics",
          vscode.TreeItemCollapsibleState.Expanded,
          "fileStats"
        ),
        new StatisticsTreeItem(
          "Import Statistics",
          vscode.TreeItemCollapsibleState.Expanded,
          "importStats"
        ),
        new StatisticsTreeItem(
          "Framework Statistics",
          vscode.TreeItemCollapsibleState.Expanded,
          "frameworkStats"
        ),
        new StatisticsTreeItem(
          "Project Statistics",
          vscode.TreeItemCollapsibleState.Expanded,
          "projectStats"
        ),
        new StatisticsTreeItem(
          "Performance",
          vscode.TreeItemCollapsibleState.Expanded,
          "performanceStats"
        ),
        new StatisticsTreeItem(
          "View Detailed Dashboard",
          vscode.TreeItemCollapsibleState.None,
          undefined,
          {
            command: "npm-import-validator.showStats",
            title: "Show Statistics Dashboard",
            arguments: [],
          }
        ),
      ];
    }

    if (element.contextValue === "securityStats") {
      const stats = this.fileProcessor.getStats() as ExtendedStats;
      const warningsCount = getSecurityWarnings(stats);
      const item = new StatisticsTreeItem(
        `Security Warnings: ${warningsCount}`,
        vscode.TreeItemCollapsibleState.None
      );
      item.iconPath = new vscode.ThemeIcon(
        "shield",
        warningsCount > 0
          ? new vscode.ThemeColor("problemsErrorIcon.foreground")
          : undefined
      );
      return [item];
    }

    if (element.contextValue === "fileStats") {
      const stats = this.fileProcessor.getStats();

      return [
        new StatisticsTreeItem(
          `Total Files: ${stats.totalFiles}`,
          vscode.TreeItemCollapsibleState.None
        ),
        new StatisticsTreeItem(
          `Processed Files: ${stats.processedFiles}`,
          vscode.TreeItemCollapsibleState.None
        ),
        new StatisticsTreeItem(
          `Skipped Files: ${stats.skippedFiles}`,
          vscode.TreeItemCollapsibleState.None
        ),
      ];
    }

    if (element.contextValue === "importStats") {
      const stats = this.fileProcessor.getStats() as ExtendedStats;
      const warningsCount = getSecurityWarnings(stats);

      return [
        new StatisticsTreeItem(
          `Total Imports: ${stats.totalImports}`,
          vscode.TreeItemCollapsibleState.None
        ),
        new StatisticsTreeItem(
          `Valid Imports: ${stats.validImports}`,
          vscode.TreeItemCollapsibleState.None
        ),
        new StatisticsTreeItem(
          `Invalid Imports: ${stats.invalidImports}`,
          vscode.TreeItemCollapsibleState.None
        ),
        new StatisticsTreeItem(
          `Security Warnings: ${warningsCount}`,
          vscode.TreeItemCollapsibleState.None
        ),
      ];
    }

    if (element.contextValue === "frameworkStats") {
      const stats = this.fileProcessor.getStats();

      return [
        new StatisticsTreeItem(
          `Framework Imports: ${stats.frameworkImports}`,
          vscode.TreeItemCollapsibleState.None
        ),
      ];
    }

    if (element.contextValue === "projectStats") {
      const stats = this.fileProcessor.getStats();

      return [
        new StatisticsTreeItem(
          `Project Imports: ${stats.projectImports}`,
          vscode.TreeItemCollapsibleState.None
        ),
      ];
    }

    if (element.contextValue === "performanceStats") {
      const stats = this.fileProcessor.getStats();

      return [
        new StatisticsTreeItem(
          `Processing Time: ${Math.round(stats.processingTime)}ms`,
          vscode.TreeItemCollapsibleState.None
        ),
        new StatisticsTreeItem(
          "Scan Workspace Again",
          vscode.TreeItemCollapsibleState.None,
          undefined,
          {
            command: "npm-import-validator.validateWorkspace",
            title: "Scan Workspace",
            arguments: [],
          }
        ),
      ];
    }

    return [];
  }
}
