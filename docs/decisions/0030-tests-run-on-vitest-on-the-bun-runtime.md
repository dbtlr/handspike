---
type: adr
title: "ADR-0030 - Tests run on Vitest, on the Bun runtime"
description: "Every package runs its tests with Vitest through vite-plus, and runs Vitest on the Bun runtime with `bun --bun vp test`, so tests exercise the runtime handspike ships on, `bun:` modules included."
status: accepted
created: 2026-11-25
modified: 2026-11-26
---
# ADR-0030 - Tests run on Vitest, on the Bun runtime

## Context

Handspike runs on Bun, and the Hub's state store ([ADR-0003](0003-observed-state-and-history-live-in-the-hubs-database.md)) uses SQLite through `bun:sqlite`. vite-plus ships Vitest as the monorepo's test runner and runs it on Node.js by default, where a test that loads a `bun:` module or uses the `Bun` global fails. The code copied from `hq` was tested with Bun's own runner, `bun test`. Handspike may later gain user-interface components, which need per-file DOM environments and module mocking.

## Decision

Every package's `test` script runs `bun --bun vp test`. Tests import from `vite-plus/test`, not from `bun:test`.

The `--bun` flag makes Bun run `vp` and Vitest's workers in place of Node.js, so tests run on the runtime that ships. With Vitest 5.1 on Bun 1.4, `bun:sqlite`, `vi.mock`, the happy-dom environment, and v8 coverage all work on Bun, on both the threads and forks pools.

## Considered options

- **Vitest on Node.js, with Bun's APIs behind interfaces that tests replace.** This is the path vite-plus supports. Rejected because tests would not run on the shipping runtime, and every Bun API would need an interface that only the test runner wants.
- **`bun test` everywhere.** Fastest, and native to Bun. Rejected because it has no per-file DOM environment and no hoisted module mocks, which user-interface tests need.
- **`bun test` for services and Vitest for user-interface packages.** Rejected because it keeps two runners with two APIs and two sets of conventions, where one covers both.

## Consequences

- vite-plus supports Bun as a package manager, not as the runtime for `vp`. A vite-plus or Vitest upgrade can break tests on Bun without notice upstream. `bun run verify` is the alarm. Switching Vitest's pool between `forks` and `threads` is the first thing to try.
- Every package has a `src/runtime.test.ts` that fails when its `test` script runs Vitest on Node.js, so dropping `bun --bun` fails `bun run verify`. The one in `packages/placeholder` also opens a `bun:sqlite` database, so an upgrade that stops resolving `bun:` modules fails it too.
- Bun-only matchers, such as `toStartWith` and `toEndWith`, are not available.

## Changelog

- 2026-11-26: Addendum. `packages/placeholder` was removed when the repository split into the Hub, the Agent, and the CLI. The `bun:sqlite` check moved to `src/runtime.test.ts` in `apps/hub`, whose stores are SQLite. Every other package's runtime test checks only that it runs on Bun.
