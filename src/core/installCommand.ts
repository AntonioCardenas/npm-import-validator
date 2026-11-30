/**
 * Parses shell commands an AI agent wants to run (`npm install x`, `pnpm add -D y`,
 * `npx z`, `bun create w`, ...) into the registry packages they would download, so
 * they can be vetted before anything executes. Pure TypeScript, no `vscode`.
 */

export type PackageManagerName = "npm" | "pnpm" | "yarn" | "bun";

/**
 * `install` adds packages to node_modules (lifecycle scripts run).
 * `execute` downloads a package and runs it immediately (npx, dlx, create).
 */
export type InstallAction = "install" | "execute";

export interface InstallTarget {
  manager: PackageManagerName;
  action: InstallAction;
  /** Spec exactly as written, e.g. `lodash@^4`, `alias@npm:react@18`. */
  spec: string;
  /** Registry package that will be downloaded. */
  packageName: string;
  version?: string;
  global: boolean;
}

export type UnverifiableReason = "git" | "url" | "file" | "github-shorthand";

export interface UnverifiableTarget {
  manager: PackageManagerName;
  spec: string;
  reason: UnverifiableReason;
}

export interface ParsedInstallCommand {
  targets: InstallTarget[];
  /** Sources outside the npm registry (git, URLs, local files) that can't be vetted by name. */
  unverifiable: UnverifiableTarget[];
  /** True when the command only installs/executes packages (plus `cd`), nothing else. */
  installOnly: boolean;
  /** True when at least one package-manager install/execute was found. */
  isInstallCommand: boolean;
  /** Non-default registry requested via `--registry` or `npm_config_registry`. */
  customRegistry?: string;
}

interface Segment {
  words: string[];
}

const SEGMENT_OPERATORS = ["&&", "||", ";", "|", "&", "\n"];

/**
 * Minimal POSIX-ish tokenizer: splits on unquoted operators, handles quotes and
 * backslash escapes. Subshells and command substitutions are split into their own
 * segments so packages installed inside them are still found.
 */
function tokenize(command: string): { segments: Segment[]; hasSubshell: boolean } {
  const segments: Segment[] = [];
  let words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: '"' | "'" | null = null;
  let hasSubshell = false;

  const endWord = () => {
    if (inWord) {
      words.push(current);
    }
    current = "";
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) {
      segments.push({ words });
    }
    words = [];
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < command.length && '"\\$`'.includes(command[i + 1])) {
        current += command[++i];
      } else if (ch === "`" || (ch === "$" && command[i + 1] === "(")) {
        // Command substitution inside double quotes: treat as its own segment.
        hasSubshell = true;
        endSegment();
        if (ch === "$") {
          i++;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "\\" && i + 1 < command.length) {
      if (command[i + 1] === "\n") {
        i++; // line continuation
        continue;
      }
      current += command[++i];
      inWord = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      endWord();
      continue;
    }
    if (ch === "`" || ch === "(" || ch === ")" || (ch === "$" && command[i + 1] === "(")) {
      hasSubshell = true;
      endSegment();
      if (ch === "$") {
        i++;
      }
      continue;
    }
    const op = SEGMENT_OPERATORS.find((o) => command.startsWith(o, i));
    if (op) {
      endSegment();
      i += op.length - 1;
      continue;
    }
    if ((ch === ">" || ch === "<") && !inWord) {
      // Redirection: drop the operator, keep parsing (target becomes a word we ignore).
      endWord();
      continue;
    }
    current += ch;
    inWord = true;
  }
  endSegment();
  return { segments, hasSubshell };
}

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPERS = new Set(["sudo", "command", "time", "nohup", "exec", "env", "doas"]);
const NEUTRAL_COMMANDS = new Set(["cd", "pushd", "popd", "true", ":"]);

