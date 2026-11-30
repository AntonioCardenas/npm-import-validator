/* eslint-disable @typescript-eslint/naming-convention -- environment variable names */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { runTests } from "@vscode/test-electron";

/**
 * Downloads VS Code (default: the minimum supported 1.82.0; override with
 * VSCODE_TEST_VERSION=stable) and runs the integration suite against the
 * `test-fixtures/vibe-app` workspace. Requires network access: the suite talks
 * to the live npm registry and OSV.dev.
 */
async function main(): Promise<void> {
  const extensionDevelopmentPath = path.resolve(__dirname, "../../../");
  const extensionTestsPath = path.resolve(__dirname, "./index");
  const workspacePath = path.resolve(extensionDevelopmentPath, "test-fixtures/vibe-app");

  // The extension host gets a throwaway HOME so the AI-agent setup tests write their
  // config files there, never into the developer's real ~/.claude, ~/.cursor, ~/.gemini.
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "niv-home-"));
  try {
    await runTests({
      version: process.env.VSCODE_TEST_VERSION ?? "1.82.0",
      extensionDevelopmentPath,
      extensionTestsPath,
      launchArgs: [workspacePath, "--disable-extensions", "--disable-workspace-trust"],
      extensionTestsEnv: { HOME: fakeHome, USERPROFILE: fakeHome },
    });
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("Integration tests failed:", error);
  process.exit(1);
});
