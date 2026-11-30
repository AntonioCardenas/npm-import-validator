<p align="center">
  <img src="resources/vscode-icon.png" width="96" alt="NPM Import Validator icon">
</p>

<h1 align="center">NPM Import Validator</h1>

<p align="center">
  <strong>Catch malicious npm packages in AI-written code before you install them.</strong>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=yeoudev.npm-import-validator"><img src="https://img.shields.io/visual-studio-marketplace/v/yeoudev.npm-import-validator?label=VS%20Marketplace&color=0a7bbb" alt="VS Marketplace version"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=yeoudev.npm-import-validator"><img src="https://img.shields.io/visual-studio-marketplace/i/yeoudev.npm-import-validator?color=0a7bbb" alt="Installs"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/VS%20Code-%E2%89%A5%201.82-blue" alt="VS Code 1.82 or newer">
</p>

---

AI assistants write `import` lines faster than anyone reviews them, and attackers know it. They publish packages whose names look right: `rеact` spelled with a Cyrillic `е`, `axois` instead of `axios`, or a name a model tends to hallucinate, registered before you run `npm install`.

NPM Import Validator checks every import as you type and tells you when a package isn't the one you meant.

## See it in action

```ts
import { jsx } from "rеact/jsx-runtime";      // ⛔ Homograph: Cyrillic 'е' (U+0435). Did you mean 'react'?
import axios from "axois";                     // ⛔ Typosquat of 'axios' · known malware (OSV)
import { createClient } from "supabase-js";    // ⛔ Missing scope. Did you mean '@supabase/supabase-js'?
const auth = await import("react-auth-helpers-pro-xyz-9000"); // ⚠️ Not found on npm
import { readFile } from "node:fs/promises";   // ✓ Node built-in, never sent to npm
import { Button } from "@/components/Button";  // ✓ Path alias, treated as local
```

These messages are shortened; the real ones carry more detail. The 💡 Quick Fix swaps a bad name for the real package and keeps the subpath (`rеact/jsx-runtime` → `react/jsx-runtime`).

## What it detects

| Attack | Example | Severity |
| --- | --- | --- |
| **Homograph**: a letter from another alphabet that looks identical | `rеact`, `lоdash`, `аxios` | Critical |
| **Invisible characters**: zero-width or bidi control characters, Punycode | `re​act`, `xn--…` | Critical |
| **Known malware**: OSV.dev `MAL-*` and GitHub malware advisories | `crossenv`, `axois` | Critical |
| **Typosquat**: one edit away from a popular package or one of your dependencies | `axois`, `lodahs`, `lucide-recat`, `react_dom` | High |
| **Scope confusion / combo-squat** | `supabase-js`, `axios-js`, `lodash-official` | High / Medium |
| **Slopsquat risk**: a brand-new or barely downloaded package that isn't in `package.json` | created 2 days ago, 12 downloads | High / Medium |
| **Install scripts** on a low-adoption package that isn't in `package.json` | `postinstall` hook | High |
| **Deprecated** package | `deprecated: "use X instead"` | Medium |

**Already installed?** It still warns. A typosquat that has already been installed (`npm i axois`) is flagged in your code *and* in `package.json`.

**False positives are rare.** Real packages that merely resemble a popular name (`preact`, `cuid`, `csv-parser`, `react-query`) are recognised. A look-alike with high download counts is shown as informational, not as a threat.

## Features

- **Diagnostics** on the exact package name, in JS/TS files and in `package.json`.
- **Quick Fixes**: replace the suspicious import, trust the package, or inspect it on Socket.dev.
- **Hover card**: security alerts with Unicode code points, plus downloads, creation date, license, maintainers, OSV advisories and links.
- **CodeLens** above each import, a `🛡 N Suspicious Imports` status bar item, and a **Security Warnings** group in the sidebar.
- **Live validation** while you type (debounced), on save and on open, or across the whole workspace on demand.

### What it understands

- `.js` `.jsx` `.ts` `.tsx` `.mjs` `.cjs` `.mts` `.cts` and `package.json`. In `package.json` it reads all four dependency sections, including `npm:` aliases.
- Static `import` statements, `import type`, multiline imports, `export … from`, `require()` and `import("…")`. Text inside comments and string or template literals is ignored.
- Node and runtime built-ins (`fs`, `node:*`, `bun:*`, `cloudflare:*`, …), which are never looked up.
- `tsconfig.json` / `jsconfig.json` path aliases, detected automatically.

## Install

- **VS Code:** search for **NPM Import Validator** in the Extensions view, or run:
  ```bash
  code --install-extension yeoudev.npm-import-validator
  ```
- **From source:**
  ```bash
  npm ci
  npx @vscode/vsce package   # produces npm-import-validator-<version>.vsix
  code --install-extension npm-import-validator-*.vsix
  ```

## Configuration

