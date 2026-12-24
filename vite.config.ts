import loom from '@loomcli/eslint-plugin';
import { defineConfig } from 'vite-plus';

// Paths no tool should format or lint: build and test output, package-manager
// state, generated code, and agent working files.
const GENERATED_IGNORES = [
  'dist/**',
  'coverage/**',
  'node_modules',
  'bun.lock',
  '**/*.gen.{js,ts}',
  '**/*.generated.{js,ts}',
  '.claude/**',
  '.codex/**',
  '.scratch/**',
];

// Style preferences that catch no correctness issue.
const RELAXED_DEFAULTS = {
  'func-style': 'off',
  'id-length': 'off',
  'import/exports-last': 'off',
  'import/group-exports': 'off',
  'init-declarations': 'off',
  'max-params': 'off',
  'max-statements': 'off',
  'no-continue': 'off',
  'no-underscore-dangle': 'off',
  // oxlint 1.85 moved one-var into `style`; it demands one combined declaration per scope.
  'one-var': 'off',
  'prefer-destructuring': 'off',
  'prefer-named-capture-group': 'off',
  'unicorn/catch-error-name': 'off',
  'unicorn/no-await-expression-member': 'off',
  'unicorn/numeric-separators-style': 'off',
} as const;

// Rules the code brought in from hq as it was does not meet yet: the CLI in apps/handspike and
// the engine it was split into. Each is relaxed for a reason; the code tightens them as it is
// reshaped. Keys are sorted, as `sort-keys` asks.
const FROM_HQ_RELAXED = {
  // Directory walks, per-file reads, and operation runs are ordered on purpose: each step reads
  // what the one before it wrote, and output order is part of the behavior.
  'eslint/no-await-in-loop': 'off',
  // Nested expressions and ternaries read as written throughout the code.
  'eslint/no-nested-ternary': 'off',
  // Key order decides the order of rendered files, layer merges, and state JSON, and the
  // autofix reordered it, which changed test results.
  'eslint/sort-keys': 'off',
  // The code is built on the Node.js APIs: its fs, path, and process modules are the platform.
  'import/no-nodejs-modules': 'off',
  // Synchronous fs calls are part of the code as it stands; moving them to async is a rewrite.
  'node/no-sync': 'off',
  // The maps are over a handful of entries.
  'oxc/no-map-spread': 'off',
  // Action handlers return `out.fatal(...)` (which never returns) on some paths and nothing on the
  // rest, and a few exhaustive switches return from every case without a final return.
  'typescript/consistent-return': 'off',
  // The adapter, capture, plan, and run context types declare methods; switching them to
  // property style changes them from bivariant to strict parameter checking for every implementer.
  'typescript/method-signature-style': 'off',
  // The `'done' | string` status type documents the one value that means success.
  'typescript/no-redundant-type-constituents': 'off',
  // Parsed JSON, YAML, and child-process output come in as `unknown` or `any` and are asserted
  // to a known shape at the boundary; replacing each with a validator is a behavior change.
  'typescript/no-unsafe-type-assertion': 'off',
  // The methods Loom and the capture context hand out are closures that never read `this`.
  'typescript/unbound-method': 'off',
  // Small helpers sit next to the test or function that uses them.
  'unicorn/consistent-function-scoping': 'off',
  // Calls are nested in place, such as a join over a map over a filter, throughout the code.
  'unicorn/max-nested-calls': 'off',
  // The same rule as `eslint/no-nested-ternary` above, from the unicorn plugin.
  'unicorn/no-nested-ternary': 'off',
} as const;

// The code brought in from hq, which FROM_HQ_RELAXED covers.
const FROM_HQ = ['apps/handspike/**', 'packages/engine/**'];

// Tests are named `<module>.test.ts`.
// The round trips' shared fixture is test code that no test file names: it is held to the tests' rules.
const TEST_FILES = ['**/*.test.ts', 'apps/agent/src/runs/round-trip-fixture.ts'];

