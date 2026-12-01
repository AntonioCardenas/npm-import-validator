/**
 * Pure TypeScript supply-chain security analyzer for npm package imports.
 *
 * Detects:
 * - Zero-width, BiDi Trojan Source, and non-printable Unicode characters ("zero-width")
 * - Mixed-script / confusable Unicode homographs & Punycode ("homograph")
 * - Damerau-Levenshtein typosquatting & delimiter swaps ("typosquat")
 * - Missing-scope confusion & suspicious combo-squatting affixes ("combosquat")
 * - AI-hallucinated slopsquatting signals: brand-new age & ultra-low downloads ("slopsquat-risk")
 * - Risky preinstall/install/postinstall lifecycle scripts on undeclared packages ("install-script")
 * - Known OSV malware advisories ("malware-advisory") and version vulnerabilities ("vulnerability-advisory")
 * - Deprecated packages ("deprecated")
 *
 * Zero VS Code runtime dependencies so this module can run in Node unit tests, CLIs, and MCP tools.
 */

import {
  ESTABLISHED_PACKAGE_MONTHLY_DOWNLOADS,
  KNOWN_LEGITIMATE_LOOKALIKES,
  POPULAR_PACKAGES,
  WELL_KNOWN_SCOPED_PACKAGES,
} from "./popularPackages";

export type SecurityRiskLevel = "critical" | "high" | "medium" | "low" | "none";

export type SecurityIssueType =
  | "homograph"
  | "zero-width"
  | "typosquat"
  | "combosquat"
  | "slopsquat-risk"
  | "malware-advisory"
  | "vulnerability-advisory"
  | "deprecated"
  | "unmaintained"
  | "ghost-dependency"
  | "install-script"
  | "unlisted-package";

export interface ConfusableCharDetail {
  char: string;
  codePoint: string;
  script: string;
  replacement: string;
}

export interface SecurityIssue {
  type: SecurityIssueType;
  risk: SecurityRiskLevel;
  message: string;
  suggestedPackage?: string;
  details?: string;
  confusableChars?: ConfusableCharDetail[];
}

export interface RegistryTrustMetadata {
  existsOnNpm: boolean;
  isInProject: boolean;
  downloads?: number;
  createdAt?: string;
  modifiedAt?: string;
  /** ISO date string of when the latest version was published on npm. */
  lastPublishedAt?: string;
  deprecated?: string;
  /** Deprecation message on the currently installed version when `latest` is not deprecated. */
  installedDeprecated?: string;
  /** Exact version resolved via hoisted `node_modules` when not declared in package.json (ghost dependency). */
  resolvedInNodeModules?: string;
  hasInstallScripts?: boolean;
  maintainersCount?: number;
  hasRepository?: boolean;
  /** Exact version that OSV advisories were queried for (installed or latest). */
  checkedVersion?: string;
  /** Latest published version on npm, when known. */
  latestVersion?: string;
  advisories?: { id: string; summary: string; isMalware: boolean }[];
}

export interface SecurityAnalysisOptions {
  enableHomographCheck?: boolean;
  enableTyposquatCheck?: boolean;
  enableSlopsquatCheck?: boolean;
  enableDeprecatedCheck?: boolean;
  enableUnmaintainedCheck?: boolean;
  enableGhostDependencyCheck?: boolean;
  projectPackages?: Iterable<string>;
  trustedPackages?: Iterable<string>;
  newPackageAgeThresholdDays?: number;
  minDownloadsThreshold?: number;
  unmaintainedThresholdYears?: number;
}

export interface SecurityAnalysisResult {
  packageName: string;
  highestRisk: SecurityRiskLevel;
  isSuspicious: boolean; // true when highestRisk is critical | high | medium
  issues: SecurityIssue[];
  suggestedReplacement?: string;
}

const RISK_PRIORITY: ReadonlyMap<SecurityRiskLevel, number> = new Map<SecurityRiskLevel, number>([
  ["critical", 4],
  ["high", 3],
  ["medium", 2],
  ["low", 1],
  ["none", 0],
]);

/**
 * Unicode confusable -> ASCII skeleton lookup table covering Cyrillic, Greek,
 * Armenian, Cherokee, IPA/Latin Extended lookalikes, and deceptive punctuation.
 */
