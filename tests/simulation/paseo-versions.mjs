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

// Stable pinned Paseo versions: the local simulation matrix, the Check
// workflow's lanes (tests/ci/sdk-locks.mjs) and the weekly Claude Code
// update's lanes read them here.
export function stablePaseoVersions() {
  return stableVersions(paseoPackages.keys());
}

export const timelineRewind = 'timeline rewind';
export const providerSwitching = 'provider switching';
// The stable Paseo from which on a run must exercise both.
const BOTH_SINCE = '0.19.0';

// Whether `version` names one stable release: no range, tag or prerelease.
export const isExactStableVersion = version => /^\d+\.\d+\.\d+$/.test(version);
// The order of two exact stable versions.
export const compareStableVersions = new Intl.Collator('en', { numeric: true }).compare;

// The checks a run on `version` may not skip. They follow from the version, so
// a new pin needs no entry here.
export function requiredPaseoChecks(version) {
  return new Set(isExactStableVersion(version) && compareStableVersions(version, BOTH_SINCE) >= 0
    ? [timelineRewind, providerSwitching] : []);
}
