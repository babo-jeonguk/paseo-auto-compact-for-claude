import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Every unit test, wherever its file lives: the same files the unit-test lint
// group covers (eslint.config.mjs).
const UNIT_TESTS = ['**/*.test.ts', '**/*.test.tsx', '**/*.test.mjs'];
// The simulation and E2E suites run real processes on their own commands,
// the support folder holds the programs the cleanup scope starts (a test file
// among them), and dependencies and run output are not the plugin's tests.
const NOT_UNIT_TESTS = ['**/node_modules/**', 'test-results/**', 'tests/simulation/**', 'tests/e2e/**',
  'tests/support/**'];

// The unit test files under `root`, relative to it with forward slashes, in
// order.
export function unitTestFiles(root) {
  return globSync(UNIT_TESTS, { cwd: root, exclude: NOT_UNIT_TESTS })
    .map(path => path.replaceAll('\\', '/'))
    .sort();
}

// The arguments the full unit run gives node: the focused run's own flags
// (package.json "test:focused"), so both load TypeScript the same way, then
// every unit test file.
export function unitRunArgs(root) {
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const [node, ...flags] = scripts['test:focused'].split(' ');
  if (node !== 'node') throw new Error(`test:focused must start with node: ${scripts['test:focused']}`);
  return [...flags, ...unitTestFiles(root)];
}
