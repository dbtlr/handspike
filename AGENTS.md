# Agent Instructions

## Commands

mise installs Bun and Node from `mise.toml`. `bun install` installs Vite+ (`vp`), which runs the other tools.

- `mise install`: install the pinned Bun and Node.
- `bun install`: install dependencies and the git hooks.
- `bun run verify`: run the format check, lint, type check, and tests. Run it before every push.
- `bun run check`: run the format check, lint, and type check.
- `bun run fix`: format, and apply the safe lint fixes.
- `bun run test`: run the `test` script of every package.
- `bun run skills:loom`: install Loom's `loom` and `loom-changelog` skills for agents. Run it after every Loom update.

`loom init` cannot yet install a skill at a repository root. So `skills:loom` lets it write the skills into `apps/handspike/.agents/skills/`, then copies them to `.agents/skills/` at the root, which `.claude/skills/` links to. The `loom-changelog` skill describes the `.changes/` folder of `apps/handspike`.

The pre-commit hook runs `vp check --fix` on the staged files only, and rejects the commit when one of them still has an issue. It does not see a type error that a staged change causes in a file that is not staged; `bun run verify` does.

## Layout

- `apps/`: the programs.
- `packages/`: code the programs share.
- `extensions/`: extensions, one npm package each.
- `vite.config.ts`: Vite+ settings for the formatter, the linter, and the staged-file check. Lint and format rules live only here; add a package-specific rule as an override.
- `tsconfig.base.json`: the compiler options. Each package's `tsconfig.json` extends it, and the root `tsconfig.json` extends it for the TypeScript outside `apps/`, `packages/`, and `extensions/`.
- `.vite-hooks/`: git hooks. `bun install` points git at them.

A package is a directory under `apps/`, `packages/`, or `extensions/` with a `package.json`. Give it:

- A `tsconfig.json` that extends the base and sets no `include`, so that it covers the package's TypeScript files wherever they sit in it.
- A `test` script that runs `vp test`, and at least one test. `bun run test` runs only the packages that have the script, so the tests of a package without it never run. `vp test` fails when it finds no test file.

A TypeScript file that no `tsconfig.json` covers is still type-checked, but with the compiler's default options, not the base's strict ones. A `tsconfig.json` skips every file and folder whose name starts with a dot, so keep TypeScript out of those. The one exception is a dot-folder at the repository root, such as `.github/`, which the root `tsconfig.json` names. `apps/`, `packages/`, and `extensions/` hold only packages: a TypeScript file directly in one of them is not covered.

Tests sit beside their module as `<module>.test.ts` and import from `vite-plus/test`. Vitest runs them on Node, not on Bun, so a test that loads a `bun:` module or uses the `Bun` global fails.
