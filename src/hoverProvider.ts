import * as vscode from "vscode";
import type { ImportValidator } from "./importValidator";
import {
  type ExtendedImportResult,
  getEffectiveSecurityFindings,
  getNpmPackageUrl,
  getSocketPackageUrl,
  detectConfusableChars,
} from "./diagnosticsManager";

/**
 * Inline code span. Backslash escapes are not processed inside code spans, so the
 * text must not go through escapeMarkdown (that would render "supabase\-js").
 */
function codeSpan(text: string): string {
  const clean = text.replace(/\r?\n/g, " ");
  const fence = clean.includes("`") ? "``" : "`";
  const pad = fence === "``" ? " " : "";
  return `${fence}${pad}${clean}${pad}${fence}`;
}

function escapeMarkdown(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/([`*_{}[\]()#+\-.!|>])/g, "\\$1")
    .replace(/\r?\n/g, " ");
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

function formatCreatedDate(createdAt?: string): string | undefined {
  if (!createdAt) {
    return undefined;
  }
  const timestamp = Date.parse(createdAt);
  if (Number.isNaN(timestamp)) {
    return undefined;
  }
  const dateStr = new Date(timestamp).toISOString().slice(0, 10);
  const ageDays = Math.max(
    0,
    Math.floor((Date.now() - timestamp) / (1000 * 60 * 60 * 24))
  );
  if (ageDays === 0) {
    return `${dateStr} (today)`;
  }
  if (ageDays === 1) {
    return `${dateStr} (1 day ago)`;
  }
  if (ageDays < 60) {
    return `${dateStr} (${ageDays} days ago)`;
  }
  return dateStr;
}

export class HoverProvider implements vscode.HoverProvider {
  constructor(private validator: ImportValidator) {}

  async provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ): Promise<vscode.Hover | null> {
    const rawResults = await this.validator.validateDocument(document);
    if (token.isCancellationRequested) {
      return null;
    }

    const matched = (rawResults as ExtendedImportResult[]).find(
      (res) =>
        (res.specifierRange && res.specifierRange.contains(position)) ||
        res.range.contains(position)
    );

    if (!matched) {
      return null;
    }

    const hoverRange = matched.specifierRange ?? matched.range;
    const md = new vscode.MarkdownString("", true);
    md.isTrusted = {
      enabledCommands: [
        "npm-import-validator.showPackageInfo",
        "npm-import-validator.openNpmPage",
        "npm-import-validator.openSocketPage",
        "npm-import-validator.trustPackage",
      ],
    };

    // 1. Node.js / Runtime built-in badge
    if (matched.isBuiltin) {
      const displaySpecifier = matched.rawSpecifier || matched.importName;
      md.appendMarkdown(
        `### $(server-environment) ${codeSpan(displaySpecifier)} — Built-in Module\n\n`
      );
      md.appendMarkdown(
        `$(check) **Node.js / Runtime Built-in** — Provided natively by the runtime; no npm package installation required.`
      );
      return new vscode.Hover(md, hoverRange);
    }

    // 2. Security Risks & Dependency Health Notes at top (orange for security risk, yellow for health/maintenance)
    const findings = getEffectiveSecurityFindings(matched);
    const hasSuspiciousFindings = findings.some((f) => f.severity !== "low");
    if (findings.length > 0) {
      const highestSeverity = findings[0].severity;
      const headerIcon =
        highestSeverity === "critical" || highestSeverity === "high"
          ? "🟠 **Security Review Needed**"
          : highestSeverity === "medium"
          ? "🟡 **Dependency Warning**"
          : "🟡 **Maintenance & Advisory Note**";

      md.appendMarkdown(`### ${headerIcon}\n\n`);

      let suggestedReplacement: string | undefined;
      for (const finding of findings) {
        if (finding.suggestedPackage && !suggestedReplacement) {
          suggestedReplacement = finding.suggestedPackage;
        }
        const badge = finding.severity.toUpperCase();
        md.appendMarkdown(
          `- **[${badge} · ${escapeMarkdown(finding.kind)}]** ${escapeMarkdown(
            finding.message
          )}\n`
        );
        if (finding.details) {
          md.appendMarkdown(
            `  - *Details:* ${escapeMarkdown(finding.details)}\n`
          );
        }

        const confusables =
          finding.confusableChars && finding.confusableChars.length > 0
            ? finding.confusableChars
            : finding.kind === "homograph" || finding.kind === "zero-width"
            ? detectConfusableChars(matched.importName)
            : [];

        if (confusables.length > 0) {
          const codePointList = confusables
            .map(
              (c) =>
                `\`${c.char}\` (${c.codePoint}, ${c.script}${
                  c.replacement ? ` → ASCII \`${c.replacement}\`` : ""
                })`
            )
            .join(", ");
          md.appendMarkdown(`  - *Unicode inspection:* ${codePointList}\n`);
        }
      }

      if (suggestedReplacement) {
        md.appendMarkdown(
          `\n$(lightbulb) **Suggested package:** ${codeSpan(suggestedReplacement)} *(Use Quick Fix to replace)*\n`
        );
      }

      md.appendMarkdown("\n---\n\n");
    }

    // 3. Package Header & Metadata
    const pkg = matched.packageInfo;
    const npmUrl = getNpmPackageUrl(matched.importName);
    const socketUrl = getSocketPackageUrl(matched.importName);
    const encodedArg = encodeURIComponent(JSON.stringify([matched.importName]));

    if (pkg) {
      const versionBadge = pkg.version ? ` ${codeSpan(`v${pkg.version}`)}` : "";
      const projectBadge = matched.isInProject
        ? " · $(package) *In package.json*"
        : "";
      const verifiedBadge =
        !hasSuspiciousFindings ? " · $(verified) *Verified*" : "";

      md.appendMarkdown(
        `### ${codeSpan(pkg.name)}${versionBadge}${projectBadge}${verifiedBadge}\n\n`
      );

      const activeDeprecation = pkg.deprecated || pkg.installedDeprecated;
      if (activeDeprecation) {
        md.appendMarkdown(
          `> 🟡 **${pkg.deprecated ? "Deprecated" : "Installed Version Deprecated"}:** ${escapeMarkdown(activeDeprecation)}\n\n`
        );
      }

      if (pkg.hasInstallScripts) {
        md.appendMarkdown(
          `> $(alert) **Lifecycle Install Scripts:** Defines \`preinstall\`/\`install\`/\`postinstall\` scripts.\n\n`
        );
      }

      if (pkg.description) {
        const trimmedDesc =
          pkg.description.length > 240
            ? `${pkg.description.slice(0, 237)}...`
            : pkg.description;
        md.appendMarkdown(`${escapeMarkdown(trimmedDesc)}\n\n`);
      }

      const metaParts: string[] = [];
      metaParts.push(
        `**Monthly Downloads:** ${pkg.downloads.toLocaleString()}`
      );
      const createdFormatted = formatCreatedDate(pkg.createdAt);
      if (createdFormatted) {
        metaParts.push(`**Created:** ${createdFormatted}`);
      }
      const lastReleaseFormatted = formatCreatedDate(pkg.lastPublishedAt);
      if (lastReleaseFormatted) {
        metaParts.push(`**Last Release:** ${lastReleaseFormatted}`);
      }
      if (pkg.license) {
        metaParts.push(`**License:** ${escapeMarkdown(pkg.license)}`);
      }
      if (pkg.maintainersCount !== undefined) {
        metaParts.push(`**Maintainers:** ${pkg.maintainersCount}`);
      }
      md.appendMarkdown(`${metaParts.join(" · ")}\n\n`);

      const links: string[] = [
        `[npmjs.com](${npmUrl})`,
        `[Socket.dev](${socketUrl})`,
      ];
      const repoUrl = sanitizeHttpUrl(pkg.repository);
      if (repoUrl) {
        links.push(`[Repository](${repoUrl})`);
      }
      links.push(
        `[Package Info](command:npm-import-validator.showPackageInfo?${encodedArg})`
      );
      if (findings.length > 0) {
        links.push(
          `[Trust Package](command:npm-import-validator.trustPackage?${encodedArg})`
        );
      }
      md.appendMarkdown(links.join(" · "));
    } else {
      md.appendMarkdown(
        `### ${codeSpan(matched.importName)} — $(error) Not Found on npm\n\n`
      );
      md.appendMarkdown(
        `Package ${codeSpan(matched.importName)} was not found on the public npm registry.\n\n`
      );
      const links: string[] = [`[Inspect on Socket.dev](${socketUrl})`];
      if (findings.length > 0) {
        links.push(
          `[Trust Package](command:npm-import-validator.trustPackage?${encodedArg})`
        );
      }
      md.appendMarkdown(links.join(" · "));
    }

    return new vscode.Hover(md, hoverRange);
  }
}
