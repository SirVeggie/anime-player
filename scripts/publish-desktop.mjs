// Signs a desktop release and uploads what the server doesn't have yet:
//   npm run release:server -- windows|linux v1.25 notes.md
// The files come from "npm run release" on Windows and "npm run release:linux".
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const [platform, version, notesFile] = process.argv.slice(2);
if (!['windows', 'linux'].includes(platform) || !/^v\d+\.\d+$/.test(version ?? '') || !notesFile) {
  throw Error('Usage: publish-desktop.mjs windows|linux v1.25 notes.md');
}
const site = process.env.KINOKOI_SITE ?? /^kinokoi\.site=(https:\/\/\S+)$/m.exec(readFileSync('android/gradle.properties', 'utf8'))[1];
const key = createPrivateKey(readFileSync(process.env.KINOKOI_KEY ?? '.android.local/updates/publish.key'));
const signature = (prefix, data) => sign(null, Buffer.concat([Buffer.from(prefix), data]), key).toString('base64url');

const folder = platform === 'windows' ? `releases/AnimePlayer-${version}` : `releases/linux-${version}`;
const setup = `releases/Kinokoi-${version}-setup.exe`;
const sources = new Map();
const describe = (path, name) => {
  const data = readFileSync(path);
  const sha256 = createHash('sha256').update(data).digest('hex');
  sources.set(sha256, { path, name });
  return { name, sha256, size: data.length, url: `${site}/desktop/files/${sha256}/${name}` };
};
if (platform === 'windows' && !existsSync(setup)) throw Error(`${setup} is missing`);
const names = readdirSync(folder).filter((name) => name !== 'VERSION.txt' && statSync(join(folder, name)).isFile()).sort();
const manifest = Buffer.from(JSON.stringify({
  schema: 1, platform, version, notes: readFileSync(notesFile, 'utf8').trim(),
  files: names.map((name) => describe(join(folder, name), name)),
  ...platform === 'windows' ? { setup: describe(setup, `Kinokoi-${version}-setup.exe`) } : {},
}));
const body = JSON.stringify({ signed: manifest.toString('base64url'), signature: signature('kinokoi desktop\n', manifest) });

async function send(path, options) {
  const response = await fetch(site + path, { method: 'PUT', redirect: 'error', ...options });
  if (!response.ok) throw Error(`The server refused ${path}: ${response.status} ${await response.text()}`);
  return response;
}
// Announcing it makes it public once every file is there.
for (let attempt = 0; ; attempt++) {
  const { missing } = await (await send(`/desktop/${platform}.json`, { body })).json();
  if (!missing.length) break;
  if (attempt === 2) throw Error('The server keeps missing files');
  for (const sha256 of missing) {
    const { path, name } = sources.get(sha256);
    console.log(`Uploading ${name}, ${(statSync(path).size / 1e6).toFixed(1)} MB`);
    await send(`/desktop/files/${sha256}`, { body: readFileSync(path), headers: { 'X-Signature': signature('kinokoi file\n', Buffer.from(sha256)) } });
  }
}

// Read it back the way the app does.
const live = await (await fetch(`${site}/desktop/${platform}.json`)).json();
if (live.signed !== manifest.toString('base64url')) throw Error('The server lists another release');
for (const file of [...live.files, ...live.setup ? [live.setup] : []]) {
  const response = await fetch(file.url, { method: 'HEAD' });
  if (!response.ok || Number(response.headers.get('content-length')) !== file.size) throw Error(`${file.name} isn't available`);
}
console.log(`Published ${platform} ${version} at ${site}`);
