# Agent Instructions

## Commands

mise installs Bun and Node.js from `mise.toml`. `bun install` installs Vite+ (`vp`), which runs the other tools. Run `bun install` first in a new checkout or worktree; the checks and the tests fail without it.

- `mise install`: install the pinned Bun and Node.js.
- `bun install`: install dependencies and the git hooks.
- `bun run verify`: run the format check, lint, type check, and tests. Run it before every push.
- `bun run check`: run the format check, lint, and type check.
- `bun run fix`: format, and apply the safe lint fixes. Repeat it until `bun run check` passes or a run changes nothing, and only then fix by hand what is left. One run can leave a file unformatted, or pass and leave an issue that the next run fixes.
- `bun run test`: run the `test` script of every package.
- `bun run skills:loom`: install Loom's `loom-typescript` and `loom-changelog` skills for agents. Run it after every update of `@loomcli/loom`, which carries them.
- `bun run rig:up`, `bun run rig:status`, `bun run rig:down`: start, show, and remove the test rig, throwaway Linux and macOS virtual machines to try Hub and Agent work on before it touches a real Node. They need a Mac with Tart. `packages/test-rig/README.md` describes the rig.

Commit `bun.lock` with every `package.json` change that alters it, because CI installs with `--frozen-lockfile`. `bun run verify` does not notice a stale lockfile.

Seven tests run only on the rig, never in CI. Before a pull request is ready, run each one whose subject it touches, and name it in the pull request: the device access test for code in `apps/handspike/src/access` or its commands, `access.ts` and `ssh.ts` in `apps/handspike/src/commands`, the privileged change test for the root helper, the approvals and the worker of `apps/agent/src`, their commands and `apps/agent/systemd`, the apt change test for the change code of the `apt` recipe in `examples/inventory/recipes`, the apt source test for repository declarations, signing keys, refreshes and the retirement of a source, the apt update test for its task `update` and the code that both share, the apt schedule test for scheduled runs of that task and for the code of schedules and owed runs in `apps/hub/src`, and the integration test for code in `packages/test-rig`. The rig README gives the seven commands.

`skills:loom` runs `loom init` in `apps/handspike`, whose `loom.config.json` names the repository root as the skill root, so Loom writes the skills to `.agents/skills/` there and links each from `.claude/skills/`. The `loom-changelog` skill applies to `apps/handspike`, the one package with a `.changes/` folder.

Loom's lint rules, such as `host-bypass`, come from `@loomcli/eslint-plugin`, a development dependency of the root package because the root `vite.config.ts` loads it. `vite.config.ts` turns on the plugin's `configs.oxlint` rule set for every package in `apps/` and `packages/`. `packages/test-rig` turns `host-bypass` off, because the rig is a plain Bun script, not a Loom application. The Loom libraries, `@loomcli/core`, `@loomcli/plugins`, `@loomcli/testing` and the lint plugin, are released together and require each other's exact version, so an update moves them to one version in every package that uses them. The build tool, `@loomcli/loom`, has a version of its own and moves separately.

The pre-commit hook runs `vp check --fix` and then `vp check` on the staged files only, and rejects the commit when either run reports an issue. The second run catches an issue that a fix of the first one caused. The rejected files go back to what you staged, so run `bun run fix` as above, stage the result and commit again. The hook does not see a type error that a staged change causes in a file that is not staged; `bun run verify` does. Commit through the hook. Use `--no-verify` only for a commit that cannot pass alone, and say so in its message.

CI runs `bun run verify` on every pull request and every push to `main`, as the `verify` check in `.github/workflows/ci.yml`. It takes Bun and Node.js from `mise.toml`, so a version bump there reaches CI too. A GitHub ruleset on `main` refuses a merge or a direct push of a commit whose `verify` check has not passed, for administrators too. The ruleset names the check, so rename the job in `ci.yml` only together with the ruleset; otherwise no pull request can merge.

Hugi, a runner outside GitHub, also runs `bun run verify` on macOS for each pull request that the repository owner opens, and posts the result as the `hugi / verify` status. The status is advisory: the ruleset does not require it, so a missing or failed one does not block a merge. Read the cause of a failure before you merge, because it can be a defect that only macOS shows. `.github/hugi.yaml` selects the job, and `.github/hugi/ci.yml` repeats the steps of `ci.yml`, so change both workflow files together. To run it by hand on a Mac with Hugi, use `hugi run ./ <commit> .github/hugi/ci.yml:verify --ref-name <branch>`, which posts nothing. A run holds one of the two macOS virtual machines that a Mac allows, so do not start one while a rig test needs the macOS test machine.

## Layout

