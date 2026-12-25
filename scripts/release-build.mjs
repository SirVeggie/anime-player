// Builds the Windows app and its installer with the version of this release inside.
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import { getAndTagVersion } from './release-version.mjs';

const version = getAndTagVersion();
fs.mkdirSync('releases', { recursive: true });
fs.writeFileSync('releases/VERSION.txt', version);
fs.writeFileSync('releases/tauri.release.json', JSON.stringify({
  version: `${version.slice(1)}.0`,
  bundle: {
    resources: {
      '../releases/VERSION.txt': 'VERSION.txt',
      '../scripts/update.bat': 'update.bat',
      '../scripts/_update.ps1': '_update.ps1',
    },
  },
}));
execSync('npm run tauri build -- --config releases/tauri.release.json', { stdio: 'inherit' });