export default defineConfig({
  fmt: {
    // oxfmt owns code, not prose: its markdown style is fixed and would rewrite docs.
    ignorePatterns: ['**/*.{md,mdx,markdown}', ...GENERATED_IGNORES],
    singleQuote: true,
    sortImports: { ignoreCase: true },
  },
  lint: {
    categories: {
      correctness: 'error',
      nursery: 'off',
      pedantic: 'off',
      perf: 'error',
      restriction: 'off',
      style: 'warn',
      suspicious: 'error',
    },
    ignorePatterns: GENERATED_IGNORES,
    jsPlugins: [{ name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' }],
    // Warnings fail the gate, and lint is type-aware with a full typecheck.
    options: { denyWarnings: true, typeAware: true, typeCheck: true },
    overrides: [
      {
        // Loom's author-guidance rules, such as host-bypass, as the plugin's oxlint preset sets
        // them, for every program and every package they share. The rule set follows the plugin
        // version, which moves with @loomcli/core.
        files: ['apps/**', 'packages/**'],
        jsPlugins: loom.configs.oxlint.jsPlugins,
        rules: loom.configs.oxlint.rules,
      },
      {
        // The relaxations come after Loom's rules, so one of them can relax a Loom rule.
        files: FROM_HQ,
        rules: FROM_HQ_RELAXED,
      },
      {
        files: ['packages/test-rig/**'],
        rules: {
          // The test rig is a script for the developer's Mac, not a Loom application: it has no
          // Loom host to read the environment, the working directory, or the output streams from.
          '@loomcli/host-bypass': 'off',
          // The test rig drives the Mac through files and child processes: fs, path, and
          // child_process are the platform it works on.
          'import/no-nodejs-modules': 'off',
          // Its state files are a few lines, read and written once per command.
          'node/no-sync': 'off',
        },
      },
      {
        // The recipe-skill eval grader is a plain Bun script a developer runs, not a Loom
        // application: it has no Loom host to read its arguments or set its exit code through.
        files: ['apps/handspike/evals/recipes/grade.ts'],
        rules: { '@loomcli/host-bypass': 'off' },
      },
      {
        // The Hub's database code moves database and backup files, and the Hub's serve action and
        // service settings resolve paths and wait on its signal, with the platform's fs, path, and
        // events modules.
        files: [
          'apps/hub/src/database/**',
          'apps/hub/src/actions/serve.ts',
          'apps/hub/src/actions/store.ts',
          'apps/hub/src/actions/store.test.ts',
          'apps/hub/src/actions/adopt.ts',
          'apps/hub/src/actions/node-access.ts',
          'apps/hub/src/actions/node-verify-network.ts',
          'apps/hub/src/network/ssh.ts',
          'apps/hub/src/actions/adopt.test.ts',
          'apps/hub/src/actions/node-inspect.ts',
          'apps/hub/src/actions/node-inspect.test.ts',
          'apps/hub/src/actions/node-inventory.test.ts',
          'apps/hub/src/actions/node-update.test.ts',
          'apps/hub/src/actions/serve.test.ts',
          'apps/hub/src/actions/node.test.ts',
          'apps/hub/src/fleet-answer.test.ts',
          'apps/hub/src/service.ts',
        ],
        rules: { 'import/no-nodejs-modules': 'off' },
      },
      {
        // The Hub's plan and apply write a checkout of the Fleet configuration for their tests, and
        // take the per-Node push lock, a lock file in a folder only the Hub's account can enter, with
        // the platform's fs and path modules. The tests of the CLI's requests, of procedures and
        // of their rollouts change that checkout.
        files: [
          'apps/hub/src/apply/*.test.ts',
          'apps/hub/src/procedures/*.test.ts',
          'apps/hub/src/rollouts/*.test.ts',
          'apps/hub/src/rollouts/fixture.ts',
          'apps/hub/src/actions/procedure.test.ts',
          'apps/hub/src/requests/*.test.ts',
          'apps/hub/src/apply/fixture.ts',
          'apps/hub/src/apply/push-lock.ts',
          'apps/hub/src/fleet-node.test.ts',
          'apps/hub/src/actions/fleet-check.test.ts',
          'apps/hub/src/actions/node-plan.test.ts',
          'apps/hub/src/actions/node-access.test.ts',
          'apps/hub/src/actions/node-apply.test.ts',
          'apps/hub/src/network/ssh.test.ts',
        ],
        rules: { 'import/no-nodejs-modules': 'off', 'node/no-sync': 'off' },
      },
      {
        // The phase 1 rig test writes the Hub's checkout of the Fleet configuration and its
        // declaration file, appends the Hub process's output to a log, and copies the Agent's log
        // database to read it, with the platform's fs and path modules.
        files: ['apps/hub/src/phase-one.rig.test.ts'],
        rules: { 'import/no-nodejs-modules': 'off', 'node/no-sync': 'off' },
      },
      {
        // Loom 0.20's `host.spawn` cannot stream a running child's input (Loom seed LM-s110), so
        // this one file starts `ssh` with Bun's own spawn until it can.
        files: ['apps/hub/src/ssh/spawn.ts'],
        rules: { '@loomcli/host-bypass': 'off' },
      },
      {
        // The Hub's SSH transport writes its known-hosts file, the askpass program and its pipe,
        // and the connection's folder, and hashes its build, with the platform's fs, path, and
        // crypto modules. Its tests and their stand-in programs set up and read those files.
        files: ['apps/hub/src/ssh/**'],
        rules: { 'import/no-nodejs-modules': 'off' },
      },
      {
        // Adoption and access use the platform's file, path and crypto modules for the Hub's
        // SSH keys, connections, locks and builds.
        files: ['apps/hub/src/adoption/**', 'apps/hub/src/access/**'],
        rules: { 'import/no-nodejs-modules': 'off' },
      },
      {
        // The stand-in programs of the SSH transport's tests are written and read synchronously,
        // as the tests that use them expect.
        files: [
          'apps/hub/src/ssh/stand-ins.ts',
          'apps/hub/src/ssh/rig.ts',
          'apps/hub/src/ssh/*.test.ts',
          'apps/hub/src/adoption/*.test.ts',
          'apps/hub/src/access/*.test.ts',
          'apps/hub/src/access/fixture.ts',
        ],
        rules: { 'node/no-sync': 'off' },
      },
      {
        // The serving Hub's local socket sits in a folder only the Hub's account can enter, beside
        // the database, with a lock file and a socket file, which it makes, takes, and removes with
        // the platform's fs and path modules, before and after it serves.
        files: ['apps/hub/src/local/**'],
        rules: { 'import/no-nodejs-modules': 'off', 'node/no-sync': 'off' },
      },
      {
        // The Hub's update steps read and hash the binaries of its builds folder, stream them to the
        // Agent, and make the folder its update locks live in, with the platform's fs and path
        // modules, and the tests write the builds they carry.
        files: ['apps/hub/src/update/**'],
        rules: { 'import/no-nodejs-modules': 'off', 'node/no-sync': 'off' },
      },
      {
        // The round trips' shared fixture reads the test run's user id for the Agent's state folder,
        // as the test files that used it did.
        files: ['apps/agent/src/runs/round-trip-fixture.ts'],
        rules: { '@loomcli/host-bypass': 'off' },
      },
      {
        // The rig tests' shared support reads whether to run, and where the test rig keeps its
        // state, from the test run's environment, as a test file does, and passes it to the Agent
        // build it runs.
        files: ['apps/hub/src/ssh/rig.ts'],
        rules: { '@loomcli/host-bypass': 'off' },
      },
      {
        // The Hub's database code is synchronous by nature, since `bun:sqlite` is, and so are the
        // tests that set up its files.
        files: [
          'apps/hub/src/database/**',
          'apps/hub/src/actions/serve.test.ts',
          'apps/hub/src/actions/store.test.ts',
          'apps/hub/src/actions/node.test.ts',
          'apps/hub/src/fleet-answer.test.ts',
        ],
        rules: { 'node/no-sync': 'off' },
      },
      {
        // The Hub's store seals its entries and reads and writes its key file inside a database
        // transaction, which is synchronous, with the platform's crypto, fs, and path modules.
        files: ['apps/hub/src/store/**'],
        rules: { 'import/no-nodejs-modules': 'off', 'node/no-sync': 'off' },
      },
      {
        // The store flushes its key file and trust file, and the executor the files it replaces, as
        // the machine the process runs on needs, which on darwin is a call into libSystem. A host a
        // test stands in must never choose that, so these modules read the platform from the process.
        // The exchange of two names calls the C library of that machine as well.
        files: [
          'apps/hub/src/store/platform.ts',
          'packages/engine/src/executor/exchange.ts',
          'packages/engine/src/executor/flush.ts',
        ],
        rules: { '@loomcli/host-bypass': 'off' },
      },
      {
        // A test program that kills itself in the middle of a guarded change. No Loom host runs it.
        files: ['packages/engine/src/executor/guarded-kill.ts'],
        rules: { '@loomcli/host-bypass': 'off' },
      },
      {
        // The Agent's state, service, and LaunchDaemon code moves and writes its state files and
        // unit files, and its serve action resolves paths, with the platform's fs and path modules.
        files: [
          'apps/agent/src/state/**',
          'apps/agent/src/actions/serve.ts',
          'apps/agent/src/service.ts',
          'apps/agent/src/launch-daemon/**',
        ],
        rules: { 'import/no-nodejs-modules': 'off' },
      },
      {
        // The Agent's state code is synchronous by nature, since `bun:sqlite` is.
        files: ['apps/agent/src/state/**'],
        rules: { 'node/no-sync': 'off' },
      },
      {
        // The Agent's update call streams binaries to disk, hashes them, and moves its staged set
        // and the binaries it puts in place with the platform's crypto, fs, and path modules. Staging
        // is one synchronous step, so two calls read at the same time are staged one after the
        // other, and the tests set up and read the folders and binaries the call touches.
        files: ['apps/agent/src/update/**'],
        rules: { 'import/no-nodejs-modules': 'off', 'node/no-sync': 'off' },
      },
      {
        // The tests of the Agent's serve, expect-attempt, and pair actions set up and read a state
        // folder with the platform's fs and path modules, as the Hub's serve test does, and its
        // service test removes the folders it writes unit files into. The report round trip copies
        // a log folder to restore it as a snapshot would. The capture test writes a program that
        // hangs into a temporary folder, to stop a real capture. The run round trip makes a home
        // folder for the formulas to write in, and checks which files they wrote; the apply round trip
        // does the same and puts a folder where a file belongs, and the drift round trip changes
        // what an operation wrote by hand and reads the kept store's files, and the connection round
        // trip checks which files a run wrote, and scans the scratch folder for a sudo password.
        // The recipe natives round trip commits a Git repository to clone, and reads what the run
        // wrote, linked and backed up in the home. The recipe packages round trip has its scripted
        // install write a marker file, and reads what the step wrote. The recipe jobs round trip
        // checks which files stood in the home when the schedule was installed. The recipe moves
        // round trip writes the fleet's extracted recipe and changes files in the home by hand. The
        // recipe removal round trip writes Node-scope uses and reads what the downs left. The pairing
        // end round trip moves the Agent's state and home aside, as a new machine has neither.
        // Their shared fixture makes the home. The test of the Agent's start leaves files in a home
        // as a crash does.
        files: [
          'apps/agent/src/actions/serve.test.ts',
          'apps/agent/src/actions/expect-attempt.test.ts',
          'apps/agent/src/actions/pair.test.ts',
          'apps/agent/src/actions/pair-round-trip.test.ts',
          'apps/agent/src/report/capture.test.ts',
          'apps/agent/src/report/report-round-trip.test.ts',
          'apps/agent/src/report/fleet-answer-round-trip.test.ts',
          'apps/agent/src/runs/at-start.test.ts',
          'apps/agent/src/runs/run-round-trip.test.ts',
          'apps/agent/src/runs/apply-round-trip.test.ts',
          'apps/agent/src/runs/drift-round-trip.test.ts',
          'apps/agent/src/runs/files-round-trip.test.ts',
          'apps/agent/src/runs/scripts-round-trip.test.ts',
          'apps/agent/src/runs/procedures-round-trip.test.ts',
          'apps/agent/src/runs/rollback-round-trip.test.ts',
          'apps/agent/src/runs/restore-round-trip.test.ts',
          'apps/agent/src/runs/network-hold-round-trip.test.ts',
          'apps/agent/src/runs/pairing-end-round-trip.test.ts',
          'apps/agent/src/runs/mixed-stages-round-trip.test.ts',
          'apps/agent/src/runs/rollout-round-trip.test.ts',
          'apps/agent/src/runs/keys-round-trip.test.ts',
          'apps/agent/src/runs/recipe-natives-round-trip.test.ts',
          'apps/agent/src/runs/recipe-packages-round-trip.test.ts',
          'apps/agent/src/runs/recipe-jobs-round-trip.test.ts',
          'apps/agent/src/runs/recipe-moves-round-trip.test.ts',
          'apps/agent/src/runs/recipe-removal-round-trip.test.ts',
          'apps/agent/src/runs/updates-round-trip.test.ts',
          'apps/agent/src/runs/connection-round-trip.test.ts',
          'apps/agent/src/runs/round-trip-fixture.ts',
          'apps/agent/src/service.test.ts',
        ],
        rules: { 'import/no-nodejs-modules': 'off', 'node/no-sync': 'off' },
      },
      {
        // The service package resolves state folders and moves database backup files with the
        // platform's fs and path modules, and its migration runner is synchronous by nature, since
        // `bun:sqlite` is.
        files: ['packages/service/**'],
        rules: { 'import/no-nodejs-modules': 'off', 'node/no-sync': 'off' },
      },
      {
        // The shared test helpers make and remove scratch folders with the platform's fs and path
        // modules, synchronously, as the tests that call them expect.
        files: ['packages/testing/**'],
        rules: { 'import/no-nodejs-modules': 'off', 'node/no-sync': 'off' },
      },
      {
        // Capture reads a machine through its executor and the path rule, so what it
        // sees is that machine's tree, near or far. The `node:fs` modules read the host's own, so
        // capture code does not import them. The Fleet configuration repository, a folder on the
        // machine handspike runs on, is read through `fleet/disk.ts`. The override for test files
        // below replaces this one, so a test makes its fixtures with `node:fs`.
        files: ['packages/engine/src/capture/**'],
        rules: {
          'no-restricted-imports': [
            'error',
            {
              paths: ['node:fs', 'node:fs/promises', 'fs', 'fs/promises'].map((name) => ({
                message: 'Capture reads files through the executor, not the host filesystem.',
                name,
              })),
            },
          ],
        },
      },
      {
        files: TEST_FILES,
        rules: {
          // A test keeps its files in a folder from `makeScratchDirectory` of @handspike/testing,
          // which removes it when the test finishes, not in the system temporary folder, where
          // nothing removes them and no one can tell whose they are.
          'no-restricted-imports': [
            'error',
            {
              paths: ['node:os', 'os'].map((name) => ({
                importNames: ['tmpdir'],
                message: 'Make a scratch folder with makeScratchDirectory from @handspike/testing.',
                name,
              })),
            },
          ],
          // Tests force loose types on purpose to drive error paths.
          'typescript/no-unsafe-type-assertion': 'off',
          // Nested matchers are the idiomatic way to assert structure.
          'unicorn/max-nested-calls': 'off',
        },
      },
    ],
    // Every package runs on Bun, so the `node` plugin applies everywhere.
    plugins: ['typescript', 'import', 'eslint', 'unicorn', 'oxc', 'promise', 'node'],
    rules: {
      'capitalized-comments': 'off',
      'import/no-named-export': 'off',
      'import/prefer-default-export': 'off',
      'no-duplicate-imports': ['warn', { allowSeparateTypeImports: true }],
      'no-magic-numbers': 'off',
      'no-ternary': 'off',
      'sort-imports': 'off',
      'typescript/consistent-type-definitions': ['warn', 'type'],
      'unicorn/no-null': 'off',
      'unicorn/prefer-ternary': 'off',
      // Import Vitest and Vite APIs from `vite-plus`, not from `vitest` or `vite`.
      'vite-plus/prefer-vite-plus-imports': 'error',
      ...RELAXED_DEFAULTS,
    },
  },
  // The pre-commit hook runs this on staged files: format, lint, and type-check, fixing what it can.
  staged: {
    '*': 'vp check --fix',
  },
});
