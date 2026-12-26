// Build two Windows x64 distribution targets without publishing. Keep names stable.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const [option, directory, ...extra] = process.argv.slice(2);
if (
  extra.length ||
  (option && !['--out-dir', '--checksums-only'].includes(option)) ||
  (option && !directory)
) {
  throw new Error('Usage: package-win.mjs [--out-dir DIR | --checksums-only DIR]');
}
const output = path.resolve(root, directory ?? 'release');
const prefix = `FileCanvas-${pkg.version}-Windows-x64`;
const artifacts = [`${prefix}.exe`, `${prefix}.zip`];
async function realDirectory(dir) {
  const parent = path.dirname(dir);
  if (parent !== dir) await realDirectory(parent);
  const st = await fs.lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink())
    throw new Error('Output path must not contain links: ' + dir);
}
await realDirectory(path.dirname(output));
if (option === '--checksums-only') await realDirectory(output);
else {
  // Reserve fresh output before doing anything else; never write into an existing one.
  await fs.mkdir(output);
  if (process.platform !== 'win32')
    throw new Error('Windows-native helper requires a Windows build machine.');
  const helper = await fs.lstat(path.join(root, 'dist/native/guarded-removal.exe'));
  if (!helper.isFile() || helper.size === 0)
    throw new Error('Missing Windows-native safety helper.');
  const result = spawnSync(
    process.execPath,
    [
      require.resolve('electron-builder/cli.js'),
      '--win',
      '--x64',
      '--publish',
      'never',
      `-c.directories.output=${output}`,
    ],
    { cwd: root, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
// Check every expected artifact, then write the manifest. Never hash stale/partial names.
await realDirectory(output);
const checksums = [];
for (const name of artifacts) {
  const file = path.join(output, name);
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isFile() || !stat.ino || !stat.size)
    throw new Error('Missing, linked or empty artifact: ' + name);
  const hash = createHash('sha256');
  const handle = await fs.open(file, 'r');
  try {
    const held = await handle.stat({ bigint: true });
    if (held.dev !== stat.dev || held.ino !== stat.ino)
      throw new Error('Artifact changed: ' + name);
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await handle.stat({ bigint: true });
    if (after.size !== held.size || after.mtimeNs !== held.mtimeNs)
      throw new Error('Artifact changed: ' + name);
  } finally {
    await handle.close();
  }
  checksums.push(`${hash.digest('hex')}  ${name}`);
}
const manifest = path.join(output, `SHA256SUMS-${pkg.version}.txt`);
await fs.writeFile(manifest, checksums.join('\n') + '\n', { encoding: 'utf8', flag: 'wx' });
console.log(`Checked ${artifacts.length} artifacts: ${manifest}`);
