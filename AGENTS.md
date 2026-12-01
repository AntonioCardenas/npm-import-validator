<!-- npm-import-validator:start -->
## Dependency safety (npm-import-validator)

Attackers publish npm packages with look-alike names (letters from other alphabets, typos, missing scopes) and register names that AI assistants tend to hallucinate.

- Before running any `npm`/`pnpm`/`yarn`/`bun` install or add, or any `npx`/`dlx`/`create` command, call the `check_install_command` tool of the **npm-import-validator** MCP server (or run `npm-import-validator check-command "<command>"`).
- Before adding a dependency or writing an import of a package you have not verified, call `check_packages`. After writing code with new imports, call `scan_imports`.
- Verdict **block**: do not install it. Use the suggested package or look up the official name; never retry the same name.
- Verdict **warn**: explain the risk to the user and get confirmation before installing.
<!-- npm-import-validator:end -->