const CONFUSABLE_SKELETON_MAP: ReadonlyMap<string, string> = new Map<string, string>([
  // Cyrillic lowercase & extended
  ["\u0430", "a"], // а
  ["\u0432", "b"], // в
  ["\u0433", "r"], // г
  ["\u0434", "d"], // д
  ["\u0435", "e"], // е
  ["\u0450", "e"], // ѐ
  ["\u0451", "e"], // ё
  ["\u0454", "e"], // є
  ["\u0437", "3"], // з
  ["\u0438", "u"], // и
  ["\u0456", "i"], // і
  ["\u0457", "i"], // ї
  ["\u0458", "j"], // ј
  ["\u043A", "k"], // к
  ["\u043C", "m"], // м
  ["\u043D", "h"], // н
  ["\u043E", "o"], // о
  ["\u043F", "n"], // п
  ["\u0440", "p"], // р
  ["\u0441", "c"], // с
  ["\u0442", "t"], // т
  ["\u0443", "y"], // у
  ["\u0445", "x"], // х
  ["\u0455", "s"], // ѕ
  ["\u04BB", "h"], // һ
  ["\u0501", "d"], // ԁ
  ["\u050D", "g"], // ԍ
  ["\u051B", "q"], // ԛ
  ["\u051D", "w"], // ԝ
  ["\u04CF", "l"], // ӏ
  ["\u0475", "v"], // ѵ
  ["\u04AE", "y"], // ү
  ["\u04AF", "y"], // ү

  // Cyrillic uppercase
  ["\u0410", "a"], // А
  ["\u0412", "b"], // В
  ["\u0415", "e"], // Е
  ["\u0401", "e"], // Ё
  ["\u0404", "e"], // Є
  ["\u0405", "s"], // Ѕ
  ["\u0406", "i"], // І
  ["\u0407", "i"], // Ї
  ["\u0408", "j"], // Ј
  ["\u041A", "k"], // К
  ["\u041C", "m"], // М
  ["\u041D", "h"], // Н
  ["\u041E", "o"], // О
  ["\u0420", "p"], // Р
  ["\u0421", "c"], // С
  ["\u0422", "t"], // Т
  ["\u0423", "y"], // У
  ["\u0425", "x"], // Х
  ["\u04BA", "h"], // Һ
  ["\u0500", "d"], // Ԁ
  ["\u051A", "q"], // Ԛ
  ["\u051C", "w"], // Ԝ
  ["\u04C0", "l"], // Ӏ

  // Greek lowercase & uppercase
  ["\u03B1", "a"], // α
  ["\u0391", "a"], // Α
  ["\u03B2", "b"], // β
  ["\u0392", "b"], // Β
  ["\u03B3", "y"], // γ
  ["\u03B4", "d"], // δ
  ["\u03B5", "e"], // ε
  ["\u0395", "e"], // Ε
  ["\u03B6", "z"], // ζ
  ["\u0396", "z"], // Ζ
  ["\u03B7", "n"], // η
  ["\u0397", "h"], // Η
  ["\u03B9", "i"], // ι
  ["\u0399", "i"], // Ι
  ["\u03BA", "k"], // κ
  ["\u039A", "k"], // Κ
  ["\u03BC", "u"], // μ
  ["\u039C", "m"], // Μ
  ["\u03BD", "v"], // ν
  ["\u039D", "n"], // Ν
  ["\u03BF", "o"], // ο
  ["\u039F", "o"], // Ο
  ["\u03C1", "p"], // ρ
  ["\u03A1", "p"], // Ρ
  ["\u03C2", "c"], // ς
  ["\u03C3", "o"], // σ
  ["\u03F2", "c"], // ϲ
  ["\u03F9", "c"], // Ϲ
  ["\u03F3", "j"], // ϳ
  ["\u03C4", "t"], // τ
  ["\u03A4", "t"], // Τ
  ["\u03C5", "u"], // υ
  ["\u03A5", "y"], // Υ
  ["\u03C7", "x"], // χ
  ["\u03A7", "x"], // Χ
  ["\u03C9", "w"], // ω
  ["\u03FA", "m"], // Ϻ

  // Armenian lookalikes
  ["\u0561", "w"], // ա
  ["\u0563", "q"], // գ
  ["\u0566", "q"], // զ
  ["\u056B", "h"], // ի
  ["\u056C", "l"], // լ
  ["\u0570", "h"], // հ
  ["\u0571", "a"], // ձ
  ["\u0575", "j"], // յ
  ["\u0578", "n"], // ո
  ["\u057D", "u"], // ս
  ["\u0580", "r"], // ր
  ["\u0581", "g"], // ց
  ["\u0582", "l"], // ւ
  ["\u0584", "p"], // ք
  ["\u0585", "o"], // օ
  ["\u0555", "o"], // Օ
  ["\u054D", "u"], // Ս
  ["\u054F", "s"], // Տ

  // Latin Extended, IPA & small-caps lookalikes
  ["\u0131", "i"], // ı (dotless i)
  ["\u0237", "j"], // ȷ (dotless j)
  ["\u0142", "l"], // ł
  ["\u0111", "d"], // đ
  ["\u00F8", "o"], // ø
  ["\u00DF", "ss"], // ß
  ["\u00E6", "ae"], // æ
  ["\u0153", "oe"], // œ
  ["\u0251", "a"], // ɑ
  ["\u0261", "g"], // ɡ
  ["\u025B", "e"], // ɛ
  ["\u0269", "i"], // ɩ
  ["\u026A", "i"], // ɪ
  ["\u0274", "n"], // ɴ
  ["\u0280", "r"], // ʀ
  ["\u028B", "v"], // ʋ
  ["\u028F", "y"], // ʏ
  ["\u1D00", "a"], // ᴀ
  ["\u1D04", "c"], // ᴄ
  ["\u1D05", "d"], // ᴅ
  ["\u1D07", "e"], // ᴇ
  ["\u1D0A", "j"], // ᴊ
  ["\u1D0B", "k"], // ᴋ
  ["\u1D0D", "m"], // ᴍ
  ["\u1D0F", "o"], // ᴏ
  ["\u1D18", "p"], // ᴘ
  ["\u1D1B", "t"], // ᴛ
  ["\u1D1C", "u"], // ᴜ
  ["\u1D20", "v"], // ᴠ
  ["\u1D21", "w"], // ᴡ
  ["\u1D22", "z"], // ᴢ

  // Cherokee lookalikes
  ["\u13A0", "d"], // Ꭰ
  ["\u13A1", "r"], // Ꭱ
  ["\u13A2", "t"], // Ꭲ
  ["\u13A5", "i"], // Ꭵ
  ["\u13AA", "a"], // Ꭺ
  ["\u13AB", "j"], // Ꭻ
  ["\u13AC", "e"], // Ꭼ
  ["\u13B3", "w"], // Ꮃ
  ["\u13B7", "m"], // Ꮇ
  ["\u13BB", "h"], // Ꮋ
  ["\u13C0", "g"], // Ꮐ
  ["\u13C2", "h"], // Ꮒ
  ["\u13CF", "b"], // Ꮟ
  ["\u13D9", "v"], // Ꮩ
  ["\u13DA", "s"], // Ꮪ
  ["\u13DE", "l"], // Ꮮ
  ["\u13DF", "c"], // Ꮯ
  ["\u13E2", "p"], // Ꮲ
  ["\u13E6", "k"], // Ꮖ

  // Deceptive Unicode hyphens, dashes, dots & slashes
  ["\u2010", "-"], // ‐ Hyphen
  ["\u2011", "-"], // ‑ Non-breaking hyphen
  ["\u2012", "-"], // ‒ Figure dash
  ["\u2013", "-"], // – En dash
  ["\u2014", "-"], // — Em dash
  ["\u2015", "-"], // ― Horizontal bar
  ["\u2212", "-"], // − Minus sign
  ["\uFE63", "-"], // ﹣ Small hyphen-minus
  ["\u2024", "."], // ․ One dot leader
  ["\u3002", "."], // 。 Ideographic full stop
  ["\u2044", "/"], // ⁄ Fraction slash
  ["\u2215", "/"], // ∕ Division slash
]);

interface AffixRule {
  affix: string;
  kind: "prefix" | "suffix";
  risk: SecurityRiskLevel;
}

const COMBOSQUAT_AFFIX_RULES: readonly AffixRule[] = [
  { affix: "-official", kind: "suffix", risk: "high" },
  { affix: "official-", kind: "prefix", risk: "high" },
  { affix: "-npm", kind: "suffix", risk: "high" },
  { affix: "npm-", kind: "prefix", risk: "high" },
  { affix: "-js", kind: "suffix", risk: "medium" },
  { affix: "-node", kind: "suffix", risk: "medium" },
  { affix: "node-", kind: "prefix", risk: "medium" },
];

