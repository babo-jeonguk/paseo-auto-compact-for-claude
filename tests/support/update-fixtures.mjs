// Release versions the CI script fakes publish. They are far ahead of any real
// pin, so the tests never depend on which Claude Code or Paseo version the
// simulation pins today; assertFixturesAhead() names the day a pin catches up.
import { readFile } from 'node:fs/promises';
import { pinnedClaudeCode } from '../../scripts/claude-code-update.ts';
import { compareVersions, newestTested } from '../../scripts/paseo-release.ts';

// Mature (published long ago) and immature (published in the far future) Claude Code releases.
export const CLAUDE_MATURE = '999.0.0';
export const CLAUDE_IMMATURE = '999.0.1';
// The first beta of a Paseo line newer than any tested one, and an old patch release.
export const PASEO_BETA = '999.1.0-beta.1';
export const PASEO_LATEST = '0.0.1';

export class FixtureBehindPin extends Error {
  name = 'FixtureBehindPin';
  constructor(fixture, pin) {
    super(`test fixture version ${fixture} is not newer than the simulation pin ${pin}; raise the fixtures`);
    this.fixture = fixture;
    this.pin = pin;
  }
}

export async function assertFixturesAhead() {
  const manifest = JSON.parse(await readFile(new URL('../simulation/package.json', import.meta.url), 'utf8'));
  const claude = pinnedClaudeCode(manifest.dependencies);
  if (compareVersions(CLAUDE_MATURE, claude) <= 0) throw new FixtureBehindPin(CLAUDE_MATURE, claude);
  const paseo = newestTested(manifest.dependencies);
  if (compareVersions(PASEO_BETA, paseo) <= 0) throw new FixtureBehindPin(PASEO_BETA, paseo);
  return { claude, paseo };
}
