# Agent Instructions

## Commands

mise installs Bun and Node.js from `mise.toml`. `bun install` installs Vite+ (`vp`), which runs the other tools.

- `mise install`: install the pinned Bun and Node.js.
- `bun install`: install dependencies and the git hooks.
- `bun run verify`: run the format check, lint, type check, and tests. Run it before every push.
- `bun run check`: run the format check, lint, and type check.
- `bun run fix`: format, and apply the safe lint fixes.
- `bun run test`: run the `test` script of every package.
- `bun run skills:loom`: install Loom's `loom` and `loom-changelog` skills for agents. Run it after every Loom update.
- `bun run rig:up`, `bun run rig:status`, `bun run rig:down`: start, show, and remove the test rig, throwaway Linux and macOS virtual machines to try Hub and Agent work on before it touches a real Node. They need a Mac with Tart. `packages/test-rig/README.md` describes the rig.

`loom init` cannot yet install a skill at a repository root. So `skills:loom` lets it write the skills into `apps/handspike/.agents/skills/`, then copies them to `.agents/skills/` at the root, which `.claude/skills/` links to. The `loom-changelog` skill describes the `.changes/` folder of `apps/handspike`.

Loom's lint rules, such as `host-bypass`, come from `@loomcli/eslint-plugin`, a development dependency of the root package because the root `vite.config.ts` loads it. `vite.config.ts` turns on the plugin's `configs.oxlint` rule set for every package in `apps/` and `packages/`. `packages/test-rig` turns `host-bypass` off, because the rig is a plain Bun script, not a Loom application. The plugin requires the exact `@loomcli/core` version it was released with, so a Loom update moves it to the same version as the `@loomcli/*` packages, which every package that uses Loom pins at one version.

The pre-commit hook runs `vp check --fix` on the staged files only, and rejects the commit when one of them still has an issue. It does not see a type error that a staged change causes in a file that is not staged; `bun run verify` does.

CI runs `bun run verify` on every pull request and every push to `main`, as the `verify` check in `.github/workflows/ci.yml`. It takes Bun and Node.js from `mise.toml`, so a version bump there reaches CI too. No branch rule requires the check yet, because GitHub's free plan has no branch rules for a private repository. Merge a pull request only when `verify` passes.

## Layout

- `apps/`: the programs. `apps/handspike` is the CLI, the command-line tool handspike starts from. `apps/hub` is the Hub and `apps/agent` is the Agent.
- `packages/`: code the programs share. `packages/engine` holds the core: the executor and its path rule, the formula contract with its runner and drift check, the generic file, key, and binary formulas with adoption's formulas, capture, the layers, and the files capture source and planner (ADR-0047), and the programs import its modules by path, such as `@handspike/engine/fleet/repo.js`. `packages/api` holds what the Hub's HTTP API, the Agent's health listener, the Agent connection's calls of ADR-0054, and their callers share: the paths, the version check of ADR-0040 and the credential check of ADR-0053, with the Hono middleware the Hub serves them through, the credentials and the fixed 401 refusal, the identities, the health and status-call schemas, the report and the run call of ADR-0043 and ADR-0044 with their entries, the reader that checks a request body against its schema, the pairing exchange of ADR-0053 with its pairing code, signature, proof, limits and schemas, the JSON value type with its canonical writer, the CLI's requests to the Hub of ADR-0046 with their schemas and the typed Hub client the CLI sends them through, the sentences that show a plan, an apply, and a run to a person, and the follower that polls a run until it ends. Other request and response schemas go there as the services grow. `packages/service` holds what the Hub and the Agent share as services: the listen address and the loopback check the Agent's takes, the state folder, the place and the reader of the CLI's credential file, `.local/state/handspike/credential.json` under the home folder whatever `XDG_STATE_HOME` says, which the Agent's `pair` writes and the CLI reads to reach the Hub, the health probe, the database migration runner, the writer of files that survive a power loss, which the Agent's state folder and the Hub's store key file use, and the Hub's trust anchor of ADR-0051: the anchor and the serving certificates it signs, the listener that replaces itself before its certificate runs short, and the caller that verifies a Hub by its anchor, and both ends of the Agent connection. `packages/testing` holds what the tests of every package share: the scratch folder a test keeps its files in, a runner for the real `openssl` of the machine the tests run on, and a scan that names the files and texts a secret value came to rest in. `packages/test-rig` is a tool for working on them, not shared code: the test rig of throwaway virtual machines.
- `vite.config.ts`: Vite+ settings for the formatter, the linter, and the staged-file check. Lint and format rules live only here; add a package-specific rule as an override.
- `tsconfig.base.json`: the compiler options. Each package's `tsconfig.json` extends it, and the root `tsconfig.json` extends it for the TypeScript outside `apps/` and `packages/`.
- `.vite-hooks/`: git hooks. `bun install` points git at them.
- `docs/decisions/`: the decision records. `docs/decisions/README.md` lists them with their status.
- `docs/glossary.md`: the terms handspike uses, and the words to avoid for each.
- `.agents/skills/` and `.claude/skills/`: skills for agents working in the repository.