export function formatCodePoint(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
}

function getInvisibleCharCategory(cp: number): string | null {
  if (cp <= 0x001f || (cp >= 0x007f && cp <= 0x009f)) {
    return "Control Character";
  }
  if (cp === 0x00ad) {
    return "Soft Hyphen";
  }
  if (cp === 0x034f) {
    return "Combining Grapheme Joiner";
  }
  if (cp === 0x061c) {
    return "Arabic Letter Mark (BiDi)";
  }
  if ((cp >= 0x200b && cp <= 0x200d) || cp === 0x2060 || cp === 0xfeff) {
    return "Zero-Width Invisible";
  }
  if (
    cp === 0x200e ||
    cp === 0x200f ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069)
  ) {
    return "BiDi Control (Trojan Source)";
  }
  if ((cp >= 0x2061 && cp <= 0x2064) || (cp >= 0x206a && cp <= 0x206f)) {
    return "Invisible Operator";
  }
  if (
    cp === 0x00a0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000
  ) {
    return "Deceptive Unicode Whitespace";
  }
  if (
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x17b4 ||
    cp === 0x17b5 ||
    (cp >= 0x180b && cp <= 0x180e) ||
    cp === 0x3164 ||
    cp === 0xffa0
  ) {
    return "Invisible Filler";
  }
  if ((cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef)) {
    return "Variation Selector";
  }
  if ((cp >= 0xfff9 && cp <= 0xfffb) || (cp >= 0xe0000 && cp <= 0xe007f)) {
    return "Unicode Tag / Annotation";
  }
  return null;
}

function getUnicodeScript(cp: number): string {
  if (
    (cp >= 0x0400 && cp <= 0x052f) ||
    (cp >= 0x2de0 && cp <= 0x2dff) ||
    (cp >= 0xa640 && cp <= 0xa69f) ||
    (cp >= 0x1c80 && cp <= 0x1c8f)
  ) {
    return "Cyrillic";
  }
  if ((cp >= 0x0370 && cp <= 0x03ff) || (cp >= 0x1f00 && cp <= 0x1fff)) {
    return "Greek";
  }
  if ((cp >= 0x0530 && cp <= 0x058f) || (cp >= 0xfb13 && cp <= 0xfb17)) {
    return "Armenian";
  }
  if (cp >= 0x0590 && cp <= 0x05ff) {
    return "Hebrew";
  }
  if (cp >= 0x0600 && cp <= 0x06ff) {
    return "Arabic";
  }
  if ((cp >= 0x13a0 && cp <= 0x13ff) || (cp >= 0xab70 && cp <= 0xabbf)) {
    return "Cherokee";
  }
  if (cp >= 0xff01 && cp <= 0xff5e) {
    return "Fullwidth Latin";
  }
  if (
    (cp >= 0x0080 && cp <= 0x02af) ||
    (cp >= 0x1d00 && cp <= 0x1dbf) ||
    (cp >= 0x1e00 && cp <= 0x1eff) ||
    (cp >= 0x2c60 && cp <= 0x2c7f) ||
    (cp >= 0xa720 && cp <= 0xa7ff) ||
    (cp >= 0xab30 && cp <= 0xab6f)
  ) {
    return "Latin Extended";
  }
  if (
    (cp >= 0x2010 && cp <= 0x2027) ||
    (cp >= 0x2030 && cp <= 0x205e) ||
    (cp >= 0x2212 && cp <= 0x2215) ||
    cp === 0xfe63 ||
    cp === 0x3002
  ) {
    return "Unicode Punctuation";
  }
  if ((cp >= 0x1d400 && cp <= 0x1d7ff) || (cp >= 0x2100 && cp <= 0x214f)) {
    return "Mathematical Alphanumeric";
  }
  return "Non-ASCII Unicode";
}

function mapCharToSkeleton(char: string, cp: number): string {
  const direct = CONFUSABLE_SKELETON_MAP.get(char);
  if (direct !== undefined) {
    return direct;
  }
  if (cp >= 0xff01 && cp <= 0xff5e) {
    return String.fromCharCode(cp - 0xfee0).toLowerCase();
  }
  const decomposed = char.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  if (decomposed.length > 0) {
    let allPrintableAscii = true;
    for (let i = 0; i < decomposed.length; i++) {
      const code = decomposed.charCodeAt(i);
      if (code < 0x21 || code > 0x7e) {
        allPrintableAscii = false;
        break;
      }
    }
    if (allPrintableAscii) {
      return decomposed.toLowerCase();
    }
  }
  return "?";
}

/**
 * Pure TypeScript RFC 3492 Punycode decoder so `xn--` package segments can be
 * inspected for concealed Unicode homographs without Node/browser host dependencies.
 */
function decodePunycodeLabel(encodedInput: string): string | null {
  const input = encodedInput.toLowerCase();
  const base = 36;
  const tMin = 1;
  const tMax = 26;
  const skew = 38;
  const damp = 700;
  let bias = 72;
  let n = 128;

  const output: number[] = [];
  const lastDelim = input.lastIndexOf("-");
  let pos = 0;

  if (lastDelim > 0) {
    for (let j = 0; j < lastDelim; j++) {
      const code = input.charCodeAt(j);
      if (code >= 0x80) {
        return null;
      }
      output.push(code);
    }
    pos = lastDelim + 1;
  } else if (lastDelim === 0) {
    pos = 1;
  }

  const adapt = (deltaVal: number, numPoints: number, firstTime: boolean): number => {
    let d = firstTime ? Math.floor(deltaVal / damp) : Math.floor(deltaVal / 2);
    d += Math.floor(d / numPoints);
    let k = 0;
    while (d > Math.floor(((base - tMin) * tMax) / 2)) {
      d = Math.floor(d / (base - tMin));
      k += base;
    }
    return k + Math.floor(((base - tMin + 1) * d) / (d + skew));
  };

  let i = 0;
  while (pos < input.length) {
    const oldi = i;
    let w = 1;
    for (let k = base; ; k += base) {
      if (pos >= input.length) {
        return null;
      }
      const cp = input.charCodeAt(pos++);
      let digit: number;
      if (cp >= 0x30 && cp <= 0x39) {
        digit = cp - 0x30 + 26;
      } else if (cp >= 0x61 && cp <= 0x7a) {
        digit = cp - 0x61;
      } else {
        return null;
      }
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) {
        break;
      }
      w *= base - t;
    }
    const outLen = output.length + 1;
    bias = adapt(i - oldi, outLen, oldi === 0);
    n += Math.floor(i / outLen);
    i %= outLen;
    if (n > 0x10ffff) {
      return null;
    }
    output.splice(i, 0, n);
    i++;
  }

  try {
    return String.fromCodePoint(...output);
  } catch (_err) {
    return null;
  }
}

