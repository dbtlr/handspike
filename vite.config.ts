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
  // oxfmt writes hex digits in lowercase, and this rule demands uppercase.
  'unicorn/number-literal-case': 'off',
  'unicorn/numeric-separators-style': 'off',
} as const;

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
        // These packages use native filesystem and socket APIs for private state and TLS.
        files: ['apps/**', 'packages/service/**', 'packages/testing/**', 'packages/api/**'],
        rules: { 'import/no-nodejs-modules': 'off', 'node/no-sync': 'off' },
      },
      {
        // The apt worker exchanges files with apt and commits source records synchronously.
        files: [
          'examples/inventory/recipes/apt-get.ts',
          'examples/inventory/recipes/apt-sources.ts',
        ],
        rules: { 'import/no-nodejs-modules': 'off', 'node/no-sync': 'off' },
      },
      {
        files: ['**/*.test.ts'],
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
  // A fix can itself break a rule, and the run that made it does not notice, so check once more.
  // Without the option, that check fails when it ignores every staged file, such as Markdown.
  staged: {
    '*': ['vp check --fix', 'vp check --no-error-on-unmatched-pattern'],
  },
});
