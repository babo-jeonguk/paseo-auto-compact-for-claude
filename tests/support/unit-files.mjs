import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// What a unit test file is, in one place: the test command runs these files
// and eslint.config.mjs imports them for its unit-test lint group.
// Every unit test, wherever its file lives.
export const UNIT_TEST_FILES = ['**/*.test.ts', '**/*.test.tsx', '**/*.test.mjs'];
// The simulation and E2E suites run real processes on their own commands.
export const PROCESS_SUITES = ['tests/simulation/**', 'tests/e2e/**'];
// The support folder holds the shared test code and the programs the cleanup
// scope starts (a test file among them).
export const TEST_SUPPORT = ['tests/support/**'];
// Dependencies and run output are not the plugin's tests.
const NOT_UNIT_TESTS = ['**/node_modules/**', 'test-results/**', ...PROCESS_SUITES, ...TEST_SUPPORT];

// The unit test files under `root`, relative to it with forward slashes, in
// order.
export function unitTestFiles(root) {
  return globSync(UNIT_TEST_FILES, { cwd: root, exclude: NOT_UNIT_TESTS })
    .map(path => path.replaceAll('\\', '/'))
    .sort();
}

// Slow tests of the repository's own tooling, whose outcome no Paseo SDK
// version changes. CI runs them once per operating system, with the newest SDK.
// A test that calls the SDK, or a tool that does, stays out of this list.
export const SDK_INDEPENDENT_TESTS = [
  'tests/observer/build-observer.test.mjs',
  'tests/tools/lint-rules.test.mjs',
  'tests/tools/run-claude-code-update.test.mjs',
  'tests/unit-support/scope.test.mjs',
];

// The arguments a unit run gives node: the focused run's own flags
// (package.json "test:focused"), so both load TypeScript the same way, then
// every unit test file, or with `sdk` only those an SDK version can change.
export function unitRunArgs(root, { sdk = false } = {}) {
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const [node, ...flags] = scripts['test:focused'].split(' ');
  if (node !== 'node') throw new Error(`test:focused must start with node: ${scripts['test:focused']}`);
  const files = unitTestFiles(root);
  return [...flags, ...(sdk ? files.filter(file => !SDK_INDEPENDENT_TESTS.includes(file)) : files)];
}