function decodePunycodePackageName(packageName: string): string | null {
  const segments = packageName.split("/");
  let decodedAny = false;
  const decodedSegments = segments.map((seg) => {
    const hasAt = seg.startsWith("@");
    const core = hasAt ? seg.slice(1) : seg;
    if (core.toLowerCase().startsWith("xn--")) {
      const decoded = decodePunycodeLabel(core.slice(4));
      if (decoded !== null) {
        decodedAny = true;
        return hasAt ? `@${decoded}` : decoded;
      }
    }
    return seg;
  });
  return decodedAny ? decodedSegments.join("/") : null;
}

/**
 * True Damerau-Levenshtein / Optimal String Alignment distance supporting
 * single-character insertions, deletions, substitutions, and adjacent transpositions.
 */
export function damerauLevenshteinDistance(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  const lenA = a.length;
  const lenB = b.length;
  if (lenA === 0) {
    return lenB;
  }
  if (lenB === 0) {
    return lenA;
  }

  const dp: number[][] = Array.from({ length: lenA + 1 }, () => new Array<number>(lenB + 1).fill(0));
  for (let i = 0; i <= lenA; i++) {
    dp[i][0] = i;
  }
  for (let j = 0; j <= lenB; j++) {
    dp[0][j] = j;
  }

  for (let i = 1; i <= lenA; i++) {
    for (let j = 1; j <= lenB; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      let best = Math.min(
        dp[i - 1][j] + 1, // deletion
        dp[i][j - 1] + 1, // insertion
        dp[i - 1][j - 1] + cost // substitution
      );
      if (
        i > 1 &&
        j > 1 &&
        a.charCodeAt(i - 1) === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === b.charCodeAt(j - 1)
      ) {
        best = Math.min(best, dp[i - 2][j - 2] + 1); // adjacent transposition
      }
      dp[i][j] = best;
    }
  }

  return dp[lenA][lenB];
}

function normalizeDelimiters(packageName: string): string {
  const lower = packageName.toLowerCase();
  if (lower.startsWith("@")) {
    const slashIdx = lower.indexOf("/");
    if (slashIdx > 1) {
      const scope = lower.slice(1, slashIdx).replace(/[-_.]/g, "");
      const name = lower.slice(slashIdx + 1).replace(/[-_.]/g, "");
      return `@${scope}/${name}`;
    }
  }
  return lower.replace(/[-_.]/g, "");
}

function splitScope(packageName: string): { scope: string | null; base: string } {
  if (packageName.startsWith("@")) {
    const slashIdx = packageName.indexOf("/");
    if (slashIdx > 1) {
      return {
        scope: packageName.slice(0, slashIdx),
        base: packageName.slice(slashIdx + 1),
      };
    }
  }
  return { scope: null, base: packageName };
}

/**
 * Prevents false-positives on sibling packages that differ only in a <=3-char
 * acronym suffix after a shared hyphen prefix (e.g. `client-sns` vs `client-ses`).
 * Adjacent transpositions (e.g. `react-dmo` vs `react-dom`, `date-fsn` vs `date-fns`)
 * and insertions/deletions (`react-domm` vs `react-dom`) are still caught.
 */
function isShortAcronymSiblingSubstitution(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const lastHyphenA = a.lastIndexOf("-");
  const lastHyphenB = b.lastIndexOf("-");
  if (lastHyphenA <= 0 || lastHyphenA !== lastHyphenB) {
    return false;
  }
  if (a.slice(0, lastHyphenA + 1) !== b.slice(0, lastHyphenB + 1)) {
    return false;
  }
  const suffixA = a.slice(lastHyphenA + 1);
  const suffixB = b.slice(lastHyphenB + 1);
  if (suffixA.length > 3 || suffixB.length > 3) {
    return false;
  }
  let diffCount = 0;
  for (let i = 0; i < suffixA.length; i++) {
    if (suffixA[i] !== suffixB[i]) {
      diffCount++;
    }
  }
  // Single-char substitution has diffCount === 1; adjacent transposition has diffCount === 2
  return diffCount === 1;
}

function findClosestSkeletonTarget(
  skeleton: string,
  projectSet: ReadonlySet<string>
): string | undefined {
  if (!skeleton || skeleton.includes("?") && skeleton.replace(/\?/g, "").length === 0) {
    return undefined;
  }
  if (POPULAR_PACKAGES.has(skeleton) || projectSet.has(skeleton)) {
    return skeleton;
  }
  const mappedScoped = WELL_KNOWN_SCOPED_PACKAGES.get(skeleton);
  if (mappedScoped !== undefined) {
    return mappedScoped;
  }

  const normalizedSkeleton = normalizeDelimiters(skeleton);
  const allTargets: string[] = [...POPULAR_PACKAGES, ...projectSet];

  for (const target of allTargets) {
    if (normalizedSkeleton.length >= 4 && normalizeDelimiters(target) === normalizedSkeleton) {
      return target;
    }
  }

  if (skeleton.length < 3) {
    return undefined;
  }

  let bestTarget: string | undefined;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const target of allTargets) {
    if (Math.abs(target.length - skeleton.length) > 1 || target.length < 3) {
      continue;
    }
    const dist = damerauLevenshteinDistance(skeleton, target);
    if (dist === 1) {
      const lengthPenalty = Math.abs(target.length - skeleton.length) * 0.1;
      const popularityBonus = POPULAR_PACKAGES.has(target) ? 0 : 0.05;
      const score = dist + lengthPenalty + popularityBonus;
      if (score < bestScore) {
        bestScore = score;
        bestTarget = target;
      }
    }
  }

  return bestTarget;
}

interface TyposquatMatch {
  target: string;
  distance: number;
  risk: SecurityRiskLevel;
  reason: "case" | "delimiter" | "edit-distance";
}

