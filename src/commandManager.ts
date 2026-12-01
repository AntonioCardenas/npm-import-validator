import * as vscode from "vscode";
import type { ImportValidator } from "./importValidator";
import {
  type DiagnosticsManager,
  type ExtendedImportResult,
  type ExtendedPackageInfo,
  type NormalizedSecurityFinding,
  detectConfusableChars,
  getEffectiveSecurityFindings,
  getNpmPackageUrl,
  getSocketPackageUrl,
} from "./diagnosticsManager";
import type { PackageInfoProvider } from "./packageInfoProvider";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatSafeDescriptionHtml(description?: string): string {
  if (!description || !description.trim()) {
    return "<em>No description available</em>";
  }
  const escaped = escapeHtml(description);
  // Render inline code spans safely after HTML-escaping everything
  return escaped.replace(/`([^`]+)`/g, "<code>$1</code>");
}

function sanitizeHttpUrl(rawUrl?: string): string | undefined {
  if (!rawUrl) {
    return undefined;
  }
  let cleaned = rawUrl.trim();
  if (cleaned.startsWith("git+")) {
    cleaned = cleaned.slice(4);
  }
  if (cleaned.endsWith(".git")) {
    cleaned = cleaned.slice(0, -4);
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch (_err) {
    return undefined;
  }
  return undefined;
}

function formatIsoDate(iso?: string): string {
  if (!iso) {
    return "Unknown";
  }
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) {
    return "Unknown";
  }
  const dateStr = new Date(ts).toISOString().slice(0, 10);
  const days = Math.max(0, Math.floor((Date.now() - ts) / (1000 * 60 * 60 * 24)));
  if (days === 0) {
    return `${dateStr} (today)`;
  }
  if (days < 60) {
    return `${dateStr} (${days}d ago)`;
  }
  return dateStr;
}

export class CommandManager {
  constructor(
    private validator: ImportValidator,
    private _diagnosticsManager: DiagnosticsManager,
    private packageInfoProvider: PackageInfoProvider
  ) {}

  async resolvePackageNameFromEditorOrPrompt(
    placeHolder = "Select a package"
  ): Promise<{ packageName?: string; matchedResult?: ExtendedImportResult }> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showErrorMessage("No active editor");
      return {};
    }

    const document = editor.document;
    const position = editor.selection.active;
    const results = (await this.validator.validateDocument(
      document
    )) as ExtendedImportResult[];

    const nonBuiltinResults = results.filter((r) => !r.isBuiltin);
    const importAtCursor = nonBuiltinResults.find(
      (result) =>
        (result.specifierRange && result.specifierRange.contains(position)) ||
        result.range.contains(position)
    );

    if (importAtCursor) {
      return {
        packageName: importAtCursor.importName,
        matchedResult: importAtCursor,
      };
    }

    const uniqueNames = Array.from(
      new Set(nonBuiltinResults.map((result) => result.importName))
    );
    if (uniqueNames.length === 0) {
      vscode.window.showInformationMessage(
        "No npm packages found in this file"
      );
      return {};
    }

    const selected = await vscode.window.showQuickPick(uniqueNames, {
      placeHolder,
    });
    if (!selected) {
      return {};
    }

    return {
      packageName: selected,
      matchedResult: nonBuiltinResults.find((r) => r.importName === selected),
    };
  }

  // Show package info and supply-chain trust analysis in a webview
  async showPackageInfo(packageNameArg?: string): Promise<void> {
    let packageName = packageNameArg;
    let matchedResult: ExtendedImportResult | undefined;

    if (!packageName) {
      const resolved = await this.resolvePackageNameFromEditorOrPrompt(
        "Select a package to view information"
      );
      packageName = resolved.packageName;
      matchedResult = resolved.matchedResult;
      if (!packageName) {
        return;
      }
    } else if (vscode.window.activeTextEditor) {
      const results = (await this.validator.validateDocument(
        vscode.window.activeTextEditor.document
      )) as ExtendedImportResult[];
      matchedResult = results.find((r) => r.importName === packageName);
    }

    const rawPackageInfo = await this.packageInfoProvider.getPackageInfo(
      packageName
    );
    const packageInfo = rawPackageInfo as ExtendedPackageInfo | null;

    const findings: NormalizedSecurityFinding[] = matchedResult
      ? getEffectiveSecurityFindings(matchedResult)
      : [];

    const confusables = detectConfusableChars(packageName);
    if (findings.length === 0 && confusables.length > 0) {
      findings.push({
        kind: "homograph",
        severity: "critical",
        message: `Package name '${packageName}' contains non-ASCII or confusable Unicode characters.`,
        confusableChars: confusables,
      });
    }

    if (!packageInfo && findings.length === 0) {
      vscode.window.showInformationMessage(
        `Package '${packageName}' not found on npm registry`
      );
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "npmPackageInfo",
      `NPM: ${packageName}`,
      vscode.ViewColumn.Beside,
      {
        enableScripts: false,
        retainContextWhenHidden: true,
      }
    );

    const safeName = escapeHtml(packageInfo?.name || packageName);
    const safeVersion = packageInfo?.version
      ? escapeHtml(packageInfo.version)
      : "Not published";
    const safeLicense = escapeHtml(packageInfo?.license || "Unknown");
    const safeAuthor = packageInfo?.author
      ? escapeHtml(packageInfo.author)
      : "";
    const downloadsText = packageInfo
      ? packageInfo.downloads.toLocaleString()
      : "N/A";
    const createdText = escapeHtml(formatIsoDate(packageInfo?.createdAt));
    const lastReleaseText = escapeHtml(
      formatIsoDate(packageInfo?.lastPublishedAt)
    );
    const maintainersText =
      packageInfo?.maintainersCount !== undefined
        ? String(packageInfo.maintainersCount)
        : "Unknown";

    const keywordsHtml =
      packageInfo && packageInfo.keywords.length > 0
        ? `<div class="keywords">${packageInfo.keywords
            .map((k) => `<span class="keyword">${escapeHtml(k)}</span>`)
            .join(" ")}</div>`
        : "";

    const npmUrl = escapeHtml(getNpmPackageUrl(packageName));
    const socketUrl = escapeHtml(getSocketPackageUrl(packageName));
    const homepageUrl = sanitizeHttpUrl(packageInfo?.homepage);
    const repoUrl = sanitizeHttpUrl(packageInfo?.repository);

    const descriptionHtml = formatSafeDescriptionHtml(packageInfo?.description);

    // Build Security & Supply-Chain Trust Card
    const hasHomograph =
      confusables.length > 0 ||
      findings.some((f) => f.kind === "homograph" || f.kind === "zero-width");
    const typosquatFinding = findings.find(
      (f) =>
        f.kind === "typosquat" ||
        f.kind === "combosquat" ||
        f.kind === "slopsquat" ||
        f.kind === "slopsquat-risk"
    );
    const hasInstallScripts =
      Boolean(packageInfo?.hasInstallScripts) ||
      findings.some(
        (f) => f.kind === "install-script" || f.kind === "install-scripts"
      );

    let trustBannerClass = "trust-ok";
    let trustBannerLabel = "Verified — No Security or Health Warnings";
    if (findings.length > 0) {
      const topSeverity = findings[0].severity;
      if (topSeverity === "critical" || topSeverity === "high") {
        trustBannerClass = "trust-orange";
        trustBannerLabel = `Action Needed — Security Risk (${findings.length} finding${
          findings.length === 1 ? "" : "s"
        })`;
      } else if (topSeverity === "medium") {
        trustBannerClass = "trust-yellow";
        trustBannerLabel = `Dependency Caution (${findings.length} warning${
          findings.length === 1 ? "" : "s"
        })`;
      } else {
        trustBannerClass = "trust-yellow-soft";
        trustBannerLabel = `Advisory Note (${findings.length} note${
          findings.length === 1 ? "" : "s"
        })`;
      }
    }

    const findingsListHtml =
      findings.length > 0
        ? `<ul class="findings-list">${findings
            .map((f) => {
              const suggestion = f.suggestedPackage
                ? ` — <strong>Did you mean <code>${escapeHtml(
                    f.suggestedPackage
                  )}</code>?</strong>`
                : "";
              const confusableNote =
                f.confusableChars && f.confusableChars.length > 0
                  ? `<div class="subnote">Unicode code points: ${f.confusableChars
                      .map(
                        (c) =>
                          `<code>${escapeHtml(c.char)}</code> (${escapeHtml(
                            c.codePoint
                          )}, ${escapeHtml(c.script)})`
                      )
                      .join(", ")}</div>`
                  : "";
              const detailNote = f.details
                ? `<div class="subnote">${escapeHtml(f.details)}</div>`
                : "";
              return `<li><span class="severity-pill sev-${escapeHtml(
                f.severity
              )}">${escapeHtml(f.severity.toUpperCase())}</span> <strong>${escapeHtml(
                f.kind
              )}:</strong> ${escapeHtml(
                f.message
              )}${suggestion}${confusableNote}${detailNote}</li>`;
            })
            .join("")}</ul>`
        : "";

    const activeDeprecation =
      packageInfo?.deprecated || packageInfo?.installedDeprecated;
    const deprecatedBannerHtml = activeDeprecation
      ? `<div class="deprecated-banner"><strong>${
          packageInfo?.deprecated ? "Deprecated" : "Installed Version Deprecated"
        }:</strong> ${escapeHtml(activeDeprecation)}</div>`
      : "";

    panel.webview.html = `<!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>NPM Package: ${safeName}</title>
        <style>
          body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, 'Open Sans', 'Helvetica Neue', sans-serif;
            padding: 20px;
            color: var(--vscode-foreground);
            background-color: var(--vscode-editor-background);
          }
          .header {
            display: flex;
            align-items: center;
            margin-bottom: 20px;
          }
          .logo {
            width: 50px;
            height: 50px;
            margin-right: 15px;
            background-color: #cb3837;
            border-radius: 6px;
            display: flex;
            align-items: center;
            justify-content: center;
            color: white;
            font-weight: bold;
            font-size: 18px;
          }
          .title {
            flex: 1;
          }
          h1 {
            margin: 0;
            font-size: 22px;
          }
          .version {
            display: inline-block;
            background-color: var(--vscode-badge-background);
            color: var(--vscode-badge-foreground);
            padding: 2px 8px;
            border-radius: 20px;
            font-size: 12px;
            margin-left: 8px;
          }
          .trust-card {
            border-radius: 6px;
            padding: 14px 16px;
            margin-bottom: 20px;
            border: 1px solid var(--vscode-panel-border);
            background-color: var(--vscode-editor-inactiveSelectionBackground);
          }
          .trust-header {
            font-weight: 700;
            font-size: 14px;
            margin-bottom: 10px;
            padding: 6px 10px;
            border-radius: 4px;
          }
          .trust-ok {
            background-color: rgba(46, 160, 67, 0.16);
            border-left: 4px solid #2ea043;
          }
          .trust-yellow-soft {
            background-color: rgba(234, 179, 8, 0.12);
            border-left: 4px solid #eab308;
          }
          .trust-yellow {
            background-color: rgba(234, 179, 8, 0.2);
            border-left: 4px solid #ca8a04;
          }
          .trust-orange {
            background-color: rgba(234, 88, 12, 0.2);
            border-left: 4px solid #ea580c;
          }
          .deprecated-banner {
            background-color: rgba(234, 179, 8, 0.18);
            border-left: 4px solid #ca8a04;
            padding: 10px 12px;
            border-radius: 4px;
            margin-bottom: 16px;
          }
          .trust-grid {
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
            gap: 10px;
            margin-top: 10px;
          }
          .trust-item {
            font-size: 12px;
          }
          .trust-item-label {
            color: var(--vscode-descriptionForeground);
            display: block;
            margin-bottom: 2px;
          }
          .findings-list {
            margin: 10px 0;
            padding-left: 18px;
            line-height: 1.5;
          }
          .findings-list li {
            margin-bottom: 8px;
          }
          .subnote {
            font-size: 12px;
            color: var(--vscode-descriptionForeground);
            margin-top: 2px;
          }
          .severity-pill {
            display: inline-block;
            font-size: 10px;
            font-weight: 700;
            padding: 1px 6px;
            border-radius: 3px;
            margin-right: 4px;
          }
          .sev-critical {
            background-color: #ea580c;
            color: #ffffff;
          }
          .sev-high {
            background-color: #d97706;
            color: #ffffff;
          }
          .sev-medium {
            background-color: #ca8a04;
            color: #ffffff;
          }
          .sev-low {
            background-color: #a16207;
            color: #ffffff;
          }
          .stats {
            display: flex;
            flex-wrap: wrap;
            margin-bottom: 20px;
            gap: 14px;
          }
          .stat {
            background-color: var(--vscode-editor-inactiveSelectionBackground);
            padding: 10px 14px;
            border-radius: 5px;
            min-width: 120px;
          }
          .stat-label {
            font-size: 12px;
            color: var(--vscode-descriptionForeground);
          }
          .stat-value {
            font-size: 15px;
            font-weight: bold;
            margin-top: 2px;
          }
          .description {
            margin-bottom: 20px;
            line-height: 1.5;
          }
          code {
            font-family: var(--vscode-editor-font-family, monospace);
            background-color: var(--vscode-textCodeBlock-background);
            padding: 1px 4px;
            border-radius: 3px;
          }
          .links {
            margin-top: 20px;
          }
          .links a {
            display: inline-block;
            margin-right: 16px;
            color: var(--vscode-textLink-foreground);
            text-decoration: none;
            font-weight: 500;
          }
          .links a:hover {
            text-decoration: underline;
          }
          .keywords {
            margin-top: 16px;
          }
          .keyword {
            display: inline-block;
            background-color: var(--vscode-editor-inactiveSelectionBackground);
            padding: 3px 8px;
            border-radius: 3px;
            margin-right: 5px;
            margin-bottom: 5px;
            font-size: 12px;
          }
          .section {
            margin-bottom: 20px;
          }
          .section-title {
            font-size: 13px;
            font-weight: bold;
            letter-spacing: 0.04em;
            margin-bottom: 10px;
            color: var(--vscode-descriptionForeground);
          }
        </style>
      </head>
      <body>
        <div class="header">
          <div class="logo">npm</div>
          <div class="title">
            <h1>${safeName} <span class="version">${
              packageInfo ? `v${safeVersion}` : safeVersion
            }</span></h1>
          </div>
        </div>

        ${deprecatedBannerHtml}

        <div class="section">
          <div class="section-title">SECURITY &amp; SUPPLY-CHAIN TRUST</div>
          <div class="trust-card">
            <div class="trust-header ${trustBannerClass}">${escapeHtml(
              trustBannerLabel
            )}</div>
            ${findingsListHtml}
            <div class="trust-grid">
              <div class="trust-item">
                <span class="trust-item-label">Alphabet / Homograph Check</span>
                <strong>${
                  hasHomograph
                    ? "Alert: Non-ASCII / Confusable"
                    : "Pass (ASCII)"
                }</strong>
              </div>
              <div class="trust-item">
                <span class="trust-item-label">Typosquat / Slopsquat Check</span>
                <strong>${
                  typosquatFinding
                    ? escapeHtml(
                        typosquatFinding.suggestedPackage
                          ? `Suspect (see '${typosquatFinding.suggestedPackage}')`
                          : `Suspect (${typosquatFinding.kind})`
                      )
                    : "Pass"
                }</strong>
              </div>
              <div class="trust-item">
                <span class="trust-item-label">Install Lifecycle Scripts</span>
                <strong>${
                  hasInstallScripts
                    ? "Present (pre/postinstall)"
                    : packageInfo
                    ? "None detected"
                    : "Unknown"
                }</strong>
              </div>
              <div class="trust-item">
                <span class="trust-item-label">Published / Created</span>
                <strong>${createdText}</strong>
              </div>
              <div class="trust-item">
                <span class="trust-item-label">Last Release</span>
                <strong>${lastReleaseText}</strong>
              </div>
              <div class="trust-item">
                <span class="trust-item-label">Maintainers</span>
                <strong>${escapeHtml(maintainersText)}</strong>
              </div>
            </div>
          </div>
        </div>

        <div class="stats">
          <div class="stat">
            <div class="stat-label">Downloads (last month)</div>
            <div class="stat-value">${escapeHtml(downloadsText)}</div>
          </div>
          <div class="stat">
            <div class="stat-label">License</div>
            <div class="stat-value">${safeLicense}</div>
          </div>
          ${
            safeAuthor
              ? `<div class="stat">
                  <div class="stat-label">Author</div>
                  <div class="stat-value">${safeAuthor}</div>
                </div>`
              : ""
          }
        </div>

        <div class="section">
          <div class="section-title">DESCRIPTION</div>
          <div class="description">${descriptionHtml}</div>
          ${keywordsHtml}
        </div>

        <div class="links">
          ${
            packageInfo
              ? `<a href="${npmUrl}" target="_blank">NPM Registry</a>`
              : ""
          }
          <a href="${socketUrl}" target="_blank">Inspect on Socket.dev</a>
          ${
            homepageUrl
              ? `<a href="${escapeHtml(homepageUrl)}" target="_blank">Homepage</a>`
              : ""
          }
          ${
            repoUrl
              ? `<a href="${escapeHtml(repoUrl)}" target="_blank">Repository</a>`
              : ""
          }
        </div>
      </body>
      </html>`;
  }
}