An app imports another app's modules only in a test, and only where the test proves the two programs fit together: `apps/agent`'s round trips with the Hub, pairing among them, and `apps/handspike`'s requests to the Hub import the Hub's modules, so `@handspike/hub` is a development dependency of both. The test rig's connection and pairing proofs do the same, to read the Hub's real database and store. Code the programs share at run time goes in `packages/`.

A package is a directory under `apps/` or `packages/` with a `package.json`. Give it:

- A `tsconfig.json` that extends the base and sets no `include`, so that it covers the package's TypeScript files wherever they sit in it.
- A `test` script that runs `bun --bun vp test`, and at least one test. `bun run test` runs only the packages that have the script, so the tests of a package without it never run. `vp test` fails when it finds no test file.
- A `src/runtime.test.ts` that checks the tests run on Bun, copied from an existing package. Vitest reads each package's own configuration, so no shared setup can check this for every package.

A TypeScript file that no `tsconfig.json` covers is still type-checked, but with the compiler's default options, not the base's strict ones. A `tsconfig.json` skips every file and folder whose name starts with a dot, so keep TypeScript out of those. The one exception is a dot-folder at the repository root, such as `.github/`, which the root `tsconfig.json` names. `apps/` and `packages/` hold only packages: a TypeScript file directly in one of them is not covered.

Tests sit beside their module as `<module>.test.ts` and import from `vite-plus/test`, not from `bun:test`. Vitest runs them on the Bun runtime ([ADR-0030](docs/decisions/0030-tests-run-on-vitest-on-the-bun-runtime.md)), so a test can load a `bun:` module or use the `Bun` global. Without `bun --bun`, `vp test` runs them on Node.js, where those fail. Bun's own matchers, such as `toStartWith`, do not exist in Vitest.

A test keeps its files in a folder from `makeScratchDirectory(prefix)` of `@handspike/testing/scratch.js`, called in the test or a `beforeEach`, and not in a concurrent test. The folder sits under `.scratch/tests/` at the root of the checkout, which git ignores, and is removed when the test finishes, after its `afterEach` hooks run. A run stopped part way leaves its folders there, and `rm -r .scratch/tests` removes them all. A lint rule refuses `tmpdir` from `node:os` in a test, because nothing removes a folder left in the system temporary folder and no one can tell whose it is. A scratch folder is inside the handspike repository, so a test whose fixture must not find a git repository above it sets `GIT_CEILING_DIRECTORIES` to the `scratchRoot` that the module exports.

Test the executor, formulas, and lane adapters in a real scratch folder. Script the results of programs they run, never the filesystem. Do not substitute an in-memory filesystem. When a test relies on how a native tool behaves, check that behavior against the real tool.

## Rules

- The decision records in `docs/decisions/` and the glossary in `docs/glossary.md` bind every change. Check a plan against the records, and use the glossary's terms in code, documentation, and records: a managed machine is a Node, not a System or a host.
- A decision record is `proposed` until the code that enforces it lands.
- Handspike is built on Loom. When Loom lacks a feature handspike needs, request it from the Loom project. Work around it here only when that is agreed, and say so where the workaround lives, as the `skills:loom` entry does.
- The repository may be published. Source, tests, fixtures, and documentation name no person, private machine, address, or secret. Use neutral placeholders such as `node-a`, `user`, and `example.com`.