function findBestTyposquatMatch(
  packageName: string,
  candidates: Iterable<string>
): TyposquatMatch | undefined {
  const lowerPkg = packageName.toLowerCase();

  // Check exact case-only mismatch first (e.g. "React" -> "react")
  if (packageName !== lowerPkg) {
    for (const target of candidates) {
      if (target === lowerPkg) {
        return { target, distance: 0, risk: "high", reason: "case" };
      }
    }
  }

  const normPkg = normalizeDelimiters(lowerPkg);
  if (normPkg.length >= 4) {
    for (const target of candidates) {
      if (target === lowerPkg) {
        continue;
      }
      if (normalizeDelimiters(target) === normPkg) {
        return { target, distance: 1, risk: "high", reason: "delimiter" };
      }
    }
  }

  const { scope: pkgScope, base: pkgBase } = splitScope(lowerPkg);
  let bestMatch: TyposquatMatch | undefined;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const target of candidates) {
    if (target === lowerPkg) {
      continue;
    }

    const { scope: targetScope, base: targetBase } = splitScope(target);

    // Do not cross-match scoped vs unscoped here (handled separately by missing-scope check)
    if ((pkgScope === null) !== (targetScope === null)) {
      continue;
    }

    // If scopes match identically, evaluate distance/length rules strictly on the base name
    const cmpA = pkgScope !== null && pkgScope === targetScope ? pkgBase : lowerPkg;
    const cmpB = pkgScope !== null && pkgScope === targetScope ? targetBase : target;

    const minLen = Math.min(cmpA.length, cmpB.length);
    const maxLen = Math.max(cmpA.length, cmpB.length);

    if (minLen < 4) {
      continue;
    }

    const maxAllowedDistance = minLen >= 9 ? 2 : 1;
    if (Math.abs(cmpA.length - cmpB.length) > maxAllowedDistance) {
      continue;
    }

    const dist = damerauLevenshteinDistance(cmpA, cmpB);
    if (dist === 0 || dist > maxAllowedDistance) {
      continue;
    }

    if (dist === 1 && isShortAcronymSiblingSubstitution(cmpA, cmpB)) {
      continue;
    }

    const similarity = 1 - dist / maxLen;
    if (dist === 2 && similarity < 0.78) {
      continue;
    }

    const risk: SecurityRiskLevel = dist === 1 || similarity >= 0.85 ? "high" : "medium";
    const score = dist + Math.abs(cmpA.length - cmpB.length) * 0.15 - similarity * 0.1;

    if (score < bestScore) {
      bestScore = score;
      bestMatch = {
        target,
        distance: dist,
        risk,
        reason: "edit-distance",
      };
    }
  }

  return bestMatch;
}

