import * as vscode from "vscode";
import type {
  DiagnosticsManager,
  DiagnosticActionMetadata,
} from "./diagnosticsManager";

function isQuoteChar(ch: string): boolean {
  return ch === '"' || ch === "'" || ch === "`";
}

function replacePackagePrefix(
  rawSpecifier: string,
  oldPackageName: string,
  suggestedPackage: string
): string {
  if (rawSpecifier === oldPackageName) {
    return suggestedPackage;
  }
  if (rawSpecifier.startsWith(`${oldPackageName}/`)) {
    return `${suggestedPackage}${rawSpecifier.slice(oldPackageName.length)}`;
  }
  return suggestedPackage;
}

interface SpecifierEditTarget {
  editRange: vscode.Range;
  rawSpecifier: string;
  fixedSpecifier: string;
  replacementText: string;
}

function computeSpecifierEditTarget(
  document: vscode.TextDocument,
  metadata: DiagnosticActionMetadata,
  suggestedPackage: string
): SpecifierEditTarget | undefined {
  const candidateRange = metadata.specifierRange ?? metadata.range;
  const candidateText = document.getText(candidateRange);

  // Case 1: candidateRange covers a quoted string literal like "'rеact/jsx-runtime'" or '"axois"'
  if (
    candidateText.length >= 2 &&
    isQuoteChar(candidateText[0]) &&
    candidateText[candidateText.length - 1] === candidateText[0]
  ) {
    const quote = candidateText[0];
    const innerSpecifier = candidateText.slice(1, -1);
    const fixedSpecifier = replacePackagePrefix(
      innerSpecifier,
      metadata.importName,
      suggestedPackage
    );
    return {
      editRange: candidateRange,
      rawSpecifier: innerSpecifier,
      fixedSpecifier,
      replacementText: `${quote}${fixedSpecifier}${quote}`,
    };
  }

  // Case 2: candidateRange covers the exact unquoted specifier text (e.g. "rеact/jsx-runtime")
  if (
    candidateText === metadata.importName ||
    candidateText.startsWith(`${metadata.importName}/`) ||
    (metadata.rawSpecifier && candidateText === metadata.rawSpecifier)
  ) {
    const innerSpecifier = candidateText;
    const fixedSpecifier = replacePackagePrefix(
      innerSpecifier,
      metadata.importName,
      suggestedPackage
    );
    return {
      editRange: candidateRange,
      rawSpecifier: innerSpecifier,
      fixedSpecifier,
      replacementText: fixedSpecifier,
    };
  }

  // Case 3: candidateRange covers a full statement (e.g. "import x from 'rеact/jsx-runtime';")
  // Locate the quoted string literal whose content matches importName or importName/...
  const baseOffset = document.offsetAt(candidateRange.start);
  const literalRegex = /(["'`])([^"'`\r\n]+)\1/g;
  let match: RegExpExecArray | null;
  while ((match = literalRegex.exec(candidateText)) !== null) {
    const inner = match[2];
    if (
      inner === metadata.importName ||
      inner.startsWith(`${metadata.importName}/`) ||
      (metadata.rawSpecifier && inner === metadata.rawSpecifier)
    ) {
      const innerStartOffset = baseOffset + match.index + 1;
      const innerEndOffset = innerStartOffset + inner.length;
      const innerRange = new vscode.Range(
        document.positionAt(innerStartOffset),
        document.positionAt(innerEndOffset)
      );
      const fixedSpecifier = replacePackagePrefix(
        inner,
        metadata.importName,
        suggestedPackage
      );
      return {
        editRange: innerRange,
        rawSpecifier: inner,
        fixedSpecifier,
        replacementText: fixedSpecifier,
      };
    }
  }

  return undefined;
}

function parseFallbackMetadataFromDiagnostic(
  document: vscode.TextDocument,
  diagnostic: vscode.Diagnostic
): DiagnosticActionMetadata | undefined {
  const codeStr =
    typeof diagnostic.code === "object" && diagnostic.code !== null
      ? String(diagnostic.code.value)
      : String(diagnostic.code ?? "");

  if (!codeStr.startsWith("security:")) {
    return undefined;
  }

  const parts = codeStr.split(":");
  const findingKind = parts[1];
  const suggestedPackage =
    parts.length >= 3 ? parts.slice(2).join(":") : undefined;

  const rawText = document.getText(diagnostic.range).trim();
  const unquoted =
    rawText.length >= 2 &&
    isQuoteChar(rawText[0]) &&
    rawText[rawText.length - 1] === rawText[0]
      ? rawText.slice(1, -1)
      : rawText;

  const importName = unquoted.startsWith("@")
    ? unquoted.split("/").slice(0, 2).join("/")
    : unquoted.split("/")[0];

  if (!importName) {
    return undefined;
  }

  return {
    importName,
    rawSpecifier: unquoted,
    range: diagnostic.range,
    specifierRange: diagnostic.range,
    existsOnNpm: true,
    isSecurityFinding: true,
    findingKind,
    suggestedPackage,
  };
}

export class CodeActionsProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [
    vscode.CodeActionKind.QuickFix,
  ];

  constructor(private diagnosticsManager: DiagnosticsManager) {}

  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext,
    _token: vscode.CancellationToken
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    const seenReplaceKeys = new Set<string>();
    const seenTrustPackages = new Set<string>();
    const seenSocketPackages = new Set<string>();

    const relevantDiagnostics = context.diagnostics.filter(
      (diag) => diag.source === "npm-import-validator"
    );

    for (const diagnostic of relevantDiagnostics) {
      const metadata =
        this.diagnosticsManager.getDiagnosticMetadata(document, diagnostic) ??
        parseFallbackMetadataFromDiagnostic(document, diagnostic);

      if (!metadata) {
        continue;
      }

      const { importName, suggestedPackage } = metadata;

      // 1. Preferred WorkspaceEdit Quick Fix when suggestedPackage is available
      if (suggestedPackage && suggestedPackage !== importName) {
        const target = computeSpecifierEditTarget(
          document,
          metadata,
          suggestedPackage
        );
        if (target) {
          const replaceKey = `${document.offsetAt(
            target.editRange.start
          )}:${document.offsetAt(target.editRange.end)}:${
            target.fixedSpecifier
          }`;
          if (!seenReplaceKeys.has(replaceKey)) {
            seenReplaceKeys.add(replaceKey);

            const replaceAction = new vscode.CodeAction(
              `Replace suspicious import '${target.rawSpecifier}' with '${target.fixedSpecifier}'`,
              vscode.CodeActionKind.QuickFix
            );
            const edit = new vscode.WorkspaceEdit();
            edit.replace(document.uri, target.editRange, target.replacementText);
            replaceAction.edit = edit;
            replaceAction.diagnostics = relevantDiagnostics.filter(
              (d) => d.range.intersection(diagnostic.range) !== undefined
            );
            replaceAction.isPreferred = true;
            actions.push(replaceAction);
          }
        }
      }

      // 2. Trust package Quick Fix
      if (!seenTrustPackages.has(importName)) {
        seenTrustPackages.add(importName);

        const trustAction = new vscode.CodeAction(
          `Trust '${importName}' in NPM Import Validator`,
          vscode.CodeActionKind.QuickFix
        );
        trustAction.command = {
          command: "npm-import-validator.trustPackage",
          title: `Trust '${importName}' in NPM Import Validator`,
          arguments: [importName, document.uri],
        };
        trustAction.diagnostics = [diagnostic];
        actions.push(trustAction);
      }

      // 3. Inspect on Socket.dev Quick Fix
      if (!seenSocketPackages.has(importName)) {
        seenSocketPackages.add(importName);

        const socketAction = new vscode.CodeAction(
          `Inspect '${importName}' on Socket.dev`,
          vscode.CodeActionKind.QuickFix
        );
        socketAction.command = {
          command: "npm-import-validator.openSocketPage",
          title: `Inspect '${importName}' on Socket.dev`,
          arguments: [importName],
        };
        socketAction.diagnostics = [diagnostic];
        actions.push(socketAction);
      }
    }

    return actions;
  }
}

export { CodeActionsProvider as CodeActionProvider };