- `apps/`: the programs. `apps/handspike` is the CLI, the command-line tool handspike starts from. `apps/hub` is the Hub and `apps/agent` is the Agent.
- `packages/`: `api` defines pairing, status, inventory, plan and history data and the public recipe helpers, `service` provides shared connection and state infrastructure, `testing` holds test helpers, and `test-rig` runs disposable virtual machines.
- `examples/inventory/`: a standalone workspace example. Keep manager-specific logic here, outside the programs and shared packages. See [inventory](docs/inventory.md), [changes](docs/changes.md), [tasks](docs/tasks.md), [owed work](docs/owed.md), [privileged changes](docs/privileged.md) and [handover](docs/handover.md).
- `vite.config.ts`: Vite+ settings for the formatter, the linter, and the staged-file check. Lint and format rules live only here; add a package-specific rule as an override. The `vite.config.ts` of a package holds only its test settings.
- `tsconfig.base.json`: the compiler options. Each package's `tsconfig.json` extends it, and the root `tsconfig.json` extends it for the TypeScript outside `apps/` and `packages/`.
- `.vite-hooks/`: git hooks. `bun install` points git at them.
- `.agents/skills/` and `.claude/skills/`: skills for agents working in the repository.

An app imports another app only in tests that prove the programs work together. Code shared at run time belongs in `packages/`.

A package is a directory under `apps/` or `packages/` with a `package.json`. Give it:

- A `tsconfig.json` that extends the base and sets no `include`, so that it covers the package's TypeScript files wherever they sit in it.
- A `test` script that runs `bun --bun vp test`, and at least one test. `bun run test` runs only the packages that have the script, so the tests of a package without it never run. `vp test` fails when it finds no test file.
- A `vite.config.ts` that sets the shared time limit of a test, `testTimeoutMs` of `@handspike/testing/timeout.js`, copied from an existing package. The `test` script reads the package's own configuration and not the root `vite.config.ts`. A test that needs longer sets its own limit.
- A `src/runtime.test.ts` that checks the tests run on Bun and get the shared time limit, copied from an existing package. No shared setup can check this for every package.

A TypeScript file that no `tsconfig.json` covers is still type-checked, but with the compiler's default options, not the base's strict ones. A `tsconfig.json` skips every file and folder whose name starts with a dot, so keep TypeScript out of those. The one exception is a dot-folder at the repository root, such as `.github/`, which the root `tsconfig.json` names. `apps/` and `packages/` hold only packages: a TypeScript file directly in one of them is not covered.

Tests sit beside their module as `<module>.test.ts` and import from `vite-plus/test`, not from `bun:test`. Vitest runs them on the Bun runtime, so a test can load a `bun:` module or use the `Bun` global. Without `bun --bun`, `vp test` runs them on Node.js, where those fail. Bun's own matchers, such as `toStartWith`, do not exist in Vitest.

A test keeps its files in a folder from `makeScratchDirectory(prefix)` of `@handspike/testing/scratch.js`, called in the test or a `beforeEach`, and not in a concurrent test. The folder sits under `.scratch/tests/` at the root of the checkout, which git ignores, and is removed when the test finishes, after its `afterEach` hooks run. A run stopped part way leaves its folders there, and `rm -r .scratch/tests` removes them all. A lint rule refuses `tmpdir` from `node:os` in a test, because nothing removes a folder left in the system temporary folder and no one can tell whose it is. A scratch folder is inside the handspike repository, so a test whose fixture must not find a git repository above it sets `GIT_CEILING_DIRECTORIES` to the `scratchRoot` that the module exports.

A test never reaches the machine's own `sudo`; use a stand-in. CI's runner allows every `sudo` command without a password, so such a test would pass or fail by the machine.

Run a changed test that drives `openssl` twice before pushing: with macOS's `/usr/bin/openssl`, which is LibreSSL, and with OpenSSL 3 or later first on `PATH`. CI has only OpenSSL, and the macOS run finds OpenSSL first too.

Use real scratch directories for state. Exercise the connection on loopback with disposable credentials. Keep all machine changes inside the disposable rig.

## Rules

- [Principles](docs/principles.md) and [architecture](docs/architecture.md) are the only binding design guidance. Check choices against the principles and changes across components against the architecture. Use the [glossary](docs/glossary.md) for terminology. A managed machine is a Node.
- Look up current behavior in code, tests and operator guides. Historical proposals carry no authority. Raise conflicts with a principle or boundary explicitly. When a change is agreed, update the rule in place alongside the change. Keep implementation details with the code.
- Handspike is built on Loom. Before you write, change, test or build a program in `apps/`, read the `loom-typescript` skill in `.agents/skills/loom-typescript/SKILL.md`, and use what Loom provides before you write your own. After a change that an operator can see, follow the `loom-changelog` skill beside it, and put the fragment in `apps/handspike/.changes/`. Run a program's own Loom with `bunx loom` in its folder, such as `bunx loom changelog check` in `apps/handspike`. When Loom lacks a feature handspike needs, request it from the Loom project. Work around it here only when that is agreed, and say so where the workaround lives.
- The repository may be published. Source, tests, fixtures, and documentation name no person, private machine, address, or secret. Use neutral placeholders such as `node-a`, `user`, and `example.com`.