export function analyzePackageSecurity(
  packageName: string,
  metadata?: RegistryTrustMetadata,
  options?: SecurityAnalysisOptions
): SecurityAnalysisResult {
  const issues: SecurityIssue[] = [];

  const trimmed = packageName;
  if (!trimmed) {
    return {
      packageName,
      highestRisk: "none",
      isSuspicious: false,
      issues: [],
    };
  }

  const projectSet = new Set<string>();
  if (options?.projectPackages) {
    for (const pkg of options.projectPackages) {
      projectSet.add(pkg.toLowerCase());
    }
  }

  const trustedSet = new Set<string>();
  if (options?.trustedPackages) {
    for (const pkg of options.trustedPackages) {
      trustedSet.add(pkg.toLowerCase());
    }
  }

  // Explicitly user-trusted packages bypass heuristic flagging (unless OSV malware advisory exists)
  const isExplicitlyTrusted =
    trimmed === trimmed.toLowerCase() && trustedSet.has(trimmed.toLowerCase());

  const enableHomograph = options?.enableHomographCheck ?? true;
  const enableTyposquat = options?.enableTyposquatCheck ?? true;
  const enableSlopsquat = options?.enableSlopsquatCheck ?? true;

  let detectedInvisibleOrHomograph = false;

  // 1. Homograph, Confusable, Punycode & Zero-Width / BiDi Detection
  if (enableHomograph && !isExplicitlyTrusted) {
    const invisibleChars: ConfusableCharDetail[] = [];
    const confusableChars: ConfusableCharDetail[] = [];
    let skeleton = "";
    let strippedRaw = "";
    let hasAsciiLetter = false;

    for (const char of trimmed) {
      const cp = char.codePointAt(0) ?? 0;
      const invisibleCategory = getInvisibleCharCategory(cp);
      if (invisibleCategory !== null) {
        invisibleChars.push({
          char,
          codePoint: formatCodePoint(cp),
          script: invisibleCategory,
          replacement: "",
        });
        continue;
      }

      strippedRaw += char;

      if (cp <= 0x7f) {
        if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) {
          hasAsciiLetter = true;
        }
        skeleton += char.toLowerCase();
      } else {
        const script = getUnicodeScript(cp);
        const replacement = mapCharToSkeleton(char, cp);
        skeleton += replacement;
        confusableChars.push({
          char,
          codePoint: formatCodePoint(cp),
          script,
          replacement: replacement === "?" ? "" : replacement,
        });
      }
    }

    if (invisibleChars.length > 0) {
      detectedInvisibleOrHomograph = true;
      const targetPkg =
        findClosestSkeletonTarget(skeleton, projectSet) ??
        (strippedRaw.length > 0 && /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(strippedRaw)
          ? strippedRaw
          : undefined);
      const codeSummary = invisibleChars
        .map((c) => `${c.codePoint} (${c.script})`)
        .join(", ");

      issues.push({
        type: "zero-width",
        risk: "critical",
        message: `Invisible or control Unicode character detected in '${packageName}' [${codeSummary}].${
          targetPkg ? ` Did you mean '${targetPkg}'?` : ""
        }`,
        suggestedPackage: targetPkg,
        details: `Found ${invisibleChars.length} hidden/control character(s): ${codeSummary}. Attackers use zero-width and Trojan Source BiDi characters to disguise malicious imports.`,
        confusableChars: invisibleChars,
      });
    }

    if (confusableChars.length > 0) {
      detectedInvisibleOrHomograph = true;
      const targetPkg = findClosestSkeletonTarget(skeleton, projectSet);
      const scripts = Array.from(new Set(confusableChars.map((c) => c.script)));
      const isMixedScript = hasAsciiLetter;
      const charDescriptions = confusableChars
        .map((c) => `'${c.char}' (${c.codePoint}, ${c.script}${c.replacement ? ` -> '${c.replacement}'` : ""})`)
        .join(", ");

      issues.push({
        type: "homograph",
        risk: "critical",
        message: `${
          isMixedScript ? "Mixed-script homograph" : "Non-ASCII confusable"
        } attack detected in '${packageName}': ${charDescriptions}.${
          targetPkg ? ` Did you mean '${targetPkg}'?` : ""
        }`,
        suggestedPackage: targetPkg,
        details: `Detected ${scripts.join("/")} lookalike character(s) (${charDescriptions}) producing ASCII skeleton '${skeleton}'.`,
        confusableChars,
      });
    } else if (/(?:^|\/)xn--/i.test(strippedRaw) || /^@xn--/i.test(strippedRaw)) {
      detectedInvisibleOrHomograph = true;
      const decodedUnicode = decodePunycodePackageName(strippedRaw);
      let punycodeSkeleton = "";
      const punycodeConfusables: ConfusableCharDetail[] = [];

      if (decodedUnicode !== null) {
        for (const char of decodedUnicode) {
          const cp = char.codePointAt(0) ?? 0;
          if (cp <= 0x7f) {
            punycodeSkeleton += char.toLowerCase();
          } else {
            const script = getUnicodeScript(cp);
            const replacement = mapCharToSkeleton(char, cp);
            punycodeSkeleton += replacement;
            punycodeConfusables.push({
              char,
              codePoint: formatCodePoint(cp),
              script,
              replacement: replacement === "?" ? "" : replacement,
            });
          }
        }
      }

      const targetPkg = punycodeSkeleton
        ? findClosestSkeletonTarget(punycodeSkeleton, projectSet)
        : undefined;
      const decodedDetail = decodedUnicode ? ` (decodes to '${decodedUnicode}')` : "";

      issues.push({
        type: "homograph",
        risk: "critical",
        message: `Punycode IDN homograph prefix ('xn--') detected in '${packageName}'${decodedDetail}.${
          targetPkg ? ` Did you mean '${targetPkg}'?` : ""
        }`,
        suggestedPackage: targetPkg,
        details: `Package uses Punycode encoding '${strippedRaw}'${decodedDetail}${
          punycodeConfusables.length > 0
            ? ` containing ${punycodeConfusables.map((c) => `'${c.char}' (${c.codePoint})`).join(", ")}`
            : ""
        }.`,
        confusableChars: punycodeConfusables.length > 0 ? punycodeConfusables : undefined,
      });
    }
  }

  // 2. Typosquatting & Combo-Squatting Detection
  // Skip if homograph/zero-width already caught it, or if exact match in POPULAR_PACKAGES / trustedPackages
  if (enableTyposquat && !detectedInvisibleOrHomograph && !isExplicitlyTrusted) {
    const lowerPkg = trimmed.toLowerCase();
    const isExactPopular =
      trimmed === lowerPkg &&
      (POPULAR_PACKAGES.has(lowerPkg) || KNOWN_LEGITIMATE_LOOKALIKES.has(lowerPkg));

    if (!isExactPopular) {
      const issueCountBeforeSquatChecks = issues.length;
      let matchedSquat = false;

      // 2a. Missing or confused @scope on well-known scoped packages
      const knownScopedTarget = WELL_KNOWN_SCOPED_PACKAGES.get(lowerPkg);
      if (knownScopedTarget !== undefined) {
        matchedSquat = true;
        issues.push({
          type: "combosquat",
          risk: "high",
          message: `Scope confusion / combo-squat risk: '${packageName}' omits or alters the official scope of '${knownScopedTarget}'. Did you mean '${knownScopedTarget}'?`,
          suggestedPackage: knownScopedTarget,
          details: `Unscoped or mis-scoped variants of popular scoped packages like '${knownScopedTarget}' are frequent targets for npm squatting and AI hallucinations.`,
        });
      }

      // Also check missing scope against custom scoped projectPackages (when unambiguous, base len >= 6)
      if (!matchedSquat && !lowerPkg.startsWith("@") && !projectSet.has(lowerPkg) && lowerPkg.length >= 6) {
        for (const projPkg of projectSet) {
          if (projPkg.startsWith("@") && projPkg.endsWith(`/${lowerPkg}`)) {
            matchedSquat = true;
            issues.push({
              type: "combosquat",
              risk: "high",
              message: `Package '${packageName}' matches scoped project dependency '${projPkg}' without its @scope. Did you mean '${projPkg}'?`,
              suggestedPackage: projPkg,
              details: `Found '${projPkg}' in project dependencies.`,
            });
            break;
          }
        }
      }

      // 2b. Damerau-Levenshtein & delimiter-swap typosquatting
      // Always check against POPULAR_PACKAGES (even if installed in projectPackages, so `npm i axois` is caught!)
      if (!matchedSquat) {
        const popularMatch = findBestTyposquatMatch(trimmed, POPULAR_PACKAGES);
        if (popularMatch !== undefined) {
          matchedSquat = true;
          const reasonDesc =
            popularMatch.reason === "case"
              ? "capitalization mismatch (npm package names are lowercase)"
              : popularMatch.reason === "delimiter"
              ? "delimiter/hyphen mismatch"
              : `edit distance ${popularMatch.distance}`;
          issues.push({
            type: "typosquat",
            risk: popularMatch.risk,
            message: `Potential typosquat of popular package '${popularMatch.target}' (${reasonDesc}). Did you mean '${popularMatch.target}'?`,
            suggestedPackage: popularMatch.target,
            details: `'${packageName}' closely resembles popular package '${popularMatch.target}' (${reasonDesc}).`,
          });
        }
      }

      // Check against projectPackages only when packageName itself is NOT already in projectPackages
      if (!matchedSquat && !projectSet.has(lowerPkg) && projectSet.size > 0) {
        const projectMatch = findBestTyposquatMatch(trimmed, projectSet);
        if (projectMatch !== undefined) {
          matchedSquat = true;
          issues.push({
            type: "typosquat",
            risk: projectMatch.risk,
            message: `Potential typo of project dependency '${projectMatch.target}'. Did you mean '${projectMatch.target}'?`,
            suggestedPackage: projectMatch.target,
            details: `'${packageName}' closely resembles installed project dependency '${projectMatch.target}'.`,
          });
        }
      }

      // 2c. Suspicious combo-squat affixes (-js, -npm, -official, -node, node-)
      const isInProject = Boolean(metadata?.isInProject) || projectSet.has(lowerPkg);
      const hasLowOrUnknownDownloads =
        metadata?.downloads === undefined || metadata.downloads < 5000;

      if (!matchedSquat && !isInProject && hasLowOrUnknownDownloads && !lowerPkg.startsWith("@")) {
        for (const rule of COMBOSQUAT_AFFIX_RULES) {
          let baseCandidate: string | null = null;
          if (rule.kind === "suffix" && lowerPkg.endsWith(rule.affix)) {
            baseCandidate = lowerPkg.slice(0, -rule.affix.length);
          } else if (rule.kind === "prefix" && lowerPkg.startsWith(rule.affix)) {
            baseCandidate = lowerPkg.slice(rule.affix.length);
          }

          if (baseCandidate !== null && baseCandidate.length >= 3 && POPULAR_PACKAGES.has(baseCandidate)) {
            issues.push({
              type: "combosquat",
              risk: rule.risk,
              message: `Suspicious combo-squat affix '${rule.affix}' around popular package '${baseCandidate}'. Did you mean '${baseCandidate}'?`,
              suggestedPackage: baseCandidate,
              details: `Attackers register '${packageName}' around popular package '${baseCandidate}' to trap developers and AI coding assistants.`,
            });
            break;
          }
        }
      }

      // 2d. Established packages (high registry adoption) that merely resemble a popular
      // name are legitimate projects in their own right: keep the hint, drop the alarm.
      if (
        metadata?.downloads !== undefined &&
        metadata.downloads >= ESTABLISHED_PACKAGE_MONTHLY_DOWNLOADS
      ) {
        for (let i = issueCountBeforeSquatChecks; i < issues.length; i++) {
          const issue = issues[i];
          issues[i] = {
            ...issue,
            risk: "low",
            message: `${issue.message} ('${packageName}' is an established package with ${metadata.downloads.toLocaleString(
              "en-US"
            )} monthly downloads, so this is likely intentional.)`,
          };
        }
      }
    }
  }

  // 3. Registry Trust, Advisories, Deprecation & Slopsquatting Evaluation
  if (metadata !== undefined) {
    // 3a. OSV Malware & Vulnerability Advisories
    // - MAL-* / CWE-506 malware advisories are ALWAYS critical (even for trusted/installed packages).
    // - Ordinary CVE/GHSA advisories on a legitimate package are version-upgrade hints ("vulnerability-advisory",
    //   low risk), NOT malware or supply-chain impersonation, so well-known packages like webpack or astro are
    //   never mislabeled as "suspicious" or "malware-advisory".
    if (metadata.advisories && metadata.advisories.length > 0) {
      const malwareAdvisories = metadata.advisories.filter(
        (adv) => adv.isMalware || adv.id.toUpperCase().startsWith("MAL-")
      );
      if (malwareAdvisories.length > 0) {
        const summaryText = malwareAdvisories
          .map((adv) => `${adv.id}${adv.summary ? `: ${adv.summary}` : ""}`)
          .join("; ");
        issues.push({
          type: "malware-advisory",
          risk: "critical",
          message: `Known malicious npm package '${packageName}' flagged by security advisory (${malwareAdvisories
            .map((a) => a.id)
            .join(", ")})! Do NOT install or execute.`,
          details: summaryText,
        });
      } else if (!isExplicitlyTrusted) {
        const summaryText = metadata.advisories
          .map((adv) => `${adv.id}${adv.summary ? `: ${adv.summary}` : ""}`)
          .join("; ");
        const ids = metadata.advisories.map((a) => a.id).join(", ");
        const count = metadata.advisories.length;
        const noun = count === 1 ? "advisory" : "advisories";
        const checkedVer = metadata.checkedVersion;
        const latestVer = metadata.latestVersion;
        const subject = checkedVer ? `'${packageName}@${checkedVer}'` : `Package '${packageName}'`;
        const upgradeHint =
          checkedVer && latestVer && checkedVer !== latestVer
            ? ` Latest version is ${latestVer}.`
            : "";
        issues.push({
          type: "vulnerability-advisory",
          risk: "low",
          message: `${subject} has ${count} known vulnerability ${noun} (${ids}).${upgradeHint}`,
          details: summaryText,
        });
      }
    }

    // 3b. Deprecation Warning (package-level OR installed-version deprecation)
    const enableDeprecated = options?.enableDeprecatedCheck ?? true;
    const isDeprecated = Boolean(metadata.deprecated || metadata.installedDeprecated);
    if (enableDeprecated && !isExplicitlyTrusted) {
      if (metadata.deprecated) {
        issues.push({
          type: "deprecated",
          risk: "medium",
          message: `Package '${packageName}' is deprecated: ${metadata.deprecated}`,
          details: metadata.deprecated,
        });
      } else if (metadata.installedDeprecated) {
        const installedTag = metadata.checkedVersion
          ? `'${packageName}@${metadata.checkedVersion}'`
          : `Installed version of '${packageName}'`;
        const latestHint =
          metadata.latestVersion && metadata.latestVersion !== metadata.checkedVersion
            ? ` (latest version is ${metadata.latestVersion})`
            : "";
        issues.push({
          type: "deprecated",
          risk: "medium",
          message: `${installedTag} is deprecated: ${metadata.installedDeprecated}${latestHint}`,
          details: metadata.installedDeprecated,
        });
      }
    }

    // 3c. Unmaintained / Stale Library Detection (no new releases for >= N years)
    const enableUnmaintained = options?.enableUnmaintainedCheck ?? true;
    if (enableUnmaintained && !isExplicitlyTrusted && !isDeprecated && metadata.lastPublishedAt) {
      const lastPublishedMs = Date.parse(metadata.lastPublishedAt);
      if (!Number.isNaN(lastPublishedMs)) {
        const thresholdYears = Math.max(1, options?.unmaintainedThresholdYears ?? 3);
        const ageYears = (Date.now() - lastPublishedMs) / (1000 * 60 * 60 * 24 * 365.25);
        if (ageYears >= thresholdYears) {
          const wholeYears = Math.floor(ageYears);
          const dateStr = new Date(lastPublishedMs).toISOString().slice(0, 10);
          issues.push({
            type: "unmaintained",
            risk: "medium",
            message: `Package '${packageName}' appears unmaintained — no new release in ${wholeYears}+ year${
              wholeYears === 1 ? "" : "s"
            } (last published ${dateStr}).`,
            details: `Libraries without releases for ${thresholdYears}+ years may have unpatched bugs or incompatible tooling. Consider checking for an actively maintained alternative.`,
          });
        }
      }
    }

    // 3d. Slopsquatting & Undeclared Dependency Trust Signals
    if (enableSlopsquat && !isExplicitlyTrusted && metadata.existsOnNpm && !metadata.isInProject) {
      const ageThresholdDays = options?.newPackageAgeThresholdDays ?? 30;
      const minDownloadsThreshold = options?.minDownloadsThreshold ?? 100;

      let packageAgeDays: number | undefined;
      if (metadata.createdAt) {
        const createdTime = Date.parse(metadata.createdAt);
        if (!Number.isNaN(createdTime)) {
          packageAgeDays = Math.max(0, (Date.now() - createdTime) / (1000 * 60 * 60 * 24));
        }
      }

      const isNewPackage = packageAgeDays !== undefined && packageAgeDays <= ageThresholdDays;
      const isVeryNewPackage = packageAgeDays !== undefined && packageAgeDays < 7;
      const isUltraLowDownloads =
        metadata.downloads !== undefined && metadata.downloads < minDownloadsThreshold;
      const isModeratelyLowDownloads =
        metadata.downloads !== undefined && metadata.downloads < Math.max(minDownloadsThreshold * 5, 500);

      if (isNewPackage && isUltraLowDownloads) {
        const roundedDays = Math.floor(packageAgeDays ?? 0);
        issues.push({
          type: "slopsquat-risk",
          risk: "high",
          message: `High slopsquatting risk: undeclared package '${packageName}' was created ${roundedDays} day(s) ago and has only ${metadata.downloads} recent downloads.`,
          details: `Newly registered packages (<= ${ageThresholdDays} days) with ultra-low downloads (< ${minDownloadsThreshold}) match the profile of AI-hallucinated slopsquatting traps.`,
        });
      } else if (isNewPackage) {
        const roundedDays = Math.floor(packageAgeDays ?? 0);
        const ageRisk: SecurityRiskLevel =
          isVeryNewPackage || isModeratelyLowDownloads || Boolean(metadata.hasInstallScripts)
            ? "high"
            : "medium";
        issues.push({
          type: "slopsquat-risk",
          risk: ageRisk,
          message: `Slopsquatting risk: undeclared package '${packageName}' was published only ${roundedDays} day(s) ago (threshold: ${ageThresholdDays} days).`,
          details: `Verify that '${packageName}' is the intended official package before installing.`,
        });
      } else if (isUltraLowDownloads) {
        const dlRisk: SecurityRiskLevel = metadata.hasInstallScripts ? "high" : "medium";
        issues.push({
          type: "slopsquat-risk",
          risk: dlRisk,
          message: `Slopsquatting / low-adoption risk: undeclared package '${packageName}' has only ${metadata.downloads} downloads (threshold: ${minDownloadsThreshold}).`,
          details: `Packages with ultra-low download volume that are not listed in package.json may be AI hallucinations or squatted names.`,
        });
      }

      if (metadata.hasInstallScripts) {
        const scriptRisk: SecurityRiskLevel =
          metadata.downloads === undefined || metadata.downloads < 10000 ? "high" : "medium";
        issues.push({
          type: "install-script",
          risk: scriptRisk,
          message: `Undeclared package '${packageName}' defines preinstall/install/postinstall lifecycle scripts${
            metadata.downloads !== undefined ? ` (${metadata.downloads.toLocaleString("en-US")} downloads)` : ""
          }.`,
          details:
            "Lifecycle install scripts execute arbitrary shell/Node code automatically during `npm install`.",
        });
      }

      if (
        !isNewPackage &&
        !isUltraLowDownloads &&
        metadata.hasRepository === false &&
        (metadata.maintainersCount !== undefined && metadata.maintainersCount <= 1) &&
        metadata.downloads !== undefined &&
        metadata.downloads < 1000
      ) {
        issues.push({
          type: "unlisted-package",
          risk: "low",
          message: `Undeclared package '${packageName}' has limited provenance metadata (no repository link, single maintainer, < 1,000 downloads).`,
          details: "Verify package ownership before adding it to package.json.",
        });
      }
    }

    // 3e. Ghost / Phantom Dependency Detection (imported in code without being listed in package.json)
    // Suppressed when an attack/impersonation/slopsquat finding is already present so we never
    // suggest adding a suspicious or mistyped package to package.json.
    const enableGhost = options?.enableGhostDependencyCheck === true;
    const hasSupplyChainThreat = issues.some(
      (i) =>
        i.type === "homograph" ||
        i.type === "zero-width" ||
        i.type === "typosquat" ||
        i.type === "combosquat" ||
        i.type === "malware-advisory" ||
        i.type === "slopsquat-risk"
    );
    if (
      enableGhost &&
      !isExplicitlyTrusted &&
      !hasSupplyChainThreat &&
      metadata.existsOnNpm &&
      !metadata.isInProject
    ) {
      if (metadata.resolvedInNodeModules) {
        issues.push({
          type: "ghost-dependency",
          risk: "medium",
          message: `Ghost dependency '${packageName}' (hoisted v${metadata.resolvedInNodeModules} in node_modules) is imported directly without being declared in package.json.`,
          details: `This import only resolves because another package hoisted '${packageName}' into node_modules. Add it explicitly to package.json so updates or pnpm/Yarn PnP do not break your build.`,
        });
      } else {
        issues.push({
          type: "ghost-dependency",
          risk: "medium",
          message: `Ghost / undeclared dependency '${packageName}' is imported in code but not listed in package.json.`,
          details: `Add '${packageName}' to package.json (e.g. npm install ${packageName}) so builds and deployments stay reproducible.`,
        });
      }
    }
  }

  // Compute highestRisk & top suggestedReplacement
  let highestRisk: SecurityRiskLevel = "none";
  let highestPriority = 0;

  for (const issue of issues) {
    const priority = RISK_PRIORITY.get(issue.risk) ?? 0;
    if (priority > highestPriority) {
      highestPriority = priority;
      highestRisk = issue.risk;
    }
  }

  const sortedByRisk = [...issues].sort(
    (a, b) => (RISK_PRIORITY.get(b.risk) ?? 0) - (RISK_PRIORITY.get(a.risk) ?? 0)
  );
  const suggestedReplacement = sortedByRisk.find((i) => Boolean(i.suggestedPackage))?.suggestedPackage;

  return {
    packageName,
    highestRisk,
    isSuspicious:
      highestRisk === "critical" || highestRisk === "high" || highestRisk === "medium",
    issues,
    suggestedReplacement,
  };
}