/** Flags that take a separate value argument, per manager (`--flag value`). */
const VALUE_FLAGS: Record<PackageManagerName | "npx", ReadonlySet<string>> = {
  npm: new Set([
    "--registry", "--prefix", "-w", "--workspace", "--tag", "--userconfig", "--cache", "--save-prefix",
    "--before", "--omit", "--include", "--install-strategy", "-C", "--cpu", "--os", "--libc",
  ]),
  pnpm: new Set(["--filter", "-F", "-C", "--dir", "--registry", "--reporter", "--store-dir", "--virtual-store-dir"]),
  yarn: new Set(["--cwd", "--registry", "--modules-folder", "--cache-folder", "--mutex"]),
  bun: new Set(["--cwd", "--registry", "-c", "--config", "--backend", "--cache-dir", "--filter"]),
  npx: new Set(["--registry", "--cache", "--userconfig", "-w", "--workspace"]),
};

const NPM_INSTALL_ALIASES = new Set([
  "install", "i", "add", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall",
]);

const DEFAULT_REGISTRY = /^https?:\/\/registry\.(npmjs\.org|yarnpkg\.com)\/?$/i;

function commandName(word: string): string {
  const base = word.replace(/\\/g, "/").split("/").pop() ?? word;
  return base.replace(/\.(cmd|exe|ps1)$/i, "").toLowerCase();
}

/** Splits options from positionals, honouring flags that take a value. */
function splitArgs(
  args: string[],
  valueFlags: ReadonlySet<string>
): { positionals: string[]; flags: Map<string, string[]> } {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const addFlag = (name: string, value: string) => flags.set(name, [...(flags.get(name) ?? []), value]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        addFlag(arg.slice(0, eq), arg.slice(eq + 1));
      } else if (valueFlags.has(arg) && i + 1 < args.length) {
        addFlag(arg, args[++i]);
      } else {
        addFlag(arg, "");
      }
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, flags };
}

type ParsedSpec =
  | { kind: "registry"; packageName: string; version?: string }
  | { kind: "unverifiable"; reason: UnverifiableReason };

/** Parses an install spec (`name`, `@scope/name@1`, `alias@npm:real@2`, git/url/file). */
export function parsePackageSpec(spec: string): ParsedSpec {
  const s = spec.trim();
  const lower = s.toLowerCase();
  if (/^(\.{1,2}[\\/]|[\\/]|~[\\/]?|file:|link:|portal:|workspace:)/.test(lower) || /\.(tgz|tar\.gz|tar)$/.test(lower)) {
    return { kind: "unverifiable", reason: "file" };
  }
  if (/^(git\+|git:|git@|ssh:\/\/)/.test(lower) || /^(github|gitlab|bitbucket|gist):/.test(lower)) {
    return { kind: "unverifiable", reason: "git" };
  }
  if (/^https?:\/\//.test(lower)) {
    return { kind: "unverifiable", reason: "url" };
  }

  // `alias@npm:target@version`
  const aliasMatch = /^((?:@[^/@\s]+\/)?[^/@\s]+)@npm:(.+)$/.exec(s);
  if (aliasMatch) {
    return parsePackageSpec(aliasMatch[2]);
  }

  if (!s.startsWith("@") && s.includes("/")) {
    return { kind: "unverifiable", reason: "github-shorthand" };
  }

  const versionAt = s.indexOf("@", s.startsWith("@") ? 1 : 0);
  const packageName = versionAt > 0 ? s.slice(0, versionAt) : s;
  const version = versionAt > 0 ? s.slice(versionAt + 1) || undefined : undefined;
  if (!packageName || (s.startsWith("@") && !packageName.includes("/"))) {
    return { kind: "unverifiable", reason: "file" };
  }
  return { kind: "registry", packageName, version };
}

