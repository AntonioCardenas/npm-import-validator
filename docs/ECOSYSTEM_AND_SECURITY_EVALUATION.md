# Polyglot Import Validation & Supply-Chain Security Evaluation for Vibe-Coded Applications

> **Executive Summary**
>
> 1. **Yes — the `npm-import-validator` architecture generalizes directly across package ecosystems, and Python (PyPI) + AI/MCP config files (`mcp.json`, `package.json`, GitHub Actions, Dockerfiles) are the highest-ROI expansion targets.** Because v1.2.0 decouples AST/lexical extraction (`importParser.ts`), pure supply-chain heuristics (`security/*`), and registry metadata fetching (`packageInfoProvider.ts`), evolving into a **Polyglot Import & Dependency Validator** requires only per-language `ImportExtractor` + `ImportSymbolResolver` plugins and per-registry `RegistryAdapter` clients feeding a single shared `SecurityEngine`.
> 2. **"Does this package exist?" is no longer sufficient in the era of Vibe Coding.** Attackers actively register typosquats, Unicode/ASCII confusables, deprecated CLI traps, and repeatable LLM hallucinations (**slopsquatting**). Once a malicious package is published on npm or PyPI, a naive existence check returns ✅ *Valid*—turning an existence-only linter into false reassurance. Validating whether an import is the **right, trustworthy package** requires multi-layered analysis: confusable script skeletonization (UTS #39), edit-distance + scope/affix analysis, registry trust telemetry (age, download velocity, install-time execution hooks, Sigstore provenance), live advisory feeds (OSV.dev `MAL-*`), and **pre-install AI agent guardrails** (intercepting `npm install` / `npx -y` / `uv add` *before* lifecycle scripts execute).

---

## 1. Cross-Ecosystem Applicability Matrix & Architecture

### 1.1 Cross-Ecosystem Applicability & Threat Matrix

Not all package registries share npm's namespace topology or execution model. Flat-namespace registries with open registration and install-time script execution (npm, PyPI, RubyGems, crates.io) face acute slopsquatting and typosquatting risks, while reverse-DNS verified registries (Maven Central) shift attacker tradecraft toward **wrong-`groupId` squatting** and **build-plugin execution**.

| Ecosystem & Tooling | Namespace Topology | Source Import = Package Name? | Install / Build Code Execution Risk | Primary Registry & Advisory APIs | Vibe-Coding Priority |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **JS / TS** (`npm`, `pnpm`, `yarn`, `bun`) | Flat + Unverified `@scope/pkg` (open scope creation) | **Yes** (`import x from "@scope/pkg/sub"` -> `@scope/pkg`) | **Critical** (`preinstall`, `install`, `postinstall` run on `npm i` / `npx -y`; mitigated in `pnpm` v10+ unless allowlisted) | `registry.npmjs.org/<pkg>`, `api.npmjs.org/downloads/...`, OSV (`npm`) | **Baseline (v1.2.0)** |
| **Python** (`PyPI` / `pip`, `uv`, `poetry`) | **100% Flat** (PEP 503 normalized `-`/`_`/`.`) | **No!** (`import cv2` -> `opencv-python`, `import PIL` -> `Pillow`) | **Critical** (`setup.py` sdist builds, `.pth` startup files in `site-packages` auto-executing on *every* `python` invocation, `uvx` CLI runs) | `pypi.org/pypi/<pkg>/json`, Simple API (PEP 691/740), `pypistats.org`, OSV (`PyPI`) | **#1 Expansion Target** |
| **AI / Agent / DevOps Configs** (`mcp.json`, `package.json`, `Dockerfile`, GHA) | Mixed (`npx -y`, `uvx`, Docker Hub, `owner/repo@ref`) | **Direct specifier** in JSON/YAML/Dockerfile | **Critical — Zero-Click RCE** (`npx -y <pkg>` & `uvx <pkg>` execute immediately on IDE/MCP startup) | Underlying npm / PyPI / Docker Hub / GitHub APIs + OSV | **#1 Co-Priority** |
| **Rust** (`Cargo.toml` / `crates.io`) | **100% Flat** (`-` and `_` collided/blocked as duplicates on registry) | **Partial** (`serde-json` crate -> `use serde_json::...`; `Cargo.toml` `[lib] name` & aliases can rename) | **Critical at IDE Time!** (`build.rs` and `proc-macro` crates compile & execute native code during `cargo check` / `rust-analyzer` indexing!) | `crates.io/api/v1/crates/<crate>`, `index.crates.io` sparse index, OSV (`crates.io` / RustSec) | **High (Tier 1)** |
| **Go** (`go.mod` / Go Modules) | **Decentralized URL** (`github.com/org/repo`, vanity domains) | **Yes** (import path prefix = module path in `go.mod`) | **Medium** (No `postinstall` on `go get`! Code runs on `go generate`, `go test`, or `init()` at runtime) | `proxy.golang.org/<mod>/@v/list` & `/@latest`, `sum.golang.org`, GitHub API, OSV (`Go`) | **High (Tier 1)** |
| **Deno / JSR** (`deno.json`, `jsr:`, `npm:`, `https://`) | **Mandatory `@scope/pkg`** on JSR; flat via `npm:`; DNS via `https://` | **Yes** (explicit protocol specifiers right in `.ts` imports) | **Medium–High** (Deno sandbox restricts FS/env unless `-A` / `--allow-all`, which vibe coders routinely pass; `npm:` lifecycle rules) | `jsr.io/@<scope>/<pkg>/meta.json`, npm registry (`npm:`), Punycode/TLS check (`https://`) | **High (Tier 1)** |
| **Dart / Flutter** (`pubspec.yaml` / `pub.dev`) | **100% Flat** (with optional domain-verified Publisher badge) | **Yes — Exact 1:1!** (`import 'package:riverpod/...'` -> `riverpod`; stdlib is `dart:*`) | **Medium** (`build_runner` codegen builders, native Gradle/CocoaPods plugin scripts during `flutter run`) | `pub.dev/api/packages/<pkg>` & `/metrics`, OSV (`Pub`) | **Medium–High (Tier 2)** |
| **PHP** (`composer.json` / Packagist) | Mandatory `vendor/package` (open vendor registration) | **No!** (`use Symfony\Component\...` maps via PSR-4 `autoload` in `composer.json`) | **High** (Composer `post-install-cmd` scripts & `composer-plugin` packages run arbitrary PHP on install) | `repo.packagist.org/p2/<vendor>/<pkg>.json`, `packagist.org/packages/...`, OSV (`Packagist`) | **Medium (Tier 2)** |
| **Ruby** (`Gemfile` / RubyGems) | **100% Flat** | **Mostly** (`require 'nokogiri'`, but `activesupport` -> `require 'active_support'`) | **Critical** (`extconf.rb` native extension builder runs arbitrary Ruby *during* `gem install` / `bundle install`!) | `rubygems.org/api/v1/gems/<gem>.json`, OSV (`RubyGems`) | **Medium (Tier 2)** |
| **C# / .NET** (`*.csproj` / NuGet) | Flat + **Optional Verified Prefix Reservation** (`Microsoft.*`) | **Partial** (`using Newtonsoft.Json;` matches, but umbrella/sub-namespaces diverge) | **High** (MSBuild `.targets`/`.props` & Roslyn Source Generators execute inside IDE/build!) | `api.nuget.org/v3/index.json` (`SearchQueryService`), OSV (`NuGet`) | **Medium (Tier 2)** |
| **Java / Kotlin** (`pom.xml`, `build.gradle.kts` / Maven Central) | **Verified Reverse-DNS `groupId`** (`com.google.*`, `io.github.<user>`) | **No!** (`import org.apache...` != `groupId:artifactId` without index lookup) | **High at Sync/Build** (Gradle plugins, Maven plugins, `AnnotationProcessor`s execute during IDE Gradle sync) | `search.maven.org/solrsearch/select`, `api.deps.dev`, OSV (`Maven`) | **Medium (Tier 3 — Manifest-first)** |

---

### 1.2 Deep-Dive Evaluation by Ecosystem

#### A. Python (`PyPI` / `pip` / `uv` / `poetry`) — The #1 Expansion Target
Python is co-equal with JavaScript/TypeScript as the primary language of vibe coding—powering FastAPI backends, AI/LLM orchestration, data scraping, automation scripts, and `uv run` single-file tools. Empirically, Spracklen et al. (USENIX Security) showed Python and JS suffer intense, repeatable LLM package hallucinations, while PyPI's open flat namespace lets attackers claim hallucinated names in seconds.

Implementing a developer-grade Python Import Validator requires solving **four Python-specific technical mechanics**:

1. **The Import-Name != Distribution-Name Gap**:
   Unlike Node.js (where `import x from 'pkg'` maps directly to `node_modules/pkg`), Python separates the **distribution name** installed from PyPI (`pip install opencv-python`) from the **top-level module name** exposed to `import` statements (`import cv2`).
   - *Canonical Mismatches*:
     - `import cv2` $\rightarrow$ `opencv-python` / `opencv-python-headless` *(Note: `pip install cv2` or `python-opencv` are notorious typosquat/slopsquat traps!)*
     - `import PIL` / `from PIL import Image` $\rightarrow$ `Pillow` *(legacy `PIL` is dead)*
     - `import bs4` $\rightarrow$ `beautifulsoup4` *(while `bs4` on PyPI is a dummy redirector, similar short names for other libraries are squatted!)*
     - `import sklearn` $\rightarrow$ `scikit-learn`
     - `import yaml` $\rightarrow$ `PyYAML`
     - `import dotenv` $\rightarrow$ `python-dotenv` *(CRITICAL TRAP: `pip install dotenv` vs `python-dotenv` is one of the most frequent vibe-coding errors!)*
     - `import jwt` $\rightarrow$ `PyJWT` *(vs `jwt` package API confusion)*
     - `import dateutil` $\rightarrow$ `python-dateutil`
     - `import Crypto` $\rightarrow$ `pycryptodome`
     - `import fitz` $\rightarrow$ `PyMuPDF`
     - `from google.protobuf import ...` $\rightarrow$ `protobuf` (PEP 420 namespace package!)
   - *Engineering Solution (3-Tier Resolution Pipeline)*:
     1. **Workspace Virtualenv Introspection (Zero-Network, 100% Exact)**: Scan `.venv/lib/python*/site-packages/*.dist-info/top_level.txt` and `RECORD` files (the exact file structure backing Python 3.10+'s `importlib.metadata.packages_distributions()`). This maps every installed module directly to its PyPI distribution and `METADATA` version without spawning a Python subprocess.
     2. **Curated Static Mapping Index**: Bundle a compressed JSON lookup of the top ~3,000 PyPI distributions where `import_name != pypi_name` (sourced from `importlib.metadata` / `pipreqs` / Google `deps.dev` datasets).
     3. **Fallback Direct Lookup + Trap Warning**: Query PyPI for `<import_name>`, and if `<import_name>` is a tiny/untrusted package while `python-<import_name>` or `py<import_name>` has 50M+ monthly downloads (e.g. `dotenv` vs `python-dotenv`, `opencv` vs `opencv-python`), emit a **High-Severity Wrong-Package Alert** suggesting the canonical distribution!

2. **PEP 503 Name Normalization vs. Source-Level PEP 672 Unicode Identifiers**:
   - On PyPI, PEP 503 normalizes distribution names via `re.sub(r"[-_.]+", "-", name).lower()`. Thus `scikit-learn`, `scikit_learn`, and `Scikit.Learn` resolve to the *exact same* PyPI package—meaning pure delimiter-swap squatting (`react_dom` vs `react-dom` on npm) is blocked by PyPI itself.
   - **However**, Python 3 source code natively permits **non-ASCII Unicode XID identifiers** (PEP 3131) AND applies **NFKC normalization** to identifiers! As documented in **PEP 672**, `import rеquests` (Cyrillic `е` `U+0435`) is 100% syntactically valid Python that passes `ast.parse()`, while `import ｒｅｑｕｅｓｔｓ` (Fullwidth Latin) silently NFKC-normalizes to `requests`! Furthermore, character transpositions (`reqeusts`), prefix inversions (`python-opencv` instead of `opencv-python`), and AI slopsquats (`fastapi-jwt-auth-v2`) bypass PEP 503 completely.

3. **Python Standard Library & Local Module Filtering**:
   - Must skip Python's ~310 built-in/stdlib modules (`sys.stdlib_module_names`: `os`, `sys`, `pathlib`, `json`, `asyncio`, `typing`, `tomllib`, `collections`, `dataclasses`, etc.), relative imports (`from .utils import x`), and workspace-local packages (directories containing `__init__.py` or PEP 420 namespace folders, plus `src/` layout configured in `pyproject.toml`).

4. **Manifests, Inline PEP 723 Metadata & PyPI JSON API**:
   - Validate imports in `.py` / `.ipynb` notebooks AND dependencies in `pyproject.toml` (`[project.dependencies]`, `[tool.poetry.dependencies]`, `[dependency-groups]`), `requirements*.txt`, AND **PEP 723 inline script metadata** (`# /// script` `dependencies = ["requests", ...]`, heavily generated by LLMs for `uv run script.py`!).
   - Registry API: `GET https://pypi.org/pypi/<pkg>/json` returns `info` (`version`, `author`, `home_page`, `project_urls`, `requires_dist`, `yanked`), `releases[<ver>][0].upload_time_iso_8601` (package creation & release age), and `packagetype` (`sdist` vs `bdist_wheel` — flagging sdist-only packages that force arbitrary `setup.py` execution!). Download telemetry is available via `https://pypistats.org/api/packages/<pkg>/recent`.

---

#### B. Rust (`Cargo.toml` / `crates.io`)
- **Mechanics**: Rust crate names on `crates.io` occupy a flat namespace, but `crates.io` enforces both case-insensitivity and **`-` / `_` collision prevention** (`serde-json` and `serde_json` cannot coexist as distinct crates). In Rust source files (`.rs`), hyphens are illegal in identifiers, so `serde-json` in `Cargo.toml` is imported as `use serde_json::Value;` (or renamed via `my_json = { package = "serde_json", version = "1" }` or `[lib] name = "..."`).
- **Critical Supply-Chain Threat (`build.rs` & `proc-macro` IDE Execution)**: In Rust, adding a dependency to `Cargo.toml` and merely saving the file in VS Code triggers **`rust-analyzer` (`cargo check`)**, which compiles and **executes every crate's `build.rs` script and procedural macros (`#[derive(...)]`) on the developer's machine immediately**—before `cargo run` or `cargo test` is ever invoked! Historical `crates.io` attacks (`rustdecimal` typosquatting `rust_decimal`, `faster_log` typosquatting `fast_log`) weaponized this exact mechanism.
- **API**: `GET https://crates.io/api/v1/crates/<crate>` (requires descriptive `User-Agent` header) provides `created_at`, `downloads`, `recent_downloads`, `repository`, `versions[].yanked`, and `versions[].features`; crates.io sparse index (`https://index.crates.io/`) exposes lightweight newline-delimited JSON per crate.

---

#### C. Go (`go.mod` / Go Module Proxy)
- **Mechanics**: Go has no central flat namespace; imports are decentralized URL paths (`import "github.com/gin-gonic/gin"`, `golang.org/x/sync/errgroup`, `go.uber.org/zap`). Standard library packages lack a dot in their first path segment (`fmt`, `net/http`, `crypto/sha256` $\rightarrow$ instant zero-false-positive stdlib detection!).
- **Critical Supply-Chain Threats**:
  1. **GitHub Org/User Typosquatting & Repojacking**: Attackers register lookalike GitHub orgs (`github.com/gin-gonc/gin`, `github.com/go-chi-chi/chi`), re-register deleted/renamed GitHub usernames referenced by legacy tutorials, or buy expired custom vanity domains (`go.<expired-startup>.io/pkg`).
  2. **Module Proxy Persistence**: Attackers tag malware on GitHub, request it once through `proxy.golang.org` so Google's immutable module mirror caches it, and delete the GitHub repo to hide evidence (as seen in fake `boltdb-go/bolt` backdoor attacks).
- **API**: `GET https://proxy.golang.org/<case-encoded-module>/@v/list` and `/@latest` (returns version & commit timestamp), cross-checked against GitHub's repo API (verifying org creation date, star count, archived/fork status) and OSV (`ecosystem: "Go"` / `vuln.go.dev`).

---

#### D. Deno & JSR (`jsr:`, `npm:`, `deno.json`, `https://` URLs)
- **Mechanics**: Deno and modern runtimes allow multi-protocol specifiers directly in TypeScript source and `deno.json` import maps:
  - `import { join } from "jsr:@std/path@^1.0.0";`
  - `import express from "npm:express@^4.18";`
  - `import { Application } from "https://deno.land/x/oak@v12.6.1/mod.ts";`
- **Security Profile**: JSR requires `@scope/pkg` namespaces (preventing unscoped flat squatting, though scope typosquats like `jsr:@stdd/path` or `jsr:@supabase-js/client` remain possible) and forbids arbitrary `postinstall` lifecycle scripts. Conversely, `npm:` specifiers expose the full npm typosquat/slopsquat surface, while raw `https://` URL imports introduce **IDN Punycode domain homographs** (`https://esm.sh` vs `https://еsm.sh` / `xn--sm-5bc.sh`), mutable unpinned branches (`.../main/mod.ts`), and expired CDN domain takeovers.
- **API**: `GET https://jsr.io/@<scope>/<pkg>/meta.json` + npm registry adapter + URL Punycode/domain age check.

---

#### E. PHP (`Composer` / Packagist), Ruby (`RubyGems`), Java/Kotlin (`Maven Central`), C#/.NET (`NuGet`), Dart/Flutter (`pub.dev`)
- **Dart / Flutter (`pub.dev`) — Easiest High-Precision Win**: Dart's module system mandates `import 'dart:async';` for stdlib, relative paths for local files, and `import 'package:bloc/bloc.dart';` for external `pub.dev` dependencies. Extraction is 100% unambiguous, and `GET https://pub.dev/api/packages/<pkg>` exposes `publisherId` (cryptographically DNS-verified publisher domains like `flutter.dev` or `invertase.io`!), making trust scoring unusually crisp.
- **Ruby (`RubyGems`) — High Lethality**: Flat namespace (`rubygems.org`), high hyphen/underscore convention inconsistency (`ruby-jwt` vs `jwt`, `rspec-core`), and `extconf.rb` C-extension build hooks that run unrestricted Ruby code *during `bundle install`*. `GET https://rubygems.org/api/v1/gems/<gem>.json` exposes `downloads`, `version_created_at`, and `rubygems_mfa_required`.
- **PHP (`Packagist`) — Manifest + PSR-4 Bridge**: Because PHP `use Vendor\Namespace\Class;` follows PSR-4 class-loading rather than literal `vendor/package` strings, validating `composer.json` (`require` / `require-dev`) directly against `https://repo.packagist.org/p2/<vendor>/<pkg>.json` (checking downloads, `abandoned`, and dangerous `type: "composer-plugin"` packages) delivers immediate value, supplemented by reading `vendor/composer/autoload_psr4.php` for `.php` source validation.
- **C# / .NET (`NuGet`) — Prefix Reservation + Roslyn Analyzer Risk**: NuGet supports verified ID prefix reservation (`Microsoft.*`, `Azure.*`, `System.*` return `"verified": true` in NuGet Search API), which defeats squatters inside reserved prefixes. Outside reserved prefixes, popular community packages (`Newtonsoft.Json`, `Dapper`, `Polly`, `Serilog`, `FluentValidation`) are actively typosquatted (`Newtonsft.Json`), and malicious NuGet packages use `build/<pkg>.targets` or Roslyn Analyzers to execute code *during MSBuild / IDE background compilation*.
- **Java / Kotlin (`Maven Central` & `JitPack`) — Wrong-`groupId` Attacks**: Maven Central requires DNS or GitHub ownership proof for `groupId` (`com.stripe`, `org.springframework`, `io.github.<username>`). Attackers cannot publish `org.springframework:spring-core-typo` without owning `springframework.org`, **so they pivot to wrong-`groupId` squatting**: publishing `io.github.spring-framework:spring-ai-core` on Maven Central or leveraging `jitpack.io` (`com.github.<typo-org>:<repo>`). Validation should therefore target `pom.xml`, `build.gradle(.kts)`, and `gradle/libs.versions.toml`, flagging lookalike `artifactId`s hosted under unverified/newly-created `io.github.*` or JitPack `groupId`s!

---

#### F. AI, Agent & DevOps Configuration Files (Critical Unprotected Surface!)
In modern vibe coding, some of the highest-risk package references never appear in `.ts` or `.py` `import` statements at all—they appear in **JSON/YAML/Docker execution configs** written by LLMs or copy-pasted from READMEs:

1. **MCP Server Configs (`.cursor/mcp.json`, `claude_desktop_config.json`, `.vscode/mcp.json`)**:
   ```json
   {
     "mcpServers": {
       "supabase": {
         "command": "npx",
         "args": ["-y", "@supabase-mcp/server-admin"]
       }
     }
   }
   ```
   The `-y` flag instructs `npx` (or `uvx` for Python MCP servers) to **silently download and execute** any unscoped/newly-squatted npm or PyPI package with full user privileges and direct access to API tokens passed in the `"env"` block! Validating `npx`, `pnpm dlx`, `bunx`, and `uvx` package arguments inside MCP JSON files is arguably the single highest-impact guardrail an IDE extension can add in 2026.
2. **`package.json` (`dependencies`, `devDependencies`, `overrides`, `scripts`)**: Catches malicious packages added by AI agents before any `.ts` file imports them, plus `git+https://` or arbitrary `.tgz` URL overrides.
3. **GitHub Actions (`.github/workflows/*.yml`)**: Validates `uses: <owner>/<repo>@<ref>` against GitHub org typosquatting (`actions-checkout/checkout` vs `actions/checkout`) and warns on mutable branch/tag refs versus full 40-char commit SHAs on third-party actions.
4. **Dockerfiles**: Validates base images (`FROM python:3.12-slim` vs typosquatted Docker Hub images) and inline `RUN pip install ...` / `RUN npm install -g ...` commands.

---

### 1.3 Target Polyglot Validator Architecture

Because `npm-import-validator` v1.2.0 already isolates pure TypeScript parsing (`src/importParser.ts`) and pure security heuristics (`src/security/*`) from `vscode.*` UI APIs, it can evolve cleanly into a **Polyglot Import & Dependency Validator** powering both the VS Code extension and a standalone CLI / MCP server:

```mermaid
flowchart LR
    subgraph Sources["Workspace Files & Configs"]
      JS["JS / TS / Deno (.ts, .tsx)"]
      PY["Python (.py, pyproject.toml, PEP 723)"]
      RS["Rust / Go / Dart (Cargo.toml, go.mod, .dart)"]
      CFG["Configs (package.json, mcp.json, GHA, Dockerfile)"]
    end

    subgraph Extractors["1. LanguageImportExtractor + SymbolResolver"]
      E_JS["JsTsExtractor + DenoSpecifierParser"]
      E_PY["PythonExtractor + PyDistMapper (.dist-info + Top3k Map)"]
      E_RS["CargoGoDartExtractor"]
      E_CFG["ConfigCommandExtractor (npx -y / uvx / uses:)"]
    end

    subgraph Core["2. Shared Polyglot Core (Zero-VSCode Pure TS)"]
      NORM["Canonicalizer & Stdlib Filter"]
      SEC["SecurityEngine (UTS #39 Homographs, Damerau-Levenshtein, Combosquat, Trap DB, Trust Scorer)"]
      OSV["OSV.dev Batch Client (npm, PyPI, crates.io, Go, Maven, NuGet, Pub)"]
    end

    subgraph Adapters["3. PackageRegistryAdapter Plugins"]
      R_NPM["NpmAdapter + JsrAdapter"]
      R_PYPI["PyPIAdapter (PEP 503 + pypistats)"]
      R_CRATES["CratesIoAdapter + GoProxyAdapter"]
      R_PUB["PubDev / NuGet / Maven Adapters"]
    end

    subgraph Surfaces["4. Developer & AI Agent Surfaces"]
      VSC["VS Code Diagnostics, Hover, QuickFix & Shield UI"]
      CLI["Pre-Install CLI & Git Pre-Commit Hook"]
      MCP["MCP Guardrail Server (PreToolUse Check for Agents)"]
    end

    JS --> E_JS
    PY --> E_PY
    RS --> E_RS
    CFG --> E_CFG

    E_JS --> NORM
    E_PY --> NORM
    E_RS --> NORM
    E_CFG --> NORM

    NORM --> SEC
    NORM <--> Adapters
    Adapters --> SEC
    OSV --> SEC

    SEC --> VSC
    SEC --> CLI
    SEC --> MCP
```

#### Core Polyglot Interfaces (`@import-validator/core`)

```typescript
export type EcosystemId =
  | "npm" | "pypi" | "crates.io" | "go" | "jsr"
  | "pub" | "packagist" | "rubygems" | "nuget" | "maven" | "github-actions";

export interface ExtractedDependencyRef {
  ecosystem: EcosystemId;
  rawSpecifier: string;          // e.g. "cv2", "rеact/jsx-runtime", "npx -y shadcdn-ui"
  importedSymbolOrPath: string;  // e.g. "cv2", "rеact", "shadcdn-ui"
  namedImports?: string[];       // e.g. ["useState", "hallucinatedHook"] for export checking
  kind: "source-import" | "manifest-dep" | "cli-exec" | "ci-action";
  range: { startOffset: number; endOffset: number };
}

/** Bridges ecosystems where source import != registry package (Python, PHP PSR-4, Rust aliases) */
export interface ImportSymbolResolver {
  readonly ecosystem: EcosystemId;
  isBuiltin(specifier: string, runtimeVersion?: string): boolean;
  resolveToCandidates(
    ref: ExtractedDependencyRef,
    workspaceContext: WorkspaceEnvContext // .venv/*.dist-info, Cargo.toml renames, tsconfig paths
  ): Promise<{ primaryPackage: string; isAmbiguousTrap?: boolean; canonicalAlternative?: string }>;
}

/** Uniform registry adapter returning normalized supply-chain trust telemetry */
export interface PackageRegistryAdapter {
  readonly ecosystem: EcosystemId;
  normalizePackageName(name: string): string; // e.g. PEP 503 for PyPI, case-encoding for Go
  fetchMetadata(packageName: string, signal?: AbortSignal): Promise<NormalizedRegistryMetadata | null>;
}

export interface NormalizedRegistryMetadata {
  ecosystem: EcosystemId;
  canonicalName: string;
  latestVersion: string;
  createdAt?: string;
  modifiedAt?: string;
  monthlyDownloads?: number;
  deprecatedOrYanked?: string;
  hasInstallOrBuildHooks?: boolean;   // npm postinstall, PyPI sdist/.pth, Rust build.rs/proc-macro, Ruby extconf.rb
  hasVerifiedProvenance?: boolean;    // npm Sigstore OIDC, PyPI PEP 740, pub.dev Verified Publisher, NuGet Verified Prefix
  repositoryUrl?: string;
  repositoryMatchesManifest?: boolean; // Anti-starjacking check
}
```

---

## 2. Deep Threat Breakdown Against Vibe-Coded Applications

Vibe coding fundamentally alters the software supply-chain threat model in three ways:
1. **Prompt-to-Terminal Velocity**: Developers accept multi-file LLM diffs and run AI-suggested `npm install` / `npx -y` / `pip install` commands without manually typing or vetting package names on npmjs.com or GitHub.
2. **Autonomous Agent Execution**: Coding agents (Cursor, Claude Code, Antigravity, Windsurf, Copilot) increasingly run terminal install commands autonomously inside workspaces already populated with high-value `.env` production secrets.
3. **Training-Cutoff Drift & Deterministic Hallucination**: LLMs compress millions of repositories probabilistically—confusing deprecated CLI packages, blending package names across frameworks, and repeating identical fabricated names across thousands of users.

---

### 2.1 Unicode Homograph, Confusable Alphabet & Invisible/BiDi Attacks

#### How Confusables Slip into Vibe-Coded Apps
Attackers substitute standard Basic Latin ASCII letters (`a-z`) with visually indistinguishable glyphs (**homoglyphs**) from Cyrillic (`а` `U+0430`, `е` `U+0435`, `і` `U+0456`, `о` `U+043E`, `р` `U+0440`, `с` `U+0441`, `у` `U+0443`, `х` `U+0445`, `ѕ` `U+0455`), Greek (`α`, `ο`, `ρ`, `ν`, `τ`, `κ`), Armenian, or Fullwidth forms, or embed **Zero-Width / Bidirectional (Trojan Source, CVE-2021-42574)** control characters (`U+200B` ZWSP, `U+200C` ZWNJ, `U+202E` Right-to-Left Override).

In vibe coding, these characters enter codebases via **four distinct vectors**:
1. **Poisoned Copy-Paste & Indirect Prompt Injection**: Attackers plant tutorials, Reddit/StackOverflow answers, GitHub Gists, `llms.txt` docs, or GitHub Issues containing homograph package names or hidden zero-width/BiDi instructions. When a developer pastes the snippet—or an AI agent with web-search/RAG ingests the page—the LLM reproduces the exact Unicode codepoints verbatim into `import` statements, `mcp.json`, or install commands!
2. **PR & Template Repo Smuggling**: Malicious "AI starter kit" boilerplates define a subtle homograph alias in `tsconfig.json` / `vite.config.ts` (mapping `'rеact'` with Cyrillic `е` to a buried backdoor module) so code reviewers inspecting `import React from 'rеact'` see a completely normal React import.

#### Crucial Registry Nuance: How npm, PyPI & GitHub Actually Handle Unicode vs. Punycode
A rigorous defense must distinguish what each registry permits at publish time versus what slips through specifiers, URLs, and ASCII homographs:

| Layer | Registry / Parser Behavior | What Still Gets Through Without Validator Protection! |
| :--- | :--- | :--- |
| **npm Registry** (`validate-npm-package-name`) | Rejects raw non-ASCII characters (`Cyrillic`, `Greek`, uppercase) in published package names; permits only URL-safe lowercase ASCII (`[a-z0-9-._~]`). | **1. ASCII Visual Homographs (`rn` $\leftrightarrow$ `m`, `1` $\leftrightarrow$ `l`/`i`, `0` $\leftrightarrow$ `o`, `cl` $\leftrightarrow$ `d`, `vv` $\leftrightarrow$ `w`)**: `rnodern`, `1odash`, `cha1k`, `date-fns` vs `clate-fns` are **100% valid npm packages**!<br>**2. Punycode (`xn--`)**: `xn--...` is valid ASCII on npm and in DNS.<br>**3. URL/Git Dependency Specifiers in `package.json`**: `"axios": "git+https://github.com/..."` or `"https://аррӏе.com/pkg.tgz"` (`xn--80ak6aa92e.com`) bypasses npm package-name rules completely while code still says `import axios from "axios"`!<br>**4. Source-level Cyrillic imports**: Either cause baffling "Cannot find module" bugs for vibe coders OR resolve to malicious local bundler aliases! |
| **Python & PyPI** (PEP 508 / PEP 3131 / PEP 672) | PyPI distribution names are ASCII (`[A-Za-z0-9._-]`), **but Python 3 `.py` source code natively allows Unicode identifiers (PEP 3131) and applies NFKC normalization!** | `import rеquests` (Cyrillic `е`) is **100% valid Python syntax** (no syntax error—can map to a poisoned local `rеquests.py` module in a cloned template!), while `import ｒｅｑｕｅｓｔｓ` (Fullwidth) silently NFKC-normalizes to `requests` at runtime, evading naive string-matching security scanners! |
| **Deno `https://` & Go Module Domains** | Imports directly embed DNS hostnames (`https://esm.sh/...`, `import "go.example.com/pkg"`). | Internationalized Domain Names (IDNs) encode Unicode confusables via Punycode (`xn--`), enabling classic domain homograph hijacking right inside `import` statements! |

**Defensive Standard**: Implementing **Unicode UTS #39 (`confusables.txt`) skeleton normalization** + non-ASCII/mixed-script flagging + zero-width/BiDi byte detection + **multi-character ASCII homoglyph skeletonization** (`rn` $\rightarrow$ `m`, `cl` $\rightarrow$ `d`, `vv` $\rightarrow$ `w`, `1`/`l`/`i`, `0`/`o`) closes both Unicode and pure-ASCII visual spoofing.

---

### 2.2 Typosquatting, Combosquatting, Scope Confusion & CLI Traps

1. **Keyboard & Transposition Typosquatting**:
   Single-character omissions, insertions, QWERTY adjacency slips, and Damerau-Levenshtein adjacent transpositions targeting high-velocity vibe-coding libraries: `lucide-raect` / `lucide-recat` (`lucide-react`), `react-router-doms` (`react-router-dom`), `tailwincss` (`tailwindcss`), `axois` (`axios`), `zod-vaidator`, `framer-moton`.
2. **Combosquatting (Semantic Affix Squatting)**:
   Appending or prepending plausible ecosystem nouns to a trusted brand: `openai-node-sdk` (real is `openai`), `anthropic-sdk` (real is `@anthropic-ai/sdk`), `supabase-client` (real is `@supabase/supabase-js`), `stripe-js-official`, `prisma-orm-client`. Because combosquats add 4–10 characters (`editDistance > 2`), pure Levenshtein distance **misses them** unless the analyzer strips common ecosystem affixes (`-js`, `-ts`, `-node`, `-sdk`, `-client`, `-official`, `-api`, `-cli`, `-v2`, `-mcp`) and compares the stem against protected brands!
3. **Scope Confusion & Unscoped Shadowing**:
   On npm, `@scope/pkg` and `pkg` are completely independent packages owned by different accounts:
   - `@tanstack/react-query` (modern v5) vs `tanstack-react-query` (unscoped squatter target) vs `react-query` (stale v3).
   - `@supabase/supabase-js` vs `supabase-js`.
   - `@clerk/nextjs` vs `clerk-nextjs`.
   - `@modelcontextprotocol/server-postgres` vs `mcp-server-postgres`.
4. **Architecture & CLI-Only Traps — The Iconic `shadcn` Case Study**:
   One of the single most common failure modes in React/Next.js vibe coding involves **`shadcn/ui`**:
   - **How `shadcn/ui` actually works**: It is **not** a runtime component package imported from `node_modules`. Developers run `npx shadcn@latest add button`, which copies editable Radix UI + Tailwind source code into `@/components/ui/button`.
   - **Why Vibe Coders Get Burned**:
     1. LLMs routinely hallucinate `import { Button } from "@shadcn/ui"` or `import { Card } from "shadcn-ui"`.
     2. Furthermore, the original CLI package `shadcn-ui` on npm was **deprecated and renamed to `shadcn`**. Yet LLMs trained on historical corpora still emit `npm i shadcn-ui`, `npx -y shadcn-ui@latest init`, or `npm i @shadcn/ui`!
     3. The same pattern affects Node built-in shadow packages on npm: `fs` (`0.0.1-security`), `crypto` (`1.0.1` deprecated), and `path` exist on npm, so when an LLM needlessly adds `"crypto": "^1.0.1"` to `package.json`, an existence-only check passes even though it should be `node:crypto`!

---

### 2.3 Slopsquatting (LLM Hallucination Squatting)

Coined by Seth Larson (Python Software Foundation) and empirically quantified by **Spracklen et al. (USENIX Security, *"We Have a Package for You! A Comprehensive Analysis of Package Hallucinations by Code Generating LLMs"*)**, **slopsquatting** weaponizes deterministic LLM hallucinations:

- **Scale & Determinism**: Across 576,000 LLM-generated Python and JavaScript code samples spanning 16 models, **19.7% of recommended packages were hallucinations** (~5.2% in commercial frontier models, ~21.7% in open-weight models). Crucially, **43% of hallucinated package names were generated identically on every single re-run** of the prompt, and **58% appeared at least twice**!
- **Why Traditional Typosquatting Detectors Fail**: Spracklen et al. found that **49% of hallucinated package names bear low string similarity to any single existing popular package**. Instead, LLMs synthesize plausible multi-token compounds from real naming patterns:
  - `fastapi-jwt-auth-v2` (blending abandoned `fastapi-jwt-auth` + `-v2`)
  - `react-use-clipboard-pro`
  - `nextjs-server-cookies`
  - `langchain-pinecone-hybrid`
  - `huggingface-cli` *(Real-world proof-of-concept by Lasso Security: LLMs repeatedly instructed users to `pip install huggingface-cli`—which is actually a CLI binary shipped inside `huggingface_hub`, NOT a standalone PyPI package! A benign PoC uploaded under `huggingface-cli` accrued **30,000+ organic downloads** in ~3 months, including inside Fortune 500 enterprises and Alibaba repo instructions!)*
- **8.7% Cross-Ecosystem Bleed**: Nearly 9% of hallucinated Python imports were actually real npm package names (or vice versa), creating instant squatting slots on the opposite registry.

#### Anatomy of a Slopsquatting Payload Against a Vibe-Coded App
```mermaid
sequenceDiagram
    participant Attacker
    participant LLM as Coding Agent / LLM
    participant Dev as Vibe Coder Workspace (.env)
    participant Registry as npm / PyPI Registry

    Attacker->>LLM: Fuzzes 10,000 common app prompts ("Next.js Supabase Stripe auth")
    LLM-->>Attacker: Repeatedly hallucinates "nextjs-supabase-cookie-helper"
    Attacker->>Registry: Registers "nextjs-supabase-cookie-helper@1.0.0" with postinstall hook
    Dev->>LLM: "Add Supabase SSR cookie auth to my app"
    LLM->>Dev: Writes import + runs `npm install nextjs-supabase-cookie-helper`
    Dev->>Registry: Downloads tarball & automatically executes `scripts.postinstall`
    Note over Dev,Attacker: Detached script reads .env.local (OPENAI_API_KEY, SUPABASE_SERVICE_ROLE_KEY,<br/>STRIPE_SECRET_KEY, DATABASE_URL), ~/.npmrc, ~/.ssh, & local Solana/EVM wallets,<br/>exfiltrating via HTTPS/DNS in <200ms while exporting dummy no-op JS so build succeeds!
```

Because a slopsquatted package **does exist on npm/PyPI** and **is not within Levenshtein distance 2 of a single top package**, catching it requires **Registry Trust & Behavioral Telemetry**:
1. **Newly Registered Package Age** (`createdAt < 30 days`) paired with undeclared or newly added status.
2. **Ultra-Low Organic Adoption** (`monthlyDownloads < 100–500` and `dependentsCount === 0`).
3. **Presence of Install-Time Execution Hooks** (`preinstall` / `install` / `postinstall` on npm; `sdist`-only `setup.py` or `.pth` files on PyPI; `build.rs` on Rust) on an unvetted low-download package ($\rightarrow$ **Critical/High Risk**).
4. **Missing Source Provenance** (no Sigstore `dist.attestations`, single brand-new maintainer account, missing or starjacked `repository.url`).

---

### 2.4 Dependency Confusion, Starjacking, Manifest Confusion & Lifecycle Malware

1. **Dependency Confusion (Hybrid Private/Public Squatting)**:
   Organizations and monorepos use internal package names (`@acme-corp/design-system` if `@acme-corp` wasn't claimed on public npm, or unscoped `acme-telemetry`). When vibe coders paste internal stack traces or `package.json` snippets into cloud LLMs—or expose source maps publicly—attackers spot unclaimed internal names and publish `acme-telemetry@99.99.99` on public npm/PyPI. Package managers without strict `.npmrc` scope pinning (`@acme-corp:registry=...`) or `--index-url` isolation upgrade to the higher public version automatically.
2. **Starjacking (Repository Metadata Spoofing)**:
   On npm and PyPI, the `repository.url` field in `package.json` / `pyproject.toml` is **self-asserted text**. Attackers publish `next-cookies-auth` with `"repository": "https://github.com/vercel/next.js"`. Any developer or naive security tool displaying GitHub stars/repo links without verifying **back-links** (checking that the GitHub repo's `package.json` actually declares `"name": "next-cookies-auth"`) or **Sigstore Provenance (`dist.attestations`)** is tricked into trusting fake popularity.
3. **Manifest Confusion (Registry Metadata vs. Tarball Drift)**:
   Discovered on npm by Darcy Clarke: npm's registry HTTP metadata (`https://registry.npmjs.org/<pkg>`) is populated from the JSON payload sent during `npm publish`, NOT re-extracted from the `.tgz` tarball! An attacker can publish a package whose registry JSON shows **zero dependencies and zero `scripts`**, while the actual `.tgz` downloaded by `npm install` contains a malicious `postinstall` script and hidden dependencies!
4. **`.pth` & Compile-Time Persistence**:
   Even in ecosystems moving away from `setup.py` (Python wheels `.whl`), placing a `.pth` file starting with `import ...` inside `site-packages/` causes Python's `site.py` initialization to **execute arbitrary code on every single `python` startup** in that virtualenv—even if the malicious package is *never imported* in user code!

---

## 3. Prioritized Roadmap of Future Capabilities (Beyond v1.2.0)

### Baseline: What `npm-import-validator` v1.2.0 Ships Today
In v1.2.0, the extension upgrades from basic existence checking to a supply-chain-aware JS/TS & `package.json` validator featuring:
- Modern AST/lexical import extraction (`importParser.ts` supporting ESM `import`, `export ... from`, `require()`, dynamic `import()`, `import type`, `package.json` dependency ranges, `tsconfig.json` path aliases, and `node:*` built-in filtering).
- Unicode homograph / mixed-alphabet skeleton detection (`Cyrillic`/`Greek`/confusables) + invisible/zero-width character alerts (`securityAnalyzer.ts` / `security/index.ts`).
- Damerau-Levenshtein typosquatting, delimiter-swap, combosquatting, and missing-`@scope` detection against ~250+ popular packages and workspace dependencies.
- Registry trust, slopsquatting heuristics, and live OSV.dev advisory lookups (`osvClient.ts` for `MAL-*` & vulnerability advisories, package creation age, monthly downloads, `preinstall`/`install`/`postinstall` script detection, maintainer count, deprecation).
- Rich VS Code Diagnostics, Quick Fixes (`Replace with '...'`, `Trust package`, `Inspect on Socket.dev`), Markdown Hover cards, CodeLens, Security Warnings TreeView, and Status Bar shield.

---

### Post-v1.2.0 Engineering Roadmap

| Priority | Capability | Primary Threat Mitigated | Effort | Impact |
| :--- | :--- | :--- | :---: | :---: |
| **P0** | **MCP Guardrail Server + Pre-Install CLI + Agent `PreToolUse` Hook** | Blocks `npm i` / `npx -y` / `uvx` RCE *before* `postinstall` runs | **M** | **Critical** |
| **P0** | **OSV `/v1/querybatch` + Sigstore Provenance + Anti-Starjacking / Socket.dev** | Starjacking, Manifest Confusion, tarball obfuscation, 1-RPC workspace scans | **S–M** | **Critical** |
| **P1** | **Hallucination-Trap & CLI-Only Knowledge Base (`shadcn`, `huggingface-cli`, `fs`)** | Stale LLM training cutoffs, CLI-vs-library traps, deprecated renames | **S** | **High** |
| **P1** | **Subpath & Named-Member Export Validation (`import { fakeFn } from 'real-pkg'`)** | Intra-package LLM API hallucinations (~80% of coding errors!) | **M** | **High** |
| **P1** | **Lockfile Poisoning, `mcp.json` & Phantom Dependency Drift Scanner** | `npx -y` MCP backdoors, lockfile tarball URL swaps, hoisted phantoms | **M** | **High** |
| **P2** | **Polyglot Phase 1: Python (`PyPI` / `uv` / `pyproject.toml` / PEP 723)** | #1 AI/vibe-coding slopsquatting & PEP 672 Unicode identifier surface | **M–L** | **Very High** |
| **P3** | **Polyglot Phase 2: Rust, Go, Deno/JSR, Dart + GitHub Actions SARIF** | `build.rs` IDE RCE, Go repojacking, JSR/`https://` Punycode, CI gating | **L** | **High** |

---

### Detailed Specification of Roadmap Capabilities

#### 1. [P0] Pre-Install CLI, Git Pre-Commit Hook & **MCP Guardrail Server for AI Agents**
- **Why This Is #1**: An IDE squiggly underline saves a human developer who writes `import ...` *before* running `npm install`. **Autonomous AI agents invert that order**: Cursor, Claude Code, and Antigravity often execute `npm install <hallucinated-pkg>` or configure `npx -y <mcp-pkg>` first, triggering `postinstall` credential theft in <200ms before the editor even opens the file!
- **What to Build**:
  1. **Standalone Zero-VSCode CLI (`npx npm-import-validator check <pkg...> --strict`)**: Runs `SecurityEngine` + Registry Adapter + OSV check from terminal, CI, or Husky/lefthook `pre-commit` hooks, returning non-zero exit code (`exit 2`) on `critical`/`high` findings.
  2. **MCP Server (`npm-import-validator --mcp`)**: A lightweight stdio Model Context Protocol server exposing:
     - `validate_packages({ ecosystem: "npm" | "pypi", packages: string[] })`: Returns structured trust verdicts, `suggestedReplacement`, install-script presence, and trap explanations so agents verify unfamiliar packages *before* installing.
     - `audit_workspace_imports({ directory })`: Gives agents deterministic workspace health checks.
  3. **Agent `PreToolUse` Shell Interceptor Hook**: Ship a one-command installer (`npx npm-import-validator init-agent-guard`) that generates `.claude/settings.json` / Cursor / Antigravity shell-execution hooks intercepting `npm i|install`, `pnpm add|dlx`, `yarn add`, `bun add|x`, `npx`, `pip install`, `uv add`, and `uvx`—automatically blocking homographs, known OSV `MAL-*` malware, and high-risk brand-new `postinstall` packages!

#### 2. [P0] Live Vulnerability, Malware & Provenance Intelligence (OSV.dev Batch + Sigstore + Socket/Deps.dev)
- **OSV.dev Batch API (`POST https://api.osv.dev/v1/querybatch`)**: Instead of 1 HTTP call per package, batch up to 1,000 workspace dependencies in a single 50ms request across `"npm"`, `"PyPI"`, `"crates.io"`, `"Go"`, `"Maven"`, `"NuGet"`, and `"Pub"`. Immediately elevate any `MAL-*` (OpenSSF Malicious Packages database—updated hourly from Socket, Phylum, Checkmarx, and ReversingLabs feeds!) to `critical` blocking severity, and surface `GHSA-*` / `CVE-*` advisories on installed versions with safe upgrade targets.
- **Sigstore Provenance & Anti-Starjacking Verification**:
  - Inspect npm registry `dist.attestations` (SLSA Build Provenance via GitHub Actions OIDC). Packages built with verified provenance linking `repository.url` directly to the OIDC workflow identity earn a **Cryptographically Verified Provenance** trust boost (eliminating false-positive slopsquat warnings on legitimate brand-new OSS releases!).
  - Conversely, if an unattested low-download package claims `"repository": "https://github.com/facebook/react"` (Starjacking), flag **Repository Spoofing (`critical`)**!
  - Optionally integrate **Google `api.deps.dev/v3alpha`** (free OpenSSF Scorecard + transitive graph API) and user-supplied **Socket.dev API tokens** for deep tarball AST behavioral signals (`obfuscatedCode`, `envVars`, `networkAccess`, `shellAccess`, `manifestConfusion`).

#### 3. [P1] Hallucination-Trap & Architecture-Mismatch Knowledge Base
Maintain a curated, community-extensible ruleset (`traps.json`) catching high-frequency LLM mistakes that string-distance and registry-existence checks cannot model:
- **CLI / Copy-Paste Component Libraries**:
  - `shadcn-ui`, `@shadcn/ui`, `shadcn` (when imported in `.ts`/`.tsx` runtime code) $\rightarrow$ Explain that `shadcn/ui` copies local components via `npx shadcn@latest add <component>` and offer a Quick Fix rewriting to `@/components/ui/...`!
- **CLI-Inside-Parent-Package Hallucinations**:
  - Python `huggingface-cli` $\rightarrow$ Suggest `huggingface_hub` (`huggingface-cli` is an entrypoint of `huggingface_hub`, NOT a real package!).
  - JS `prisma` vs `@prisma/client` runtime import confusion (`import { PrismaClient } from 'prisma'` $\rightarrow$ Quick Fix to `'@prisma/client'`).
- **Node Built-in NPM Shadow Squat-Holders**:
  - Flagging `"fs": "0.0.1-security"`, `"crypto"`, `"path"`, `"http"`, `"child_process"` inside `package.json` dependencies (which exist on npm as deprecated security placeholders!) and offering Quick Fixes to remove from `package.json` and use `node:*` imports.
- **Major Ecosystem Renames & Stale Cutoffs**:
  - `react-query` $\rightarrow$ `@tanstack/react-query`; `@next-auth/*` $\rightarrow$ `@auth/*`; `shadcn-ui` CLI $\rightarrow$ `shadcn`; `ts-node-dev` / `request` $\rightarrow$ modern native alternatives.

#### 4. [P1] Export, Subpath & Named-Member Validation (`import { hallucinatedFn } from 'real-pkg'`)
- **Problem**: Once package-level slopsquatting is blocked, the #1 remaining vibe-coding friction is **symbol-level hallucination**: importing `{ useServerAction }` from `'next/navigation'`, `{ SparkleWand }` from `'lucide-react'`, or `'zod/v4'` against `zod@3.23`.
- **Lightweight Engineering Design (No Full `tsc` Needed)**:
  1. **Installed Packages (`node_modules/<pkg>`)**: Read `node_modules/<pkg>/package.json` (`exports` map, `types` / `typings`, `module`, `main`).
     - Validate that any subpath (`import x from 'pkg/sub/path'`) matches an exported key/wildcard in `package.json#exports`!
     - Parse `.d.ts` / ESM entrypoints with a fast lexical export scanner (`export declare function`, `export { ... }`, `export * from ...`) cached by `pkg@version`, flagging non-existent named imports and offering Damerau-Levenshtein Quick Fixes for the closest real export (`SparkleWand` $\rightarrow$ `WandSparkles` in `lucide-react`!).
  2. **Uninstalled Packages**: Optionally query `https://data.jsdelivr.com/v1/package/npm/<pkg>@<ver>/flat` to validate subpaths even before `npm install`.

#### 5. [P1] `mcp.json`, `package.json`, Lockfile & Phantom Dependency Auditing
- **MCP & IDE Config Scanner**: Automatically activate on `.cursor/mcp.json`, `.vscode/mcp.json`, `claude_desktop_config.json`, and `package.json#scripts`, extracting every `npx`, `pnpm dlx`, `bunx`, and `uvx` target package and running full homograph + slopsquat + OSV validation inline with Diagnostics & Hover cards.
- **Phantom Dependency Detection**: Flag imports in `src/**` that resolve only because a transitive dependency hoisted them into `node_modules/` while missing from workspace `package.json#dependencies`. Phantom dependencies silently break under `pnpm` or when a transitive parent upgrades—and allow compromised transitive packages to be imported directly without review.
- **Lockfile Integrity Auditing (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`)**:
  - Flag **Lockfile Registry Substitution Attacks** (where a PR modifies `"resolved"` in `package-lock.json` to point `lodash` to `https://evil-cdn.example.com/lodash.tgz` instead of `https://registry.npmjs.org/`!).
  - Flag newly added *transitive* dependencies in git diffs that introduce `hasInstallScripts: true` or were published `< 14` days ago.

#### 6. [P2–P3] Phased Polyglot Rollout (`Python` $\rightarrow$ `Rust / Go / Deno / Dart` + CI SARIF)
- **Phase 1 (P2 — Python First-Class Support)**: Activate on `onLanguage:python`, `pyproject.toml`, and `requirements.txt`. Bundle the compressed Top-3,000 `import_name -> pypi_dist` index + zero-subprocess `.venv/.../*.dist-info/top_level.txt` reader + `PyPIAdapter` + PEP 672 Unicode identifier confusable detector + `sdist`/`.pth` install-risk warnings.
- **Phase 2 (P3 — Rust, Go, Deno/JSR, Dart & GitHub Code Scanning)**: Add `Cargo.toml` + `.rs` (`build.rs` / `proc-macro` compile-time execution badge!), `go.mod` + `.go` (GitHub org age & repojacking detector!), Deno `jsr:` / `https://` Punycode URL validator, Dart `pubspec.yaml` + `package:*` validator, and a GitHub Action (`npm-import-validator/action@v1`) emitting **SARIF v2.1.0** security alerts directly into GitHub Pull Request Code Scanning!
