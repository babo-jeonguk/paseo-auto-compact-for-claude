import assert from 'node:assert/strict';

// The value that follows the option at `at` in a command's arguments. An
// option with nothing after it, or with another option after it, has no value:
// that is a usage error, before any run starts.
export function valueAt(argv, at) {
  const found = argv[at + 1];
  assert(found !== undefined && found !== '' && !found.startsWith('--'), `Missing value: ${argv[at]}`);
  return found;
}

// Reads a command's `--name value` options by name: the value given, or
// `fallback` when the option is not there.
export const optionReader = argv => (name, fallback) => {
  const at = argv.indexOf(name);
  return at < 0 ? fallback : valueAt(argv, at);
};