/** `npm create vite` -> `create-vite`, `@scope` -> `@scope/create`, `@scope/x` -> `@scope/create-x`. */
export function createPackageName(initializer: string): string {
  const bareScope = /^(@[^/@\s]+)(?:@(.+))?$/.exec(initializer);
  if (bareScope) {
    return `${bareScope[1]}/create${bareScope[2] ? `@${bareScope[2]}` : ""}`;
  }
  const parsed = parsePackageSpec(initializer);
  if (parsed.kind !== "registry") {
    return initializer;
  }
  const { packageName, version } = parsed;
  const suffix = version ? `@${version}` : "";
  if (packageName.startsWith("@")) {
    const [scope, name] = packageName.split("/");
    return `${name ? `${scope}/create-${name}` : `${scope}/create`}${suffix}`;
  }
  return packageName.startsWith("create-") ? `${packageName}${suffix}` : `create-${packageName}${suffix}`;
}

interface SegmentResult {
  recognized: boolean;
  specs: Array<{ spec: string; action: InstallAction; global: boolean }>;
  registry?: string;
}

function parseManagerSegment(manager: PackageManagerName | "npx" | "pnpx" | "bunx", args: string[]): SegmentResult {
  const none: SegmentResult = { recognized: false, specs: [] };

  if (manager === "npx" || manager === "pnpx" || manager === "bunx") {
    const { positionals, flags } = splitArgs(args, VALUE_FLAGS.npx);
    const explicit = [...(flags.get("--package") ?? []), ...(flags.get("-p") ?? [])].filter(Boolean);
    const specs = explicit.length > 0 ? explicit : positionals.slice(0, 1);
    return {
      recognized: true,
      specs: specs.map((spec) => ({ spec, action: "execute" as const, global: false })),
      registry: flags.get("--registry")?.[0],
    };
  }

  const valueFlags = VALUE_FLAGS[manager];
  // Global flags may precede the subcommand: `pnpm --filter web add x`, `npm --prefix ./app i x`.
  let index = 0;
  const leadingFlags: string[] = [];
  while (index < args.length && args[index].startsWith("-")) {
    const flag = args[index];
    const takesValue = !flag.includes("=") && valueFlags.has(flag) && index + 1 < args.length;
    leadingFlags.push(...args.slice(index, index + (takesValue ? 2 : 1)));
    index += takesValue ? 2 : 1;
  }
  // `yarn workspace <name> add x`
  if (manager === "yarn" && args[index] === "workspace" && args.length > index + 2) {
    index += 2;
  }
  const sub = args[index];
  const rest = [...leadingFlags, ...args.slice(index + 1)];
  if (!sub) {
    return none;
  }
  const { positionals, flags } = splitArgs(rest, valueFlags);
  const registry = flags.get("--registry")?.[0];
  const global = flags.has("-g") || flags.has("--global");
  const install = (specs: string[]): SegmentResult => ({
    recognized: true,
    specs: specs.map((spec) => ({ spec, action: "install" as const, global })),
    registry,
  });
  const execute = (specs: string[]): SegmentResult => ({
    recognized: true,
    specs: specs.map((spec) => ({ spec, action: "execute" as const, global: false })),
    registry,
  });
  const explicitPackages = [...(flags.get("--package") ?? []), ...(flags.get("-p") ?? [])].filter(Boolean);

  switch (manager) {
    case "npm":
      if (NPM_INSTALL_ALIASES.has(sub)) {
        return install(positionals);
      }
      if (sub === "exec" || sub === "x") {
        return execute(explicitPackages.length > 0 ? explicitPackages : positionals.slice(0, 1));
      }
      if (sub === "create" || sub === "init" || sub === "innit") {
        return positionals[0] ? execute([createPackageName(positionals[0])]) : { recognized: true, specs: [] };
      }
      return none;
    case "pnpm":
      if (sub === "add" || sub === "install" || sub === "i") {
        return install(positionals);
      }
      if (sub === "dlx") {
        return execute(explicitPackages.length > 0 ? explicitPackages : positionals.slice(0, 1));
      }
      if (sub === "create") {
        return positionals[0] ? execute([createPackageName(positionals[0])]) : { recognized: true, specs: [] };
      }
      return none;
    case "yarn":
      if (sub === "add") {
        return install(positionals);
      }
      if (sub === "global" && positionals[0] === "add") {
        return {
          recognized: true,
          specs: positionals.slice(1).map((spec) => ({ spec, action: "install" as const, global: true })),
          registry,
        };
      }
      if (sub === "dlx") {
        return execute(explicitPackages.length > 0 ? explicitPackages : positionals.slice(0, 1));
      }
      if (sub === "create") {
        return positionals[0] ? execute([createPackageName(positionals[0])]) : { recognized: true, specs: [] };
      }
      return none;
    case "bun":
      if (sub === "add" || sub === "a" || sub === "install" || sub === "i") {
        return install(positionals);
      }
      if (sub === "x") {
        return execute(positionals.slice(0, 1));
      }
      if (sub === "create" || sub === "c") {
        return positionals[0] ? execute([createPackageName(positionals[0])]) : { recognized: true, specs: [] };
      }
      return none;
  }
}

