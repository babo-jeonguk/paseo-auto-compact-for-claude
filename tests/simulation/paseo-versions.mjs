// Paseo CLI versions pinned in package.json, by the alias each is installed under.
// The native and restart runners both resolve a requested version here.
export const paseoPackages = new Map([
  ['0.16.2', '@getpaseo/cli-0-16-2'],
  ['0.17.0-beta.1', '@getpaseo/cli-0-17-beta'],
  ['0.17.6', '@getpaseo/cli-0-17-6'],
  ['0.18.2', '@getpaseo/cli-0-18-2'],
  ['0.19.3', '@getpaseo/cli-0-19-3'],
  ['0.20.3', '@getpaseo/cli-0-20-3'],
  ['0.21.1', '@getpaseo/cli-0-21-1'],
]);

// Stable versions among `versions`: those without a prerelease suffix. This
// plain-ESM module cannot import the TypeScript version parser, so a `-` test
// stands in for the parser's prerelease rule.
export function stableVersions(versions) {
  return [...versions].filter(version => !version.includes('-'));
}

// Stable pinned Paseo versions: the local simulation matrix and the weekly Claude
// Code update's lanes read them here. The Check workflow keeps its own explicit
// list in `.github/workflows/check.yml`, so a pin update changes both.
export function stablePaseoVersions() {
  return stableVersions(paseoPackages.keys());
}

export const timelineRewind = 'timeline rewind';
export const providerSwitching = 'provider switching';
export const requiredCapabilities = new Map([
  ['0.19.3', new Set([timelineRewind, providerSwitching])],
  ['0.20.3', new Set([timelineRewind, providerSwitching])],
  ['0.21.1', new Set([timelineRewind, providerSwitching])],
]);
