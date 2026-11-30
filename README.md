# NPM Import Validator

A VS Code extension that checks every npm import against the registry and flags the supply-chain attacks that target AI-assisted ("vibe-coded") apps: package names written with look-alike letters from other alphabets, misspelled names, AI-hallucinated names that someone has since registered, and known malware.

![Feature Overview](https://raw.githubusercontent.com/antoniocardenas/npm-import-validator/main/resources/vscode-icon.png)

## What it catches

| Attack | Example | Severity |
| --- | --- | --- |
| **Homograph**: a letter from another alphabet that looks identical | `rеact` (Cyrillic `е`, U+0435), `lоdash`, `аxios` | Critical |
| **Invisible characters**: zero-width or bidi control characters | `re​act` | Critical |
| **Known malware**: OSV.dev `MAL-*` and GitHub malware advisories | `crossenv`, `axois` | Critical |
| **Typosquat**: one edit away from a popular or project package | `axois`, `lodahs`, `experss`, `lucide-recat`, `react_dom`, `React` | High |
| **Scope confusion / combo-squat** | `supabase-js` → `@supabase/supabase-js`, `axios-js`, `lodash-official` | High / Medium |
| **Slopsquat risk**: an undeclared package that is brand new or barely downloaded | created 2 days ago, 12 downloads | High / Medium |
| **Install scripts** on an undeclared, low-adoption package | `postinstall` hook | High |
| **Deprecated** package | `deprecated: "use X instead"` | Medium |

Typosquats are still flagged when they are already in `package.json`. A vibe-coded app that ran `npm i axois` gets warned too. Legitimate packages are not flagged: a check of 341 widely used packages produced no false positives, and established packages with high download counts that merely resemble a popular name are downgraded to informational.

## How it shows up

- **Diagnostics** on the package name itself, for JS/TS imports and for `package.json` dependencies.
- **Quick Fixes** (`Ctrl+.` / `Cmd+.`):
  - *Replace suspicious import*: swaps `rеact/jsx-runtime` for `react/jsx-runtime` and keeps the subpath.
  - *Trust package*: adds the name to `npmImportValidator.trustedPackages`.
  - *Inspect on Socket.dev*.
- **Hover card**: security alerts (with Unicode code points for homographs), monthly downloads, creation date, license, maintainers, OSV advisories, and links to npm and Socket.dev.
- **CodeLens** above each import, a **status bar** counter (`$(shield) N Suspicious Imports`), and a **Security Warnings** group in the NPM Imports sidebar.

## What it parses

- `.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, `.cts` and `package.json` (all four dependency sections, including `npm:` aliases).
- Static `import` statements, TypeScript `import type`, multiline imports, `export … from`, `require()` and `import("…")`. Text inside comments and string or template literals is ignored.
- Node and runtime built-ins (`fs`, `node:fs/promises`, `bun:*`, `cloudflare:*`, …) are recognised and never sent to npm.
- `tsconfig.json` / `jsconfig.json` `compilerOptions.paths` aliases are detected automatically and treated as local imports.

## Commands

- **Validate NPM Imports**: validate the active file
- **Validate NPM Imports in Workspace** / **Cancel NPM Import Validation**
- **Show NPM Package Info**: package details plus supply-chain signals
- **Open NPM Package Page** / **Inspect Package on Socket.dev**
- **Trust Package in NPM Import Validator**
- **Show All NPM Imports** / **Show NPM Import Validator Statistics**
- **Clear NPM Import Validator Cache**

## Settings

### Security

| Setting | Default | Description |
| --- | --- | --- |
| `npmImportValidator.enableSecurityChecks` | `true` | Master switch for all security checks |
| `npmImportValidator.enableHomographDetection` | `true` | Look-alike letters, invisible/bidi characters, Punycode |
| `npmImportValidator.enableTyposquatDetection` | `true` | Misspellings, delimiter swaps, missing scopes, suspicious affixes |
| `npmImportValidator.enableTrustAnalysis` | `true` | Package age, downloads, install scripts, deprecation |
| `npmImportValidator.checkOsvVulnerabilities` | `true` | Query OSV.dev for malware and advisories affecting the installed (or latest) version |
| `npmImportValidator.securitySeverityLevel` | `"error"` | Severity for critical/high findings (medium → warning, low → info) |
| `npmImportValidator.trustedPackages` | `[]` | Names you have verified. They are skipped by the heuristic checks, but malware advisories still apply |
| `npmImportValidator.newPackageAgeThresholdDays` | `30` | Undeclared packages younger than this are a slopsquat risk |
| `npmImportValidator.minDownloadsThreshold` | `100` | Undeclared packages with fewer monthly downloads than this are a slopsquat risk |

### Validation

| Setting | Default | Description |
| --- | --- | --- |
| `npmImportValidator.validateOnSave` / `validateOnOpen` | `true` | When to validate |
| `npmImportValidator.validateOnType` | `true` | Re-validate while typing (debounced 500 ms) |
| `npmImportValidator.severityLevel` | `"warning"` | Severity for packages not found on npm |
| `npmImportValidator.frameworkSeverityLevel` | `"info"` | Severity for missing framework packages |
| `npmImportValidator.ignoredPackages` | framework list | Packages (or `*` patterns) classified as framework packages |
| `npmImportValidator.pathAliases` | `["@/", "~"]` | Extra local alias prefixes (tsconfig paths are added automatically) |
| `npmImportValidator.cacheTimeout` | `86400` | Seconds to cache registry data |
| `npmImportValidator.maxFilesToProcess` / `processingBatchSize` | `1000` / `20` | Workspace scan limits |
| `npmImportValidator.excludePatterns` / `customExcludePatterns` | `["**/node_modules/**"]` / `[]` | Globs to skip |
| `npmImportValidator.excludeCommonFrameworks` / `excludeReactNextjs` | `true` | Skip generated output (`.next`, `.nuxt`, `.svelte-kit`, …) |

## Network & privacy

The extension sends **package names only**, never your source code, to three places:
- `registry.npmjs.org` for metadata;
- `api.npmjs.org` for download counts;
- `api.osv.dev` for advisories. You can turn this off with `checkOsvVulnerabilities`.

When the network is unavailable, packages declared in `package.json` are still treated as present, and failed lookups are retried after five minutes.

## Beyond npm

[`docs/ECOSYSTEM_AND_SECURITY_EVALUATION.md`](docs/ECOSYSTEM_AND_SECURITY_EVALUATION.md) assesses how the same approach applies to PyPI, crates.io, Go modules, JSR/Deno, Maven, NuGet and others. It also covers AI-agent config files (`mcp.json`, `npx -y`) and lays out a prioritized roadmap.

## Development

```bash
npm install
npm run compile     # development bundle
npm run package     # production bundle
npm run lint
npm run test:unit   # headless Mocha tests for the parser, security engine and OSV client
npm run test:integration   # drives the extension in a downloaded VS Code (needs network)
```

The integration suite opens `test-fixtures/vibe-app` in VS Code 1.82.0, the minimum supported version. Set `VSCODE_TEST_VERSION=stable` to run it against the current release. It checks diagnostics, hovers, code lenses, the homograph Quick Fix (including live re-validation), `package.json` validation and the trust flow against the live npm registry and OSV.dev.

The parser (`src/importParser.ts`), security engine (`src/securityAnalyzer.ts`, `src/security/`) and OSV client (`src/osvClient.ts`) have no `vscode` dependency. You can reuse them from a CLI or a pre-commit hook.

## Requirements

- VS Code 1.82 or newer. The extension uses the built-in `fetch` that ships with VS Code's Node 18 runtime.
- Internet access for live registry and OSV lookups.

## License

MIT