/**
 * Finds every registry package a shell command would install or execute.
 */
export function parseInstallCommand(command: string): ParsedInstallCommand {
  const { segments, hasSubshell } = tokenize(command);
  const result: ParsedInstallCommand = {
    targets: [],
    unverifiable: [],
    installOnly: !hasSubshell && segments.length > 0,
    isInstallCommand: false,
  };

  for (const segment of segments) {
    let words = segment.words;
    let envRegistry: string | undefined;

    // Strip leading environment assignments and wrappers (sudo, env, time, ...).
    for (;;) {
      const first = words[0];
      if (first === undefined) {
        break;
      }
      if (ENV_ASSIGNMENT.test(first)) {
        const [name, ...value] = first.split("=");
        if (name.toLowerCase() === "npm_config_registry") {
          envRegistry = value.join("=");
        }
        words = words.slice(1);
        continue;
      }
      if (WRAPPERS.has(commandName(first))) {
        words = words.slice(1);
        while (words[0]?.startsWith("-")) {
          // sudo -u user / env -i: skip flags (and a value for -u / -g).
          const flag = words[0];
          words = words.slice(["-u", "-g", "-C"].includes(flag) ? 2 : 1);
        }
        continue;
      }
      break;
    }

    if (words.length === 0) {
      continue;
    }
    const name = commandName(words[0]);
    const manager =
      name === "npm" || name === "pnpm" || name === "yarn" || name === "bun" || name === "npx" || name === "pnpx" || name === "bunx"
        ? name
        : undefined;

    if (!manager) {
      if (!NEUTRAL_COMMANDS.has(name)) {
        result.installOnly = false;
      }
      continue;
    }

    const parsed = parseManagerSegment(manager, words.slice(1));
    if (!parsed.recognized) {
      result.installOnly = false;
      continue;
    }
    result.isInstallCommand = true;
    const registry = parsed.registry ?? envRegistry;
    if (registry && !DEFAULT_REGISTRY.test(registry)) {
      result.customRegistry = registry;
    }
    const resolvedManager: PackageManagerName =
      manager === "npx" ? "npm" : manager === "pnpx" ? "pnpm" : manager === "bunx" ? "bun" : manager;

    for (const { spec, action, global } of parsed.specs) {
      const parsedSpec = parsePackageSpec(spec);
      if (parsedSpec.kind === "registry") {
        result.targets.push({
          manager: resolvedManager,
          action,
          spec,
          packageName: parsedSpec.packageName,
          version: parsedSpec.version,
          global,
        });
      } else {
        result.unverifiable.push({ manager: resolvedManager, spec, reason: parsedSpec.reason });
      }
    }
  }

  if (!result.isInstallCommand) {
    result.installOnly = false;
  }
  return result;
}
