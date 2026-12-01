// A preload the snapshot wrapper's test gives the wrapper's process
// (`--import`): `access` from node:fs/promises rejects with a permission error
// for the one path in COMPACT_ACCESS_FAULT and answers as before for every
// other path, so the test reaches the wrapper's check of that folder without
// changing any permission on disk.
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';

const faulty = resolve(process.env.COMPACT_ACCESS_FAULT ?? '');
const access = fs.access;
fs.access = async (path, mode) => {
  if (resolve(String(path)) !== faulty) return access(path, mode);
  throw Object.assign(new Error(`EACCES: permission denied, access '${path}'`),
    { code: 'EACCES', errno: -13, syscall: 'access', path: String(path) });
};
// The wrapper imports `access` by name, which reads the module's live binding.
syncBuiltinESMExports();
