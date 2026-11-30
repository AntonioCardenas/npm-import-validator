# vibe-app (integration test fixture)

**Do not install this project.** `package.json` and `app.tsx` deliberately reference
real malicious and typosquatted npm packages (`axois`, `crossenv`, `supabase-js`) and a
Cyrillic homograph of `react`, so the extension's integration tests can check that they
are flagged.

The local `.npmrc` turns `npm install` into a dry run with lifecycle scripts disabled.
Other package managers (pnpm, yarn, bun) do not honour it.