### Security

| Setting | Default | What it does |
| --- | --- | --- |
| `npmImportValidator.enableSecurityChecks` | `true` | Master switch for all security checks |
| `npmImportValidator.enableHomographDetection` | `true` | Look-alike letters, invisible or bidi characters, Punycode |
| `npmImportValidator.enableTyposquatDetection` | `true` | Misspellings, delimiter swaps, missing scopes, suspicious affixes |
| `npmImportValidator.enableTrustAnalysis` | `true` | Package age, downloads, install scripts, deprecation |
| `npmImportValidator.checkOsvVulnerabilities` | `true` | Malware and advisories from OSV.dev for the installed (or latest) version |
| `npmImportValidator.securitySeverityLevel` | `"error"` | Severity for critical and high findings (medium → warning, low → info) |
| `npmImportValidator.trustedPackages` | `[]` | Packages you've verified. The name checks skip them, but malware advisories still apply |
| `npmImportValidator.newPackageAgeThresholdDays` | `30` | Packages not in `package.json` that are younger than this count as a slopsquat risk |
| `npmImportValidator.minDownloadsThreshold` | `100` | Packages not in `package.json` with fewer monthly downloads than this count as a slopsquat risk |

<details>
<summary><strong>Validation, performance and exclusions</strong></summary>

| Setting | Default | What it does |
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

</details>

## Commands

| Command | Purpose |
| --- | --- |
| **Validate NPM Imports** | Validate the active file |
| **Validate NPM Imports in Workspace** / **Cancel NPM Import Validation** | Scan every supported file, or stop a scan |
| **Show NPM Package Info** | Package details and supply-chain signals |
| **Open NPM Package Page** / **Inspect Package on Socket.dev** | Open the package in your browser |
| **Trust Package in NPM Import Validator** | Add a package to `trustedPackages` |
| **Show All NPM Imports** / **Show NPM Import Validator Statistics** | Sidebar and statistics views |
| **Clear NPM Import Validator Cache** | Forget cached registry and advisory data |

## How it works

1. **Parse.** A tokenizer-based parser finds every external import and `package.json` dependency. It drops built-ins, relative paths and path aliases.
2. **Look up.** Each unique package is fetched once, in parallel:
   - from the npm registry: the latest manifest, monthly downloads, and the creation date (only for little-used packages);
   - from OSV.dev, for the version you have installed.
3. **Analyze.** The security engine checks three things:
   - look-alike names, by reducing Unicode confusables to plain ASCII;
   - misspellings, against 500+ popular packages and your own dependencies;
   - trust signals such as package age, downloads and install scripts.
4. **Report.** The results feed the diagnostics, Quick Fixes, hover, CodeLens, sidebar and status bar.

## Privacy

Only **package names** leave your machine, never source code. They go to:
- `registry.npmjs.org` for metadata;
- `api.npmjs.org` for download counts;
- `api.osv.dev` for advisories. You can turn this off with `checkOsvVulnerabilities`.

Offline, packages declared in `package.json` are still treated as present, and failed lookups are retried after five minutes.

## FAQ

**It flagged a package I actually want.** Use the **Trust** Quick Fix, or add the name to `npmImportValidator.trustedPackages`. Malware advisories will still be shown.

**Will it complain about my private or internal packages?** No, if they're declared in a `package.json` in the workspace. Monorepo package names are recognised too.

**Does it slow down the editor?** Results are cached per file version and per package, and lookups run in parallel. Only package names cross the network.

## Beyond npm

[`docs/ECOSYSTEM_AND_SECURITY_EVALUATION.md`](docs/ECOSYSTEM_AND_SECURITY_EVALUATION.md) assesses how the same approach applies to PyPI, crates.io, Go modules, JSR/Deno, Maven, NuGet and others. It also covers AI-agent config files (`mcp.json`, `npx -y`) and lays out a prioritized roadmap.

## Development

```bash
npm ci
npm run compile            # development bundle
npm run package            # production bundle
npm run lint
npm run test:unit          # fast headless tests: parser, security engine, OSV client
npm run test:integration   # drives the extension in a real VS Code (needs network)
```

The integration suite opens [`test-fixtures/vibe-app`](test-fixtures/vibe-app) in VS Code 1.82.0, the minimum supported version. Set `VSCODE_TEST_VERSION=stable` to run it against the current release. The fixture deliberately references real malicious packages, so **don't install it**.

The parser (`src/importParser.ts`), security engine (`src/securityAnalyzer.ts`, `src/security/`) and OSV client (`src/osvClient.ts`) have no `vscode` dependency. You can reuse them from a CLI or a pre-commit hook.

## Contributing

Issues and pull requests are welcome. Please run `npm run lint` and `npm run test:unit` before opening a PR, and add a test for any new detection rule.

## License

[MIT](LICENSE) © Antonio Cárdenas
