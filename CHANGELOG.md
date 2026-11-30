# Change Log

All notable changes to the "npm-import-validator" extension are documented in this file.

## [1.2.0] - 2026-11-30

### Added

- **Supply-chain security engine** (`src/securityAnalyzer.ts`, `src/security/`, `src/popularPackages.ts`). Pure TypeScript with no `vscode` dependency.
  - Homograph detection: Cyrillic, Greek, Armenian, fullwidth and other look-alike letters; zero-width and bidi control characters; Punycode. Each finding reports the exact code points and the intended package.
  - Typosquat detection: Damerau-Levenshtein matching against 500+ popular packages and the project's own dependencies. Also covers delimiter swaps, case tricks, missing scopes (`supabase-js` → `@supabase/supabase-js`) and suspicious affixes (`-js`, `-official`, `node-`).
  - Slopsquat and trust signals for undeclared packages: package age, monthly downloads, lifecycle install scripts, deprecation, repository and maintainer metadata.
  - False-positive guards: an allowlist of legitimate look-alikes (`cuid`, `enquirer`, `react-query`, …), and a downgrade for established packages (250k+ monthly downloads).
- **OSV.dev client** (`src/osvClient.ts`). Version-aware queries; detects malware advisories by `MAL-*` id, alias, CWE-506 or summary; 5 s timeout, caching and request de-duplication.
- **New import parser** (`src/importParser.ts`), replacing esprima and regexes.
  - Handles `import type`, multiline imports, re-exports, `require()` and dynamic `import()`, and ignores comments and string/template literals.
  - Supports `.mjs`, `.cjs`, `.mts` and `.cts` files, and `package.json` dependencies (including `npm:` aliases).
  - Detects Node and runtime built-ins and tsconfig/jsconfig path aliases.
- **UI:**
  - Quick Fixes to replace a suspicious import (the subpath is kept), trust a package, or inspect it on Socket.dev.
  - A security hover card, security CodeLens and a status bar counter.
  - A "Security Warnings" group in the sidebar and security statistics.
- **Commands:** `trustPackage`, `openSocketPage`.
- **Settings:** `validateOnType`, `enableSecurityChecks`, `enableHomographDetection`, `enableTyposquatDetection`, `enableTrustAnalysis`, `checkOsvVulnerabilities`, `securitySeverityLevel`, `trustedPackages`, `newPackageAgeThresholdDays`, `minDownloadsThreshold`.
- **Tests:** `npm run test:unit` runs a headless Mocha suite (140 tests). `npm run test:integration` drives the extension inside VS Code (16 tests, verified on 1.82.0 and 1.148.0), including agent setup in an isolated HOME.
- `docs/ECOSYSTEM_AND_SECURITY_EVALUATION.md`: assesses other package ecosystems and sets out a roadmap.
- **AI agent protection:**
  - The **Set Up AI Agent Protection** command installs a guard that checks `npm`/`pnpm`/`yarn`/`bun` installs and `npx`/`dlx`/`create` commands before an agent runs them:
    - **Claude Code** gets a `PreToolUse` hook and MCP tools;
    - **Cursor** gets a `beforeShellExecution` hook and MCP tools;
    - **Antigravity** gets MCP tools, rules and an opt-in experimental hook;
    - **VS Code / Copilot** gets the MCP server through the provider API;
    - every agent gets an `AGENTS.md` rules section.
  - Risky installs are blocked, with the reason and a safer command. Doubtful ones ask the user. The guard never auto-approves a command.
  - **Remove AI Agent Protection** undoes it.
- **CLI** (`dist/cli.js`, `bin: npm-import-validator`): `check`, `check-command`, `scan`, `hook <agent>` and `mcp`. It has no runtime dependencies, and its MCP server is written from scratch with three read-only tools: `check_install_command`, `check_packages` and `scan_imports`.
- **Install-command parser:** handles chained commands, `sudo`/`env` wrappers, global flags before the subcommand, `npm:` aliases and `create`/`init` initializers. It flags git, URL and file sources and custom registries.

### Fixed

- Diagnostics were all reported at line 1, column 0. `FileProcessor` overwrote every import's range, `packageInfo` and `importType`; it now passes the real results through.
- Registry metadata read a `distTags` field and a top-level `version`, and npm returns neither, so the version shown was always wrong. The extension now reads `dist-tags.latest` and the version manifest.
- Scoped package URLs are now encoded correctly.
- `require()` detection never matched because of a corrupted regex (`$$` where `\(` was intended).
- TypeScript files often failed to parse with esprima. The new parser replaces it.
- Edits didn't re-validate a file within the cache window. The document cache is now keyed by document version.
- Validation could start before `package.json` dependencies had loaded, so declared packages briefly showed as missing.
- `excludeCommonFrameworks` and `excludeOtherExtensions` could not be turned off (`get(...) || true`).
- The exclude-glob conversion mangled `**` patterns.
- Statistics grew every time the same file was re-validated.
- Node built-ins (`fs`, `path`, `node:*`) are no longer sent to the npm registry.
- Trusting a package no longer hides malware or vulnerability advisories for it.
- Hover cards showed escaped package names inside code (`supabase\-js`).
- The sidebar's inline "Show Package Info" button passed the tree item instead of a package name and failed.
- The status bar and code lens no longer count informational (low-severity) findings as suspicious imports.
- Read-only documents such as git diff views are no longer validated.

### Changed

- The framework exclusions now skip only generated output (`.next`, `.nuxt`, `.svelte-kit`, …). Source folders named `react/`, `next/`, `lodash/` and so on were previously excluded from scanning.
- Package lookups run in parallel per document and concurrent requests are de-duplicated. The full packument is fetched only for little-used packages.
- Requires VS Code 1.82+ (Node 18 built-in `fetch`). Removed the `node-fetch`, `esprima`, `marked` and `semver` dependencies.

## [1.1.1] - 2025-05-01

- Framework import detection for React, Angular and Vue
- Configurable severity levels for framework imports

## [1.0.1] - 2025-04-25

- Support for CommonJS `require` statements
- Parallel workspace processing and statistics view

## [0.1.0] - 2025-04-21

- Initial release
