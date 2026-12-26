import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const packageJson = JSON.parse(await fs.readFile('package.json', 'utf8'));
const version = packageJson.version;
const prefix = `FileCanvas-${version}-Windows-x64`;
const artifacts = [`${prefix}.exe`, `${prefix}.zip`];
let temp: string;
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'filecanvas-package-check-'));
});
afterEach(async () => {
  await fs.rm(temp, { recursive: true, force: true });
});
const hash = (contents: string) => createHash('sha256').update(contents).digest('hex');
const run = () =>
  spawnSync(process.execPath, ['scripts/package-win.mjs', '--checksums-only', temp], {
    encoding: 'utf8',
  });

describe('Windows packaging targets', () => {
  it('keeps the portable EXE and adds a directory ZIP', () => {
    expect(packageJson.build.win.target).toEqual(['portable', 'zip']);
    expect(packageJson.build.nsis).toBeUndefined();
    expect(packageJson.scripts['package:portable']).toBeUndefined();
    expect(packageJson.scripts['package:dir']).toBeUndefined();
    expect(packageJson.build.portable.artifactName).toBe(packageJson.build.win.artifactName);
    expect(packageJson.build.files).toContain('!dist/native/**/*');
    expect(packageJson.build.extraResources).toContainEqual({
      from: 'dist/native',
      to: 'native',
      filter: ['guarded-removal.exe'],
    });
  });

  it('writes SHA256 hashes for both explicitly named artifacts', async () => {
    for (const name of artifacts) await fs.writeFile(path.join(temp, name), name);
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    const contents = await fs.readFile(path.join(temp, `SHA256SUMS-${version}.txt`), 'utf8');
    expect(contents).toBe(artifacts.map((name) => `${hash(name)}  ${name}\n`).join(''));
  });

  it('preserves a pre-existing manifest without truncation', async () => {
    for (const name of artifacts) await fs.writeFile(path.join(temp, name), name);
    const name = path.join(temp, 'SHA256SUMS-' + version + '.txt');
    await fs.writeFile(name, 'existing');
    expect(run().status).not.toBe(0);
    expect(await fs.readFile(name, 'utf8')).toBe('existing');
  });

  it('refuses junction output directories without writing through them', async () => {
    const real = path.join(temp, 'real');
    const alias = path.join(temp, 'alias');
    await fs.mkdir(real);
    for (const name of artifacts) await fs.writeFile(path.join(real, name), name);
    await fs.symlink(real, alias, 'junction');
    const result = spawnSync(
      process.execPath,
      ['scripts/package-win.mjs', '--checksums-only', alias],
      { encoding: 'utf8' },
    );
    expect(result.status).not.toBe(0);
    expect(await fs.readdir(real)).toHaveLength(artifacts.length);
  });

  it('refuses a checksum-only run with a missing artifact and leaves no manifest', async () => {
    await fs.writeFile(path.join(temp, artifacts[0]), 'only portable');
    expect(run().status).not.toBe(0);
    expect(await fs.readdir(temp)).toEqual([artifacts[0]]);
  });

  it('refuses existing same-version artifacts before launching a new package build', async () => {
    const existing = path.join(temp, artifacts[0]);
    await fs.writeFile(existing, 'old package');
    const runBuild = spawnSync(process.execPath, ['scripts/package-win.mjs', '--out-dir', temp], {
      encoding: 'utf8',
    });
    expect(runBuild.status).not.toBe(0);
    expect(runBuild.stderr).toContain('EEXIST');
    expect(await fs.readFile(existing, 'utf8')).toBe('old package');
  });
});
