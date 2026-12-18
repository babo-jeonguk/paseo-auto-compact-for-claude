import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stablePaseoVersions } from './paseo-versions.mjs';

const here = dirname(fileURLToPath(import.meta.url));
assert(!process.argv.includes('--paseo'), 'Use a version-specific test:simulation script to select one Paseo version');

// One pinned version's simulation run ended unsuccessfully: by its exit code,
// or by the signal that ended it.
class VersionRunFailed extends Error {
  name = 'VersionRunFailed';

  constructor(paseo, code, signal) {
    super(`Paseo ${paseo} simulation ${signal ? `received ${signal}` : `exited ${code}`}`);
    Object.assign(this, { paseo, code, signal });
  }
}

for (const paseo of stablePaseoVersions()) {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-maglev', join(here, 'run.mjs'),
      '--paseo', paseo, ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true });
    child.on('error', reject);
    child.on('exit', (code, signal) => code === 0 ? resolve() :
      reject(new VersionRunFailed(paseo, code, signal)));
  });
}
