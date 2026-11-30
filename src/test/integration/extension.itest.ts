import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { after, before, describe, it } from "mocha";

const ROOT = path.resolve(__dirname, "../../../test-fixtures/vibe-app");
const APP = vscode.Uri.file(path.join(ROOT, "app.tsx"));
const PKG = vscode.Uri.file(path.join(ROOT, "package.json"));
const SETTINGS_DIR = path.join(ROOT, ".vscode");
const SOURCE = "npm-import-validator";

/** 0-based line numbers in test-fixtures/vibe-app/app.tsx */
const LINE = {
  react: 0,
  homograph: 1,
  axois: 2,
  lodash: 3,
  nodeFs: 4,
  path: 5,
  supabase: 6,
  supabaseSquat: 7,
  alias: 8,
  relative: 9,
  zod: 10,
  crossenv: 11,
  hallucinated: 12,
  comment: 13,
  template: 14,
};
/** 0-based line of `"axois"` in test-fixtures/vibe-app/package.json */
const PKG_AXOIS_LINE = 4;
const PKG_REACT_LINE = 3;

async function waitFor<T>(
  probe: () => T | undefined | false | Promise<T | undefined | false>,
  what: string,
  timeoutMs = 90000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function ours(uri: vscode.Uri): vscode.Diagnostic[] {
  return vscode.languages.getDiagnostics(uri).filter((d) => d.source === SOURCE);
}

function onLine(uri: vscode.Uri, line: number): vscode.Diagnostic[] {
  return ours(uri).filter((d) => d.range.start.line === line);
}

function messages(diagnostics: vscode.Diagnostic[]): string {
  return diagnostics.map((d) => d.message).join(" | ");
}

function hoverText(hovers: vscode.Hover[]): string {
  return hovers
    .flatMap((h) => h.contents)
    .map((c) => (typeof c === "string" ? c : (c as vscode.MarkdownString).value))
    .join("\n");
}

describe("NPM Import Validator (extension host)", () => {
  let settingsDirExisted = false;

  before(async () => {
    settingsDirExisted = fs.existsSync(SETTINGS_DIR);
    const extension = vscode.extensions.all.find((e) => e.packageJSON.name === "npm-import-validator");
    assert.ok(extension, "extension not loaded");
    await extension.activate();

    const document = await vscode.workspace.openTextDocument(APP);
    await vscode.window.showTextDocument(document);
    // Wait for the full validation pass (it needs the registry and OSV).
    await waitFor(
      () => onLine(APP, LINE.hallucinated).length > 0 && onLine(APP, LINE.crossenv).length > 0,
      "diagnostics for app.tsx"
    );
  });

  after(async () => {
    await vscode.workspace
      .getConfiguration("npmImportValidator")
      .update("trustedPackages", undefined, vscode.ConfigurationTarget.Workspace);
    if (!settingsDirExisted && fs.existsSync(SETTINGS_DIR)) {
      fs.rmSync(SETTINGS_DIR, { recursive: true, force: true });
    }
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  it("registers its commands", async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const id of [
      "validateImports",
      "validateWorkspace",
      "showPackageInfo",
      "openNpmPage",
      "openSocketPage",
      "trustPackage",
      "clearCache",
    ]) {
      assert.ok(commands.includes(`npm-import-validator.${id}`), `missing command ${id}`);
    }
  });

  it("reports a homograph as an error on the specifier, citing the code point", () => {
    const diagnostics = onLine(APP, LINE.homograph);
    const homograph = diagnostics.find((d) => d.message.includes("U+0435"));
    assert.ok(homograph, messages(diagnostics));
    assert.strictEqual(homograph.severity, vscode.DiagnosticSeverity.Error);
    assert.ok(homograph.message.includes("react"), homograph.message);
    // Range covers exactly `rеact/jsx-runtime` (inside the quotes), not the whole statement.
    assert.deepStrictEqual(
      [homograph.range.start.character, homograph.range.end.character],
      [21, 38]
    );
  });

  it("reports typosquats and known malware, even for an installed dependency", () => {
    const axois = messages(onLine(APP, LINE.axois));
    assert.match(axois, /axios/);
    assert.match(axois, /malicious/i);

    assert.match(messages(onLine(APP, LINE.supabaseSquat)), /@supabase\/supabase-js/);
    assert.match(messages(onLine(APP, LINE.crossenv)), /malicious/i);
  });

  it("reports hallucinated packages as missing from npm", () => {
    assert.match(messages(onLine(APP, LINE.hallucinated)), /not found on npm registry/);
  });

  it("leaves legitimate, built-in, aliased, relative, commented and template imports alone", () => {
    for (const [name, line] of Object.entries(LINE)) {
      if (["homograph", "axois", "supabaseSquat", "crossenv", "hallucinated"].includes(name)) {
        continue;
      }
      assert.deepStrictEqual(messages(onLine(APP, line)), "", `unexpected diagnostic on ${name}`);
    }
  });

  it("shows a security hover with code points and clean package names", async () => {
    const homograph = hoverText(
      await vscode.commands.executeCommand<vscode.Hover[]>(
        "vscode.executeHoverProvider",
        APP,
        new vscode.Position(LINE.homograph, 25)
      )
    );
    assert.match(homograph, /SUPPLY-CHAIN SECURITY ALERT/);
    assert.match(homograph, /U\+0435/);
    assert.match(homograph, /`react`/);

    const supabase = hoverText(
      await vscode.commands.executeCommand<vscode.Hover[]>(
        "vscode.executeHoverProvider",
        APP,
        new vscode.Position(LINE.supabase, 35)
      )
    );
    assert.match(supabase, /`@supabase\/supabase-js`/);
    assert.doesNotMatch(supabase, /supabase\\-js/, "package name must not be markdown-escaped inside code");

    const builtin = hoverText(
      await vscode.commands.executeCommand<vscode.Hover[]>(
        "vscode.executeHoverProvider",
        APP,
        new vscode.Position(LINE.nodeFs, 30)
      )
    );
    assert.match(builtin, /Built-in Module/);
  });

  it("shows security and version code lenses", async () => {
    const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>(
      "vscode.executeCodeLensProvider",
      APP
    );
    const titleOn = (line: number) =>
      lenses
        .filter((l) => l.range.start.line === line)
        .map((l) => l.command?.title ?? "")
        .join(" | ");
    assert.match(titleOn(LINE.homograph), /Suspicious .*react/);
    assert.match(titleOn(LINE.react), /^v\d+\.\d+\.\d+/);
  });

  it("offers a preferred quick fix that repairs the homograph and re-validates live", async () => {
    const document = await vscode.workspace.openTextDocument(APP);
    const editor = await vscode.window.showTextDocument(document);
    const homograph = onLine(APP, LINE.homograph).find((d) => d.message.includes("U+0435"));
    assert.ok(homograph);

    const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
      "vscode.executeCodeActionProvider",
      APP,
      homograph.range
    );
    const titles = actions.map((a) => a.title);
    const replace = actions.find(
      (a) => a.title === "Replace suspicious import 'rеact/jsx-runtime' with 'react/jsx-runtime'"
    );
    assert.ok(replace, titles.join(" | "));
    assert.strictEqual(replace.isPreferred, true);
    assert.ok(titles.some((t) => t.startsWith("Trust ")), titles.join(" | "));
    assert.ok(titles.some((t) => t.includes("Socket.dev")), titles.join(" | "));

    try {
      assert.ok(replace.edit && (await vscode.workspace.applyEdit(replace.edit)));
      assert.strictEqual(
        editor.document.lineAt(LINE.homograph).text,
        'import { jsx } from "react/jsx-runtime"; // Cyrillic е (U+0435)'
      );
      // validateOnType re-runs validation after the debounce; the line is now clean.
      await waitFor(() => onLine(APP, LINE.homograph).length === 0, "homograph diagnostics to clear", 30000);
    } finally {
      await vscode.window.showTextDocument(document);
      await vscode.commands.executeCommand("workbench.action.files.revert");
    }
    assert.ok(editor.document.lineAt(LINE.homograph).text.includes("rеact"), "fixture reverted");
  });

  it("validates package.json dependencies", async () => {
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(PKG));
    await waitFor(() => onLine(PKG, PKG_AXOIS_LINE).length > 0, "package.json diagnostics");
    const axois = messages(onLine(PKG, PKG_AXOIS_LINE));
    assert.match(axois, /axios/);
    assert.match(axois, /malicious/i);
    assert.strictEqual(messages(onLine(PKG, PKG_REACT_LINE)), "");
  });

  it("trusting a package silences the typosquat warning but never the malware advisory", async () => {
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(APP));
    await vscode.commands.executeCommand("npm-import-validator.trustPackage", "axois", APP);
    const after = await waitFor(() => {
      const diagnostics = onLine(APP, LINE.axois);
      return diagnostics.length > 0 && !/typosquat/i.test(messages(diagnostics)) ? diagnostics : undefined;
    }, "typosquat diagnostic to disappear after trusting");
    assert.match(messages(after), /malicious/i);
  });

  it("opens package info from a string or a tree item argument", async () => {
    await vscode.commands.executeCommand("npm-import-validator.showPackageInfo", "lodash");
    await vscode.commands.executeCommand("npm-import-validator.showPackageInfo", {
      importResult: { importName: "lodash" },
    });
    const tabLabels = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).map((t) => t.label);
    // The tab model is updated asynchronously after the panel is created.
    await waitFor(
      () => tabLabels().filter((label) => label === "NPM: lodash").length >= 2,
      `two package info panels (tabs: ${tabLabels().join(", ")})`,
      15000
    );
  });
});
