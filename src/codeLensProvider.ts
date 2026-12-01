import * as vscode from "vscode";
import type { ImportValidator } from "./importValidator";
import type { PackageInfoProvider } from "./packageInfoProvider";
import {
  type ExtendedImportResult,
  getSuspiciousSecurityFindings,
  isDependencyHealthKind,
} from "./diagnosticsManager";

export class CodeLensProvider implements vscode.CodeLensProvider {
  private _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses: vscode.Event<void> =
    this._onDidChangeCodeLenses.event;

  constructor(
    private validator: ImportValidator,
    private _packageInfoProvider: PackageInfoProvider
  ) {}

  refresh(): void {
    this._onDidChangeCodeLenses.fire();
  }

  async provideCodeLenses(
    document: vscode.TextDocument
  ): Promise<vscode.CodeLens[]> {
    const rawResults = await this.validator.validateDocument(document);
    const codeLenses: vscode.CodeLens[] = [];

    const config = vscode.workspace.getConfiguration("npmImportValidator");
    const ignoredPackages = config.get<string[]>("ignoredPackages") || [];
    const trustedPackages = config.get<string[]>("trustedPackages") || [];
    const showBuiltinCodeLens = config.get<boolean>(
      "showBuiltinCodeLens",
      false
    );

    for (const rawResult of rawResults) {
      const result = rawResult as ExtendedImportResult;

      // Handle Node.js / runtime built-in imports
      if (result.isBuiltin) {
        if (showBuiltinCodeLens) {
          const lens = new vscode.CodeLens(result.range, {
            title: `Node.js built-in (${result.importType})`,
            command: "",
          });
          codeLenses.push(lens);
        }
        continue;
      }

      // Check security & dependency health findings FIRST (even if in project or framework list).
      // Orange for supply-chain security risks; yellow for ghost dependencies, deprecations, unmaintained libs.
      const findings = getSuspiciousSecurityFindings(result);
      if (findings.length > 0) {
        const topFinding = findings[0];
        let title: string;
        if (topFinding.kind === "ghost-dependency") {
          title = `🟡 Ghost dependency (not in package.json)`;
        } else if (topFinding.kind === "deprecated") {
          title = `🟡 Deprecated: ${topFinding.message}`;
        } else if (topFinding.kind === "unmaintained") {
          title = `🟡 Unmaintained: ${topFinding.message}`;
        } else if (isDependencyHealthKind(topFinding.kind)) {
          title = `🟡 Warning (${topFinding.kind}): ${topFinding.message}`;
        } else if (topFinding.suggestedPackage) {
          title = `🟠 Security (${topFinding.kind}): did you mean '${topFinding.suggestedPackage}'?`;
        } else {
          title = `🟠 Security (${topFinding.kind}): ${topFinding.message}`;
        }

        const lens = new vscode.CodeLens(result.range, {
          title,
          command: "npm-import-validator.showPackageInfo",
          arguments: [result.importName],
        });
        codeLenses.push(lens);
        continue;
      }

      if (ignoredPackages.includes(result.importName) && !result.existsOnNpm) {
        continue;
      }

      let command: vscode.Command | undefined;

      if (result.existsOnNpm) {
        if (result.packageInfo) {
          let trustBadge = " · ✓ verified";
          if (
            result.packageInfo.deprecated ||
            result.packageInfo.installedDeprecated
          ) {
            trustBadge = " · 🟡 deprecated";
          } else if (trustedPackages.includes(result.importName)) {
            trustBadge = " · ✓ trusted";
          } else if (result.isInProject) {
            trustBadge = " · ✓ installed";
          }

          command = {
            title: `v${result.packageInfo.version}${trustBadge} (${result.importType})`,
            command: "npm-import-validator.showPackageInfo",
            arguments: [result.importName],
          };
        }
      } else if (!ignoredPackages.includes(result.importName)) {
        command = {
          title: `Not found on npm registry (${result.importType})`,
          command: "npm-import-validator.showPackageInfo",
          arguments: [result.importName],
        };
      }

      if (command) {
        const codeLens = new vscode.CodeLens(result.range, command);
        codeLenses.push(codeLens);
      }
    }

    return codeLenses;
  }
}
