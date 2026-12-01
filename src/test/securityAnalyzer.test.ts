import { describe, it } from "mocha";
import * as assert from "assert";
import {
  analyzePackageSecurity,
  damerauLevenshteinDistance,
  formatCodePoint,
  RegistryTrustMetadata,
} from "../securityAnalyzer";
import { analyzeImportSecurity, toSecurityFindings } from "../security";
import {
  KNOWN_LEGITIMATE_LOOKALIKES,
  POPULAR_PACKAGES,
  WELL_KNOWN_SCOPED_PACKAGES,
} from "../popularPackages";

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString();

const undeclared = (overrides: Partial<RegistryTrustMetadata> = {}): RegistryTrustMetadata => ({
  existsOnNpm: true,
  isInProject: false,
  ...overrides,
});

describe("securityAnalyzer", () => {
  describe("helpers", () => {
    it("computes Damerau-Levenshtein distance with adjacent transpositions", () => {
      assert.strictEqual(damerauLevenshteinDistance("axios", "axios"), 0);
      assert.strictEqual(damerauLevenshteinDistance("axois", "axios"), 1);
      assert.strictEqual(damerauLevenshteinDistance("expres", "express"), 1);
      assert.strictEqual(damerauLevenshteinDistance("react", "preact"), 1);
      assert.strictEqual(damerauLevenshteinDistance("lodash", "lodahs"), 1);
      assert.strictEqual(damerauLevenshteinDistance("abc", "xyz"), 3);
    });

    it("formats code points as U+XXXX", () => {
      assert.strictEqual(formatCodePoint(0x0435), "U+0435");
      assert.strictEqual(formatCodePoint(0x200b), "U+200B");
    });

    it("ships a substantial popular package catalog", () => {
      assert.ok(POPULAR_PACKAGES.size >= 250, `only ${POPULAR_PACKAGES.size} popular packages`);
      for (const pkg of ["react", "next", "axios", "lodash", "lucide-react", "@supabase/supabase-js", "zod"]) {
        assert.ok(POPULAR_PACKAGES.has(pkg), `${pkg} missing from POPULAR_PACKAGES`);
      }
    });
  });

  describe("homograph & invisible character detection", () => {
    const cases: Array<[string, string, string]> = [
      ["rеact", "react", "U+0435"], // Cyrillic е
      ["lоdash", "lodash", "U+043E"], // Cyrillic о
      ["аxios", "axios", "U+0430"], // Cyrillic а
      ["rеact-dom", "react-dom", "U+0435"],
      ["nεxt", "next", "U+03B5"], // Greek ε
    ];

    for (const [name, expected, codePoint] of cases) {
      it(`flags '${name}' as a critical homograph of '${expected}'`, () => {
        const result = analyzePackageSecurity(name);
        assert.strictEqual(result.highestRisk, "critical");
        assert.strictEqual(result.isSuspicious, true);
        assert.strictEqual(result.suggestedReplacement, expected);
        const issue = result.issues.find((i) => i.type === "homograph");
        assert.ok(issue, "expected a homograph issue");
        assert.ok(issue.message.includes(codePoint), `message should cite ${codePoint}: ${issue.message}`);
        assert.ok(issue.confusableChars && issue.confusableChars.some((c) => c.codePoint === codePoint));
      });
    }

    it("flags zero-width characters as critical and suggests the cleaned name", () => {
      const result = analyzePackageSecurity("re​act");
      assert.strictEqual(result.highestRisk, "critical");
      const issue = result.issues.find((i) => i.type === "zero-width");
      assert.ok(issue);
      assert.strictEqual(issue.suggestedPackage, "react");
      assert.ok(issue.message.includes("U+200B"));
    });

    it("flags bidi control characters (Trojan Source)", () => {
      const result = analyzePackageSecurity("lodash‮");
      assert.strictEqual(result.highestRisk, "critical");
      assert.ok(result.issues.some((i) => i.type === "zero-width"));
    });

    it("flags Punycode-encoded names", () => {
      const result = analyzePackageSecurity("xn--rct-6cd");
      assert.strictEqual(result.highestRisk, "critical");
      assert.ok(result.issues.some((i) => i.type === "homograph"));
    });

    it("does not also report a typosquat when a homograph was found", () => {
      const result = analyzePackageSecurity("аxois");
      assert.ok(result.issues.every((i) => i.type !== "typosquat"));
    });

    it("can be disabled", () => {
      const result = analyzePackageSecurity("rеact", undefined, {
        enableHomographCheck: false,
        enableTyposquatCheck: false,
      });
      assert.strictEqual(result.issues.length, 0);
    });
  });

  describe("typosquatting & combo-squatting", () => {
    const typos: Array<[string, string]> = [
      ["axois", "axios"],
      ["lodahs", "lodash"],
      ["experss", "express"],
      ["expres", "express"],
      ["lucide-recat", "lucide-react"],
      ["tailwincss", "tailwindcss"],
      ["react_dom", "react-dom"],
      ["datefns", "date-fns"],
      ["tailwindmerge", "tailwind-merge"],
      ["openia", "openai"],
      ["React", "react"],
    ];

    for (const [name, expected] of typos) {
      it(`flags '${name}' as a typosquat of '${expected}'`, () => {
        const result = analyzePackageSecurity(name);
        assert.strictEqual(result.isSuspicious, true, JSON.stringify(result.issues));
        assert.ok(result.issues.some((i) => i.type === "typosquat"));
        assert.strictEqual(result.suggestedReplacement, expected);
      });
    }

    it("flags missing scopes on well-known scoped packages", () => {
      const result = analyzePackageSecurity("supabase-js");
      assert.strictEqual(result.highestRisk, "high");
      assert.strictEqual(result.suggestedReplacement, "@supabase/supabase-js");
      assert.ok(result.issues.some((i) => i.type === "combosquat"));
    });

    it("flags suspicious affixes around popular packages", () => {
      for (const [name, expected] of [
        ["axios-js", "axios"],
        ["lodash-official", "lodash"],
        ["node-express", "express"],
      ]) {
        const result = analyzePackageSecurity(name);
        assert.ok(result.isSuspicious, `${name} should be suspicious`);
        assert.strictEqual(result.suggestedReplacement, expected);
      }
    });

    it("still flags a typosquat that is already installed in the project", () => {
      const result = analyzePackageSecurity(
        "axois",
        { existsOnNpm: true, isInProject: true },
        { projectPackages: ["axois", "react"] }
      );
      assert.strictEqual(result.highestRisk, "high");
      assert.strictEqual(result.suggestedReplacement, "axios");
    });

    it("flags typos of the project's own dependencies", () => {
      const result = analyzePackageSecurity("my-intrnal-lib", undefined, {
        projectPackages: ["my-internal-lib"],
      });
      assert.ok(result.isSuspicious);
      assert.strictEqual(result.suggestedReplacement, "my-internal-lib");
    });

    it("respects trustedPackages", () => {
      const result = analyzePackageSecurity("axois", undefined, { trustedPackages: ["axois"] });
      assert.strictEqual(result.issues.length, 0);
    });

    it("downgrades look-alikes that are established packages in their own right", () => {
      const result = analyzePackageSecurity("lodahs", undefined, undefined);
      assert.strictEqual(result.highestRisk, "high");
      const established = analyzePackageSecurity("lodahs", undeclared({ downloads: 5_000_000 }));
      assert.strictEqual(established.highestRisk, "low");
      assert.strictEqual(established.isSuspicious, false);
    });
  });

  describe("no false positives on legitimate packages", () => {
    const legit = [
      "react",
      "react-dom",
      "next",
      "preact",
      "lucide-react",
      "@supabase/supabase-js",
      "@tanstack/react-query",
      "@radix-ui/react-dialog",
      "zod",
      "redux",
      "redis",
      "express",
      "fastify",
      "hono",
      "date-fns",
      "dayjs",
      "uuid",
      "nanoid",
      "cuid",
      "enquirer",
      "inquirer",
      "csv-parse",
      "csv-parser",
      "react-query",
      "heroicons",
      "chalk",
      "chai",
      "debug",
      "glob",
      "semver",
      "yargs",
      "tslib",
      "classnames",
      "clsx",
      "immer",
      "jotai",
      "mobx",
      "pino",
      "winston",
      "dotenv",
      "ws",
    ];

    for (const name of legit) {
      it(`does not flag '${name}'`, () => {
        const result = analyzePackageSecurity(name);
        assert.deepStrictEqual(result.issues, [], JSON.stringify(result.issues));
        assert.strictEqual(result.highestRisk, "none");
      });
    }

    it("never flags allowlisted look-alikes or scoped-map keys that are allowlisted", () => {
      for (const name of KNOWN_LEGITIMATE_LOOKALIKES) {
        const result = analyzePackageSecurity(name);
        assert.ok(
          result.issues.every((i) => i.type !== "typosquat" && i.type !== "combosquat"),
          `${name}: ${JSON.stringify(result.issues)}`
        );
      }
    });

    it("maps every well-known scoped alias to a scoped package", () => {
      for (const [unscoped, scoped] of WELL_KNOWN_SCOPED_PACKAGES) {
        assert.ok(!unscoped.startsWith("@"), unscoped);
        assert.ok(scoped.startsWith("@") && scoped.includes("/"), scoped);
      }
    });
  });

  describe("registry trust, advisories & slopsquatting", () => {
    it("flags OSV MAL-* advisories as critical even for project packages", () => {
      const result = analyzePackageSecurity("some-lib", {
        existsOnNpm: true,
        isInProject: true,
        advisories: [{ id: "MAL-2025-1234", summary: "Malicious code in some-lib", isMalware: true }],
      });
      assert.strictEqual(result.highestRisk, "critical");
      assert.ok(result.issues.some((i) => i.type === "malware-advisory" && i.risk === "critical"));
    });

    it("treats an id prefixed with MAL- as malware even if isMalware is false", () => {
      const result = analyzePackageSecurity("some-lib", {
        existsOnNpm: true,
        isInProject: true,
        advisories: [{ id: "MAL-2025-9", summary: "", isMalware: false }],
      });
      assert.strictEqual(result.highestRisk, "critical");
    });

    it("reports ordinary GHSA/CVE advisories as low-risk vulnerability-advisory (not malware or suspicious)", () => {
      const result = analyzePackageSecurity("webpack", {
        existsOnNpm: true,
        isInProject: true,
        checkedVersion: "5.97.1",
        latestVersion: "5.113.0",
        advisories: [
          { id: "GHSA-38r7-794h-5758", summary: "buildHttp redirect bypass", isMalware: false },
          { id: "GHSA-8fgc-7cc6-rx7x", summary: "buildHttp userinfo bypass", isMalware: false },
        ],
      });
      assert.strictEqual(result.highestRisk, "low");
      assert.strictEqual(result.isSuspicious, false);
      assert.ok(
        result.issues.some(
          (i) =>
            i.type === "vulnerability-advisory" &&
            i.risk === "low" &&
            i.message.includes("webpack@5.97.1") &&
            i.message.includes("5.113.0")
        )
      );
      // Trusted packages silence non-malware vulnerability advisories, but never MAL-* malware
      const trustedResult = analyzePackageSecurity(
        "webpack",
        {
          existsOnNpm: true,
          isInProject: true,
          checkedVersion: "5.97.1",
          latestVersion: "5.113.0",
          advisories: [{ id: "GHSA-38r7-794h-5758", summary: "buildHttp redirect bypass", isMalware: false }],
        },
        { trustedPackages: ["webpack"] }
      );
      assert.strictEqual(trustedResult.issues.length, 0);
    });

    it("flags deprecated packages as medium", () => {
      const result = analyzePackageSecurity("some-lib", {
        existsOnNpm: true,
        isInProject: true,
        deprecated: "Use other-lib instead",
      });
      assert.strictEqual(result.highestRisk, "medium");
      assert.ok(result.issues.some((i) => i.type === "deprecated" && i.message.includes("other-lib")));
    });

    it("flags installed-version deprecations even when latest is not deprecated", () => {
      const result = analyzePackageSecurity("eslint", {
        existsOnNpm: true,
        isInProject: true,
        checkedVersion: "8.57.0",
        latestVersion: "9.18.0",
        installedDeprecated: "This version is no longer supported.",
      });
      assert.strictEqual(result.highestRisk, "medium");
      assert.ok(
        result.issues.some(
          (i) =>
            i.type === "deprecated" &&
            i.message.includes("eslint@8.57.0") &&
            i.message.includes("9.18.0")
        )
      );
    });

    it("detects unmaintained libraries with no releases in 3+ years", () => {
      const stale = analyzePackageSecurity("esprima", {
        existsOnNpm: true,
        isInProject: true,
        lastPublishedAt: daysAgo(366 * 6),
      });
      assert.strictEqual(stale.highestRisk, "medium");
      assert.ok(stale.issues.some((i) => i.type === "unmaintained" && i.message.includes("6+ years")));

      // Actively maintained package is not flagged
      const active = analyzePackageSecurity("webpack", {
        existsOnNpm: true,
        isInProject: true,
        lastPublishedAt: daysAgo(30),
      });
      assert.strictEqual(active.issues.length, 0);

      // Deprecated package is not double-flagged as unmaintained
      const depAndOld = analyzePackageSecurity("request", {
        existsOnNpm: true,
        isInProject: true,
        deprecated: "request has been deprecated",
        lastPublishedAt: daysAgo(365 * 6),
      });
      assert.deepStrictEqual(
        depAndOld.issues.map((i) => i.type),
        ["deprecated"]
      );
    });

    it("detects ghost dependencies (hoisted and undeclared) without flagging typosquats", () => {
      const hoisted = analyzePackageSecurity(
        "ms",
        {
          existsOnNpm: true,
          isInProject: false,
          downloads: 50_000_000,
          resolvedInNodeModules: "2.1.3",
        },
        { enableGhostDependencyCheck: true }
      );
      assert.strictEqual(hoisted.highestRisk, "medium");
      assert.ok(
        hoisted.issues.some(
          (i) => i.type === "ghost-dependency" && i.message.includes("hoisted v2.1.3")
        )
      );

      const undeclaredCodeImport = analyzePackageSecurity(
        "zod",
        {
          existsOnNpm: true,
          isInProject: false,
          downloads: 40_000_000,
        },
        { enableGhostDependencyCheck: true }
      );
      assert.ok(undeclaredCodeImport.issues.some((i) => i.type === "ghost-dependency"));

      // Declared project package is NOT a ghost dependency
      const declared = analyzePackageSecurity(
        "zod",
        { existsOnNpm: true, isInProject: true, downloads: 40_000_000 },
        { enableGhostDependencyCheck: true }
      );
      assert.strictEqual(declared.issues.length, 0);

      // Typosquats must NOT also suggest installing as a ghost dependency
      const typo = analyzePackageSecurity(
        "axois",
        { existsOnNpm: true, isInProject: false, downloads: 500 },
        { enableGhostDependencyCheck: true }
      );
      assert.ok(typo.issues.some((i) => i.type === "typosquat"));
      assert.ok(!typo.issues.some((i) => i.type === "ghost-dependency"));
    });

    it("flags brand-new, barely downloaded undeclared packages as high slopsquat risk", () => {
      const result = analyzePackageSecurity(
        "react-auth-helpers-pro",
        undeclared({ createdAt: daysAgo(2), downloads: 12 })
      );
      assert.strictEqual(result.highestRisk, "high");
      assert.ok(result.issues.some((i) => i.type === "slopsquat-risk"));
    });

    it("flags moderately new undeclared packages as medium", () => {
      const result = analyzePackageSecurity(
        "some-new-lib",
        undeclared({ createdAt: daysAgo(20), downloads: 50_000 })
      );
      assert.strictEqual(result.highestRisk, "medium");
    });

    it("flags ultra-low downloads on old undeclared packages as medium", () => {
      const result = analyzePackageSecurity(
        "some-old-lib",
        undeclared({ createdAt: daysAgo(900), downloads: 3 })
      );
      assert.strictEqual(result.highestRisk, "medium");
    });

    it("flags install scripts on low-adoption undeclared packages as high", () => {
      const result = analyzePackageSecurity(
        "some-old-lib",
        undeclared({ createdAt: daysAgo(900), downloads: 2_000, hasInstallScripts: true })
      );
      assert.ok(result.issues.some((i) => i.type === "install-script" && i.risk === "high"));
    });

    it("does not apply slopsquat heuristics to declared project packages", () => {
      const result = analyzePackageSecurity("some-new-lib", {
        existsOnNpm: true,
        isInProject: true,
        createdAt: daysAgo(1),
        downloads: 1,
        hasInstallScripts: true,
      });
      assert.strictEqual(result.issues.length, 0);
    });

    it("honours custom thresholds and the slopsquat toggle", () => {
      const meta = undeclared({ createdAt: daysAgo(45), downloads: 150 });
      assert.strictEqual(analyzePackageSecurity("some-lib", meta).issues.length, 0);
      const strict = analyzePackageSecurity("some-lib", meta, {
        newPackageAgeThresholdDays: 60,
        minDownloadsThreshold: 200,
      });
      assert.strictEqual(strict.highestRisk, "high");
      const disabled = analyzePackageSecurity("some-lib", meta, {
        newPackageAgeThresholdDays: 60,
        minDownloadsThreshold: 200,
        enableSlopsquatCheck: false,
      });
      assert.strictEqual(disabled.issues.length, 0);
    });
  });

  describe("security module adapter", () => {
    it("maps analyzer issues to UI findings with confusable characters", () => {
      const findings = analyzeImportSecurity("rеact");
      assert.strictEqual(findings.length, 1);
      const [finding] = findings;
      assert.strictEqual(finding.kind, "homograph");
      assert.strictEqual(finding.severity, "critical");
      assert.strictEqual(finding.suggestedPackage, "react");
      assert.ok(finding.confusableChars);
      assert.deepStrictEqual(
        finding.confusableChars.map((c) => [c.codePoint, c.replacement]),
        [["U+0435", "e"]]
      );
    });

    it("maps issue types to finding kinds", () => {
      const result = analyzePackageSecurity("axois", {
        existsOnNpm: true,
        isInProject: false,
        createdAt: daysAgo(1),
        downloads: 4,
        hasInstallScripts: true,
        advisories: [{ id: "MAL-2025-1", summary: "", isMalware: true }],
      });
      const kinds = toSecurityFindings(result).map((f) => f.kind).sort();
      assert.deepStrictEqual(kinds, ["install-scripts", "malware-advisory", "slopsquat", "typosquat"]);
    });

    it("accepts the UI setting names", () => {
      assert.strictEqual(analyzeImportSecurity("axois", null, { enableTyposquatDetection: false }).length, 0);
      // With homograph detection off the name is still caught, but only by the edit-distance check.
      const withoutHomograph = analyzeImportSecurity("rеact", null, { enableHomographDetection: false });
      assert.ok(withoutHomograph.every((f) => f.kind !== "homograph"));
      assert.strictEqual(analyzeImportSecurity("rеact", null, { enableSecurityChecks: false }).length, 0);
      assert.strictEqual(
        analyzeImportSecurity("some-lib", { createdAt: daysAgo(1), downloads: 1 }, { enableTrustAnalysis: false })
          .length,
        0
      );
    });

    it("reports structurally invalid npm names", () => {
      const findings = analyzeImportSecurity("My Package!");
      assert.ok(findings.some((f) => f.kind === "invalid-package-name"));
    });
  });
});
