import assert from 'node:assert/strict';

// Reads a command's options, all of them checked before any is used: `args`
// is what follows the script (and its positional arguments), `values` the
// options that take a value and `flags` those that do not. An option the
// command does not have, or one with nothing or another option after it, is a
// usage error wherever it stands, before any run starts. Gives a reader of
// one option's value by name, or `fallback` when it was not given; the last
// of a repeated option counts.
export function readOptions(args, { values, flags = [] }) {
  const given = new Map();
  for (let i = 0; i < args.length; i += 1) {
    const name = args[i];
    if (flags.includes(name)) { given.set(name, true); continue; }
    assert(values.includes(name), `Unknown option: ${name}`);
    i += 1;
    assert(args[i] && !args[i].startsWith('--'), `Missing value: ${name}`);
    given.set(name, args[i]);
  }
  return (name, fallback) => given.get(name) ?? fallback;
}
