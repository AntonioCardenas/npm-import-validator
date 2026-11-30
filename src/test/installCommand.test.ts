import { describe, it } from "mocha";
import * as assert from "assert";
import { createPackageName, parseInstallCommand, parsePackageSpec } from "../core/installCommand";

const names = (command: string) => parseInstallCommand(command).targets.map((t) => t.packageName);

describe("installCommand", () => {
  describe("parsePackageSpec", () => {
    it("handles names, versions, scopes and aliases", () => {
      assert.deepStrictEqual(parsePackageSpec("lodash"), { kind: "registry", packageName: "lodash", version: undefined });
      assert.deepStrictEqual(parsePackageSpec("lodash@^4.17.0"), { kind: "registry", packageName: "lodash", version: "^4.17.0" });
      assert.deepStrictEqual(parsePackageSpec("@supabase/supabase-js@latest"), {
        kind: "registry",
        packageName: "@supabase/supabase-js",
        version: "latest",
      });
      assert.deepStrictEqual(parsePackageSpec("my-react@npm:react@18"), { kind: "registry", packageName: "react", version: "18" });
      assert.deepStrictEqual(parsePackageSpec("rеact"), { kind: "registry", packageName: "rеact", version: undefined });
    });

    it("marks non-registry sources as unverifiable", () => {
      assert.deepStrictEqual(parsePackageSpec("github:user/repo"), { kind: "unverifiable", reason: "git" });
      assert.deepStrictEqual(parsePackageSpec("git+https://github.com/a/b.git"), { kind: "unverifiable", reason: "git" });
      assert.deepStrictEqual(parsePackageSpec("https://example.com/pkg.tgz"), { kind: "unverifiable", reason: "file" });
      assert.deepStrictEqual(parsePackageSpec("https://example.com/pkg"), { kind: "unverifiable", reason: "url" });
      assert.deepStrictEqual(parsePackageSpec("./local-pkg"), { kind: "unverifiable", reason: "file" });
      assert.deepStrictEqual(parsePackageSpec("file:../x"), { kind: "unverifiable", reason: "file" });
      assert.deepStrictEqual(parsePackageSpec("user/repo"), { kind: "unverifiable", reason: "github-shorthand" });
    });

    it("derives create-* package names", () => {
      assert.strictEqual(createPackageName("vite"), "create-vite");
      assert.strictEqual(createPackageName("vite@latest"), "create-vite@latest");
      assert.strictEqual(createPackageName("create-next-app"), "create-next-app");
      assert.strictEqual(createPackageName("@scope"), "@scope/create");
      assert.strictEqual(createPackageName("@scope/thing"), "@scope/create-thing");
    });
  });

  describe("parseInstallCommand", () => {
    it("finds packages for every package manager", () => {
      assert.deepStrictEqual(names("npm install axios"), ["axios"]);
      assert.deepStrictEqual(names("npm i -D typescript @types/node"), ["typescript", "@types/node"]);
      assert.deepStrictEqual(names("npm isntall lodash"), ["lodash"]);
      assert.deepStrictEqual(names("pnpm add zod --save-dev"), ["zod"]);
      assert.deepStrictEqual(names("pnpm --filter web add zod"), ["zod"]);
      assert.deepStrictEqual(names("pnpm -C apps/web add zod"), ["zod"]);
      assert.deepStrictEqual(names("npm --prefix ./app install express"), ["express"]);
      assert.deepStrictEqual(names("npm -w web install axois"), ["axois"]);
      assert.deepStrictEqual(names("yarn workspace web add zod"), ["zod"]);
      assert.strictEqual(parseInstallCommand("npm --registry https://evil.example i x").customRegistry, "https://evil.example");
      assert.deepStrictEqual(names("yarn add react react-dom"), ["react", "react-dom"]);
      assert.deepStrictEqual(names("yarn global add serve"), ["serve"]);
      assert.deepStrictEqual(names("bun add hono"), ["hono"]);
      assert.deepStrictEqual(names("bun a hono"), ["hono"]);
    });

    it("finds packages that are downloaded and executed", () => {
      const npx = parseInstallCommand("npx -y create-react-app my-app");
      assert.deepStrictEqual(npx.targets.map((t) => [t.packageName, t.action]), [["create-react-app", "execute"]]);
      assert.deepStrictEqual(names("npx --package=@angular/cli ng new app"), ["@angular/cli"]);
      assert.deepStrictEqual(names("npx -p typescript tsc"), ["typescript"]);
      assert.deepStrictEqual(names("pnpm dlx shadcn@latest init"), ["shadcn"]);
      assert.deepStrictEqual(names("yarn dlx tsx script.ts"), ["tsx"]);
      assert.deepStrictEqual(names("bunx prisma generate"), ["prisma"]);
      assert.deepStrictEqual(names("bun x cowsay hi"), ["cowsay"]);
      assert.deepStrictEqual(names("npm create vite@latest my-app"), ["create-vite"]);
      assert.deepStrictEqual(names("npm init svelte"), ["create-svelte"]);
      assert.deepStrictEqual(names("pnpm create next-app"), ["create-next-app"]);
      assert.deepStrictEqual(names("npm exec cowsay"), ["cowsay"]);
    });

    it("handles chains, wrappers, env assignments, quotes and subshells", () => {
      assert.deepStrictEqual(names("cd web && npm install axois && npm test"), ["axois"]);
      assert.deepStrictEqual(names("sudo -E npm install -g pm2"), ["pm2"]);
      assert.deepStrictEqual(names("NODE_ENV=production npm i express"), ["express"]);
      assert.deepStrictEqual(names("npm i 'lodash@^4' \"zod\""), ["lodash", "zod"]);
      assert.deepStrictEqual(names("echo $(npm i evil-pkg)"), ["evil-pkg"]);
      assert.deepStrictEqual(names("/usr/local/bin/npm install chalk"), ["chalk"]);
      assert.deepStrictEqual(names("npm install --registry https://registry.npmjs.org lodash"), ["lodash"]);
      assert.strictEqual(parseInstallCommand("npm i -g pm2").targets[0].global, true);
    });

    it("reports whether a command only installs packages", () => {
      assert.strictEqual(parseInstallCommand("npm install axios").installOnly, true);
      assert.strictEqual(parseInstallCommand("cd app && pnpm add zod").installOnly, true);
      assert.strictEqual(parseInstallCommand("npm install axios && rm -rf ~").installOnly, false);
      assert.strictEqual(parseInstallCommand("npm i $(cat list)").installOnly, false);
    });

    it("ignores commands that don't install packages", () => {
      for (const cmd of ["npm test", "npm run build", "npm ci", "git commit -m 'npm install x'", "ls -la", "yarn", "pnpm install"]) {
        const parsed = parseInstallCommand(cmd);
        assert.deepStrictEqual(parsed.targets, [], cmd);
      }
      assert.strictEqual(parseInstallCommand("npm run build").isInstallCommand, false);
      assert.strictEqual(parseInstallCommand("echo npm install foo").isInstallCommand, false);
    });

    it("flags unverifiable sources and custom registries", () => {
      const git = parseInstallCommand("npm i github:evil/pkg lodash");
      assert.deepStrictEqual(git.targets.map((t) => t.packageName), ["lodash"]);
      assert.deepStrictEqual(git.unverifiable.map((u) => u.reason), ["git"]);
      assert.strictEqual(parseInstallCommand("npm i x --registry https://evil.example").customRegistry, "https://evil.example");
      assert.strictEqual(parseInstallCommand("npm_config_registry=https://evil.example npm i x").customRegistry, "https://evil.example");
      assert.strictEqual(parseInstallCommand("npm i x --registry=https://registry.npmjs.org/").customRegistry, undefined);
    });
  });
});
