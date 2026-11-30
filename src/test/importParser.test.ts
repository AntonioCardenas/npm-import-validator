import { describe, it } from "mocha";
import * as assert from "assert";
import {
  extractPackageName,
  isBuiltinModule,
  isLocalOrAliasSpecifier,
  parseImports,
  parsePackageJsonDependencies,
} from "../importParser";

describe("importParser", () => {
  describe("extractPackageName", () => {
    it("extracts bare package names and subpaths", () => {
      assert.strictEqual(extractPackageName("react"), "react");
      assert.strictEqual(extractPackageName("lodash/debounce"), "lodash");
      assert.strictEqual(
        extractPackageName("date-fns/esm/format/index.js"),
        "date-fns"
      );
    });

    it("extracts scoped package names and deep subpaths", () => {
      assert.strictEqual(extractPackageName("@babel/core"), "@babel/core");
      assert.strictEqual(
        extractPackageName("@babel/core/lib/parse"),
        "@babel/core"
      );
      assert.strictEqual(
        extractPackageName("@supabase/supabase-js/dist/module"),
        "@supabase/supabase-js"
      );
    });

    it("preserves Unicode homograph and zero-width characters in package names", () => {
      // Cyrillic small letter ie (U+0435) in 'rеact'
      const cyrillicReactSubpath = "r\u0435act/jsx-runtime";
      assert.strictEqual(
        extractPackageName(cyrillicReactSubpath),
        "r\u0435act"
      );

      // Cyrillic small letter dze (U+0455) in scoped package
      const cyrillicScoped = "@\u0455upabase/supabase-js/client";
      assert.strictEqual(
        extractPackageName(cyrillicScoped),
        "@\u0455upabase/supabase-js"
      );

      // Zero-width space (U+200B)
      const zwReact = "react\u200b/jsx-runtime";
      assert.strictEqual(extractPackageName(zwReact), "react\u200b");
    });

    it("preserves runtime protocol prefixes on built-ins", () => {
      assert.strictEqual(extractPackageName("node:fs"), "node:fs");
      assert.strictEqual(extractPackageName("node:fs/promises"), "node:fs");
      assert.strictEqual(extractPackageName("bun:test"), "bun:test");
    });
  });

  describe("isBuiltinModule", () => {
    it("detects core Node.js built-ins and deep built-in subpaths", () => {
      assert.strictEqual(isBuiltinModule("fs"), true);
      assert.strictEqual(isBuiltinModule("fs/promises"), true);
      assert.strictEqual(isBuiltinModule("path"), true);
      assert.strictEqual(isBuiltinModule("path/posix"), true);
      assert.strictEqual(isBuiltinModule("perf_hooks"), true);
      assert.strictEqual(isBuiltinModule("worker_threads"), true);
      assert.strictEqual(isBuiltinModule("stream/web"), true);
    });

    it("detects node:, bun:, cloudflare:, deno:, virtual:, electron, and vscode", () => {
      assert.strictEqual(isBuiltinModule("node:fs"), true);
      assert.strictEqual(isBuiltinModule("node:fs/promises"), true);
      assert.strictEqual(isBuiltinModule("node:path"), true);
      assert.strictEqual(isBuiltinModule("node:test"), true);
      assert.strictEqual(isBuiltinModule("bun:sqlite"), true);
      assert.strictEqual(isBuiltinModule("cloudflare:workers"), true);
      assert.strictEqual(isBuiltinModule("deno:std"), true);
      assert.strictEqual(isBuiltinModule("virtual:pwa-register"), true);
      assert.strictEqual(isBuiltinModule("electron"), true);
      assert.strictEqual(isBuiltinModule("electron/renderer"), true);
      assert.strictEqual(isBuiltinModule("vscode"), true);
    });

    it("returns false for regular and scoped npm packages", () => {
      assert.strictEqual(isBuiltinModule("react"), false);
      assert.strictEqual(isBuiltinModule("lodash/debounce"), false);
      assert.strictEqual(isBuiltinModule("@types/node"), false);
      assert.strictEqual(isBuiltinModule("fs-extra"), false);
      assert.strictEqual(isBuiltinModule("path-to-regexp"), false);
    });
  });

  describe("isLocalOrAliasSpecifier", () => {
    it("identifies relative, absolute, subpath, URL, and alias specifiers", () => {
      assert.strictEqual(isLocalOrAliasSpecifier("./utils"), true);
      assert.strictEqual(isLocalOrAliasSpecifier("../shared/types"), true);
      assert.strictEqual(isLocalOrAliasSpecifier("."), true);
      assert.strictEqual(isLocalOrAliasSpecifier(".."), true);
      assert.strictEqual(isLocalOrAliasSpecifier("/abs/module"), true);
      assert.strictEqual(isLocalOrAliasSpecifier("#internal/db"), true);
      assert.strictEqual(isLocalOrAliasSpecifier("https://esm.sh/react"), true);
      assert.strictEqual(isLocalOrAliasSpecifier("@/components/Button"), true);
      assert.strictEqual(isLocalOrAliasSpecifier("~/lib/auth"), true);
      assert.strictEqual(
        isLocalOrAliasSpecifier("@app/config", ["@app/*"]),
        true
      );
      assert.strictEqual(
        isLocalOrAliasSpecifier("@babel/core", ["@app/*"]),
        false
      );
    });
  });

  describe("parseImports - ES6, TypeScript, Re-exports, Dynamic, CommonJS", () => {
    it("parses standard ES6 static imports and computes exact offsets", () => {
      const code = [
        'import React, { useState, useEffect } from "react";',
        "import * as path from 'node:path';",
        'import "dotenv/config";',
        'import debounce from "lodash/debounce";',
      ].join("\n");

      const imports = parseImports(code);
      assert.strictEqual(imports.length, 4);

      assert.strictEqual(imports[0].packageName, "react");
      assert.strictEqual(imports[0].rawSpecifier, "react");
      assert.strictEqual(imports[0].importType, "import");
      assert.strictEqual(imports[0].isTypeOnly, false);
      assert.strictEqual(imports[0].isBuiltin, false);
      assert.strictEqual(
        code.slice(
          imports[0].specifierStartOffset,
          imports[0].specifierEndOffset
        ),
        "react"
      );
      assert.strictEqual(
        code.slice(
          imports[0].statementStartOffset,
          imports[0].statementEndOffset
        ),
        'import React, { useState, useEffect } from "react";'
      );

      assert.strictEqual(imports[1].packageName, "node:path");
      assert.strictEqual(imports[1].isBuiltin, true);

      assert.strictEqual(imports[2].packageName, "dotenv");
      assert.strictEqual(imports[2].rawSpecifier, "dotenv/config");

      assert.strictEqual(imports[3].packageName, "lodash");
      assert.strictEqual(imports[3].rawSpecifier, "lodash/debounce");
    });

    it("handles TypeScript type-only imports and inline type specifiers", () => {
      const code = `
        import type { NextRequest, NextResponse } from "next/server";
        import type Express from "express";
        import type * as PrismaTypes from "@prisma/client";
        import { type ZodSchema, z } from "zod";
        import { type OnlyTypeA, type OnlyTypeB as B } from "vitest";
        import type from "type-pkg";
        import { type } from "value-type-pkg";
      `;

      const imports = parseImports(code);
      assert.strictEqual(imports.length, 7);

      assert.strictEqual(imports[0].packageName, "next");
      assert.strictEqual(imports[0].isTypeOnly, true);

      assert.strictEqual(imports[1].packageName, "express");
      assert.strictEqual(imports[1].isTypeOnly, true);

      assert.strictEqual(imports[2].packageName, "@prisma/client");
      assert.strictEqual(imports[2].isTypeOnly, true);

      // Mixed inline type + runtime value `z` -> NOT type-only
      assert.strictEqual(imports[3].packageName, "zod");
      assert.strictEqual(imports[3].isTypeOnly, false);

      // All named specifiers are inline `type` -> type-only
      assert.strictEqual(imports[4].packageName, "vitest");
      assert.strictEqual(imports[4].isTypeOnly, true);

      // Default import named `type` -> runtime value import
      assert.strictEqual(imports[5].packageName, "type-pkg");
      assert.strictEqual(imports[5].isTypeOnly, false);

      // Named import `{ type }` -> runtime value import
      assert.strictEqual(imports[6].packageName, "value-type-pkg");
      assert.strictEqual(imports[6].isTypeOnly, false);
    });

    it("parses multiline imports and import attributes (`with` / `assert`)", () => {
      const code = `
        import {
          createClient,
          // comment inside multiline import
          type SupabaseClient,
        } from "@supabase/supabase-js";
        import pkgMeta from "some-pkg/package.json" with { type: "json" };
        import legacyMeta from "legacy-pkg/data.json" assert { type: "json" };
      `;

      const imports = parseImports(code);
      assert.strictEqual(imports.length, 3);
      assert.strictEqual(imports[0].packageName, "@supabase/supabase-js");
      assert.strictEqual(imports[0].isTypeOnly, false);
      assert.strictEqual(imports[1].packageName, "some-pkg");
      assert.strictEqual(imports[1].rawSpecifier, "some-pkg/package.json");
      assert.strictEqual(imports[2].packageName, "legacy-pkg");
    });

    it("parses ES6 and TypeScript re-exports while ignoring local exports", () => {
      const localVar = 1;
      void localVar;
      const code = `
        export { Button, Card as UICard } from "@radix-ui/themes";
        export * from "lucide-react";
        export * as icons from "@heroicons/react/24/solid";
        export type * from "csstype";
        export type { Config } from "tailwindcss";
        const a = 1;
        export { a };
        export type LocalAlias = string;
      `;

      const imports = parseImports(code);
      assert.strictEqual(imports.length, 5);

      assert.strictEqual(imports[0].packageName, "@radix-ui/themes");
      assert.strictEqual(imports[0].importType, "export");
      assert.strictEqual(imports[0].isTypeOnly, false);

      assert.strictEqual(imports[1].packageName, "lucide-react");
      assert.strictEqual(imports[1].importType, "export");
      assert.strictEqual(imports[1].isTypeOnly, false);

      assert.strictEqual(imports[2].packageName, "@heroicons/react");
      assert.strictEqual(imports[2].importType, "export");

      assert.strictEqual(imports[3].packageName, "csstype");
      assert.strictEqual(imports[3].importType, "export");
      assert.strictEqual(imports[3].isTypeOnly, true);

      assert.strictEqual(imports[4].packageName, "tailwindcss");
      assert.strictEqual(imports[4].importType, "export");
      assert.strictEqual(imports[4].isTypeOnly, true);
    });

    it("parses CommonJS require() calls and TypeScript import = require()", () => {
      const code = `
        const express = require("express");
        const { readFileSync } = require("fs");
        let chalk = require('chalk');
        require("reflect-metadata");
        import zip = require("adm-zip");
        const custom = loader.require("not-cjs-require");
      `;

      const imports = parseImports(code);
      assert.strictEqual(imports.length, 5);

      assert.strictEqual(imports[0].packageName, "express");
      assert.strictEqual(imports[0].importType, "require");

      assert.strictEqual(imports[1].packageName, "fs");
      assert.strictEqual(imports[1].importType, "require");
      assert.strictEqual(imports[1].isBuiltin, true);

      assert.strictEqual(imports[2].packageName, "chalk");
      assert.strictEqual(imports[2].importType, "require");

      assert.strictEqual(imports[3].packageName, "reflect-metadata");
      assert.strictEqual(imports[3].importType, "require");

      assert.strictEqual(imports[4].packageName, "adm-zip");
      assert.strictEqual(imports[4].importType, "require");
    });

    it("parses static dynamic import() calls and ignores dynamic expressions", () => {
      const code = `
        const mod = await import("framer-motion");
        const jsonMod = await import("my-pkg/data.json", { with: { type: "json" } });
        const chunked = await import(/* webpackChunkName: "d3" */ "d3");
        const ignoredVar = await import(variableName);
        const ignoredTpl = await import(\`./locales/\${locale}.json\`);
      `;

      const imports = parseImports(code);
      assert.strictEqual(imports.length, 3);

      assert.strictEqual(imports[0].packageName, "framer-motion");
      assert.strictEqual(imports[0].importType, "dynamic-import");

      assert.strictEqual(imports[1].packageName, "my-pkg");
      assert.strictEqual(imports[1].importType, "dynamic-import");

      assert.strictEqual(imports[2].packageName, "d3");
      assert.strictEqual(imports[2].importType, "dynamic-import");
    });

    it("ignores imports inside comments, strings, templates, and regex literals, while parsing template interpolations", () => {
      const code = `
        #!/usr/bin/env node
        // import fake1 from "commented-out-pkg";
        /*
          import fake2 from "block-comment-pkg";
          const x = require("block-require-pkg");
        */
        const str = 'import fake3 from "single-quote-pkg"';
        const str2 = "require('double-quote-pkg')";
        const tpl = \`
          import fake4 from "template-literal-pkg";
          const y = require("template-require-pkg");
          \${await import("interpolated-real-pkg")}
        \`;
        const re = /import fake5 from "regex-pkg"/g;
        import realPkg from "axios";
      `;

      const imports = parseImports(code);
      assert.strictEqual(imports.length, 2);
      assert.strictEqual(imports[0].packageName, "interpolated-real-pkg");
      assert.strictEqual(imports[0].importType, "dynamic-import");
      assert.strictEqual(imports[1].packageName, "axios");
      assert.strictEqual(imports[1].importType, "import");
    });

    it("handles TSX/JSX fragments and self-closing tags on the same line without swallowing imports", () => {
      const code = `
        import React from "react";
        export function App() {
          const a = <>hello</>; const lazy = require("clsx"); const b = <>world</>;
          return <div className="p-4"><span /></div>;
        }
      `;

      const imports = parseImports(code);
      assert.strictEqual(imports.length, 2);
      assert.strictEqual(imports[0].packageName, "react");
      assert.strictEqual(imports[1].packageName, "clsx");
    });

    it("captures homograph and escaped-Unicode homograph package imports", () => {
      const code = `
        import React from "r\u0435act/jsx-runtime";
        import axios from "\\u0430xios";
      `;

      const imports = parseImports(code);
      assert.strictEqual(imports.length, 2);
      assert.strictEqual(imports[0].packageName, "r\u0435act");
      assert.strictEqual(imports[0].rawSpecifier, "r\u0435act/jsx-runtime");
      assert.strictEqual(imports[1].packageName, "\u0430xios");
    });

    it("skips relative imports and configured path aliases", () => {
      const code = `
        import { helper } from "./helper";
        import { shared } from "../shared";
        import { Button } from "@/components/ui/button";
        import { env } from "@env/server";
        import { z } from "zod";
      `;

      const imports = parseImports(code, {
        pathAliases: ["@/", "@env/*"],
        includeBuiltins: false,
      });
      assert.strictEqual(imports.length, 1);
      assert.strictEqual(imports[0].packageName, "zod");
    });
  });

  describe("parsePackageJsonDependencies", () => {
    it("extracts dependencies across all 4 standard sections with exact offsets and ranges", () => {
      const pkgJson = JSON.stringify(
        {
          name: "my-vibe-app",
          version: "1.0.0",
          scripts: {
            dev: "next dev",
          },
          dependencies: {
            react: "^18.3.1",
            "r\u0435act-dom": "^18.3.1",
            "aliased-lodash": "npm:lodash@^4.17.21",
            "@my-org/local": "workspace:*",
            "local-file": "file:../local",
          },
          devDependencies: {
            typescript: "^5.4.0",
          },
          peerDependencies: {
            next: ">=14.0.0",
          },
          optionalDependencies: {
            fsevents: "^2.3.3",
          },
          overrides: {
            dependencies: {
              ignoredNested: "1.0.0",
            },
          },
        },
        null,
        2
      );

      const deps = parsePackageJsonDependencies(pkgJson);
      assert.strictEqual(deps.length, 6);

      assert.strictEqual(deps[0].packageName, "react");
      assert.strictEqual(deps[0].importType, "package-json");
      assert.strictEqual(
        pkgJson.slice(deps[0].specifierStartOffset, deps[0].specifierEndOffset),
        "react"
      );

      // Preserves Cyrillic homograph in package.json
      assert.strictEqual(deps[1].packageName, "r\u0435act-dom");

      // Resolves npm: protocol alias target while preserving raw key range
      assert.strictEqual(deps[2].rawSpecifier, "aliased-lodash");
      assert.strictEqual(deps[2].packageName, "lodash");

      assert.strictEqual(deps[3].packageName, "typescript");
      assert.strictEqual(deps[4].packageName, "next");
      assert.strictEqual(deps[5].packageName, "fsevents");
    });
  });
});
