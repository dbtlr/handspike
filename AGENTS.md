# Agent Instructions

## Commands

mise installs Bun and Node from `mise.toml`. `bun install` installs Vite+ (`vp`), which runs the other tools.

- `mise install`: install the pinned Bun and Node.
- `bun install`: install dependencies and the git hooks.
- `bun run verify`: run the format check, lint, type check, and tests. Run it before every push.
- `bun run check`: run the format check, lint, and type check.
- `bun run fix`: format, and apply the safe lint fixes.
- `bun run test`: run the `test` script of every package.

The pre-commit hook runs `vp check --fix` on the staged files and rejects the commit when an issue remains.

## Layout

- `apps/`: the programs.
- `packages/`: code the programs share.
- `extensions/`: extensions, one npm package each.
- `vite.config.ts`: Vite+ settings for the formatter, the linter, and the staged-file check. Lint and format rules live only here; add a package-specific rule as an override.
- `tsconfig.base.json`: the compiler options. Each package's `tsconfig.json` extends it.
- `.vite-hooks/`: git hooks. `bun install` points git at them.

A package is a directory under `apps/`, `packages/`, or `extensions/` with a `package.json`. Give it a `tsconfig.json` that extends the base and a `test` script that runs `vp test`. Tests sit beside their module as `<module>.test.ts` and import from `vite-plus/test`.
