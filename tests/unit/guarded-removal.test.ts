import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DiskOperations } from '../../app/electron/disk-operations';
import { createProject, importPaths } from '../../app/electron/filesystem';
import { workspace, importEntries, renameNode } from '../../app/src/domain/workspace';
import { WindowsGuardedRemoval, type RemovalIdentity } from '../../app/electron/guarded-removal';

describe.skipIf(process.platform !== 'win32')(
  'native Windows guarded file removal (NTFS fixtures)',
  () => {
    let build: string;
    let exe: string;
    let root: string;
    let source: string;
    let survivor: string;
    let expected: RemovalIdentity;
    let helper: WindowsGuardedRemoval;
    const content = 'synthetic fixture';
    const sha256 = createHash('sha256').update(content).digest('hex');

    beforeAll(async () => {
      build = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fc-helper-build-')));
      exe = path.join(build, 'guarded-removal.exe');
      const csc = path.join(
        process.env.SystemRoot || 'C:\\Windows',
        'Microsoft.NET',
        'Framework64',
        'v4.0.30319',
        'csc.exe',
      );
      const result = spawnSync(
        csc,
        [
          '/nologo',
          '/target:exe',
          '/platform:x64',
          '/optimize+',
          '/out:' + exe,
          path.resolve('app/electron/native/GuardedRemove.cs'),
        ],
        { windowsHide: true, encoding: 'utf8' },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }, 30000);
    beforeEach(async () => {
      root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fc-guarded-removal-')));
      source = path.join(root, 'source.txt');
      survivor = path.join(root, 'survivor.txt');
      await fs.writeFile(source, content);
      await fs.link(source, survivor);
      const stat = await fs.stat(source, { bigint: true });
      expected = {
        identity: stat.dev + ':' + stat.ino,
        size: String(stat.size),
        modified: String(stat.mtimeNs),
        sha256,
      };
      helper = new WindowsGuardedRemoval(exe);
    });
    afterEach(async () => {
      helper?.close();
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    afterAll(async () => {
      if (build)
        await fs.rm(build, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    it('removes exactly the named source and protects the survivor including Unicode names', async () => {
      const renamed = path.join(root, '\u4e2d\u6587 \u6d4b\u8bd5.txt');
      await fs.rename(source, renamed);
      await helper.remove(root, renamed, survivor, expected);
      await expect(fs.stat(renamed)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(survivor, 'utf8')).toBe(content);
    });
    it('refuses a replaced source, leaving the replacement and the known bytes in place', async () => {
      await fs.rename(source, source + '.saved');
      await fs.writeFile(source, 'replacement fixture');
      await expect(helper.remove(root, source, survivor, expected)).rejects.toThrow();
      expect(await fs.readFile(source, 'utf8')).toBe('replacement fixture');
      expect(await fs.readFile(survivor, 'utf8')).toBe(content);
    });
    it('refuses a missing or wrong recovery file and same-path aliases', async () => {
      await expect(helper.remove(root, source, source, expected)).rejects.toThrow();
      await fs.unlink(survivor);
      await expect(helper.remove(root, source, survivor, expected)).rejects.toThrow();
      await fs.writeFile(survivor, 'different fixture');
      await expect(helper.remove(root, source, survivor, expected)).rejects.toThrow();
      expect(await fs.readFile(source, 'utf8')).toBe(content);
      expect(await fs.readFile(survivor, 'utf8')).toBe('different fixture');
    });
    it('refuses path traversal and junction ancestors, without moving either file', async () => {
      const folder = path.join(root, 'folder');
      const link = path.join(root, 'link');
      await fs.mkdir(folder);
      const real = path.join(folder, 'source.txt');
      await fs.rename(source, real);
      await fs.symlink(folder, link, 'junction');
      await expect(
        helper.remove(root, path.join(link, 'source.txt'), survivor, expected),
      ).rejects.toThrow();
      await expect(helper.remove(folder, real, survivor, expected)).rejects.toThrow();
      expect(await fs.readFile(real, 'utf8')).toBe(content);
      expect(await fs.readFile(survivor, 'utf8')).toBe(content);
    });
    it('checks persisted size and timestamp and verifies legacy hashes under locked handles', async () => {
      await expect(
        helper.remove(root, source, survivor, { ...expected, modified: '1' }),
      ).rejects.toThrow();
      await expect(
        helper.remove(root, source, survivor, {
          identity: expected.identity,
          sha256: '0'.repeat(64),
        }),
      ).rejects.toThrow();
      expect(await fs.readFile(source, 'utf8')).toBe(content);
      await helper.remove(root, source, survivor, { identity: expected.identity, sha256 });
      expect(await fs.readFile(survivor, 'utf8')).toBe(content);
      await expect(fs.stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    it('performs a real disk plan and undo with the native helper', async () => {
      const projectRoot = path.join(root, 'project');
      const records = path.join(root, 'records');
      await fs.mkdir(projectRoot);
      const original = path.join(projectRoot, 'original.txt');
      const target = path.join(projectRoot, 'renamed.txt');
      await fs.writeFile(original, content);
      const state = importEntries(
        workspace(createProject(projectRoot)),
        await importPaths(projectRoot, [original]),
        null,
      );
      const id = Object.keys(state.project.nodes)[0];
      const planned = renameNode(state, id, 'renamed.txt').project;
      const disk = new DiskOperations(records, undefined, helper);
      const preview = await disk.preview(projectRoot, planned);
      expect(preview.issues).toBe(0);
      await disk.apply(projectRoot, planned, preview.planId);
      expect(await fs.readFile(target, 'utf8')).toBe(content);
      await expect(fs.stat(original)).rejects.toMatchObject({ code: 'ENOENT' });
      await disk.undo(projectRoot, planned.id);
      expect(await fs.readFile(original, 'utf8')).toBe(content);
      await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    it('refuses an externally locked survivor without deleting any link', async () => {
      const powershell = path.join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      const blocker = spawn(
        powershell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$f=[IO.File]::Open($env:FC_TEST_LOCK,'Open','Read','None'); Write-Output LOCKED; Start-Sleep -Seconds 20; $f.Dispose()",
        ],
        {
          windowsHide: true,
          env: { ...process.env, FC_TEST_LOCK: survivor },
          stdio: 'pipe',
        },
      );
      const exited = new Promise<void>((resolve) => blocker.once('close', () => resolve()));
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('fixture lock timed out')), 10000);
          blocker.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
          blocker.stdout.once('data', (chunk) => {
            clearTimeout(timer);
            String(chunk).includes('LOCKED') ? resolve() : reject(new Error(String(chunk)));
          });
        });
        await expect(helper.remove(root, source, survivor, expected)).rejects.toThrow();
        expect(await fs.stat(source).catch(() => null)).not.toBeNull();
      } finally {
        blocker.kill();
        await exited;
      }
      expect(await fs.readFile(source, 'utf8')).toBe(content);
      expect(await fs.readFile(survivor, 'utf8')).toBe(content);
    }, 15000);
    it('locks the authorized root across requests and refuses a replacement root identity', async () => {
      const rootStat = await fs.stat(root, { bigint: true });
      const rootIdentity = rootStat.dev + ':' + rootStat.ino;
      const old = root + '.old';
      try {
        await helper.ready(root, rootIdentity);
        await expect(fs.rename(root, old)).rejects.toThrow();
        helper.close();
        // Wait only for graceful helper exit to release the synthetic directory.
        await expect
          .poll(
            async () => {
              try {
                await fs.rename(root, old);
                return true;
              } catch {
                return false;
              }
            },
            { timeout: 5000 },
          )
          .toBe(true);
        await fs.mkdir(root);
        await fs.link(path.join(old, 'source.txt'), source);
        await fs.link(path.join(old, 'survivor.txt'), survivor);
        await expect(
          helper.remove(root, source, survivor, { ...expected, rootIdentity }),
        ).rejects.toThrow();
        expect(await fs.readFile(source, 'utf8')).toBe(content);
        expect(await fs.readFile(survivor, 'utf8')).toBe(content);
        expect(await fs.readFile(path.join(old, 'source.txt'), 'utf8')).toBe(content);
      } finally {
        helper.close();
        await fs.rm(old, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    }, 10000);
    it('persists the root identity and refuses undo in a replacement directory with the same file hard link', async () => {
      const projectRoot = path.join(root, 'project');
      const records = path.join(root, 'records');
      await fs.mkdir(projectRoot);
      const original = path.join(projectRoot, 'original.txt');
      const target = path.join(projectRoot, 'renamed.txt');
      await fs.writeFile(original, content);
      const rootInfo = await fs.stat(projectRoot, { bigint: true });
      const state = importEntries(
        workspace(createProject(projectRoot)),
        await importPaths(projectRoot, [original]),
        null,
      );
      const planned = renameNode(state, Object.keys(state.project.nodes)[0], 'renamed.txt').project;
      const disk = new DiskOperations(records, undefined, helper);
      const preview = await disk.preview(projectRoot, planned);
      await disk.apply(projectRoot, planned, preview.planId);
      const journal = JSON.parse(
        await fs.readFile(path.join(records, planned.id + '.json'), 'utf8'),
      );
      expect(journal.rootIdentity).toBe(rootInfo.dev + ':' + rootInfo.ino);
      const old = projectRoot + '.saved';
      await expect
        .poll(
          async () => {
            try {
              await fs.rename(projectRoot, old);
              return true;
            } catch {
              return false;
            }
          },
          { timeout: 5000 },
        )
        .toBe(true);
      await fs.mkdir(projectRoot);
      await fs.link(path.join(old, 'renamed.txt'), target);
      await expect(disk.undo(projectRoot, planned.id)).rejects.toThrow();
      expect(await fs.readFile(target, 'utf8')).toBe(content);
      expect(await fs.readFile(path.join(old, 'renamed.txt'), 'utf8')).toBe(content);
      await expect(fs.stat(original)).rejects.toMatchObject({ code: 'ENOENT' });
    }, 10000);
    it('preflights existing and missing destination ancestors, refusing a junction or file as directory', async () => {
      const existing = path.join(root, 'existing');
      const linked = path.join(root, 'linked');
      await fs.mkdir(existing);
      await fs.symlink(existing, linked, 'junction');
      await helper.checkDirectory(root, existing);
      await helper.checkDirectory(root, path.join(existing, 'not-yet-created', 'nested'));
      await expect(helper.checkDirectory(root, path.join(linked, 'missing'))).rejects.toThrow();
      await expect(helper.checkDirectory(root, source)).rejects.toThrow();
      expect(await fs.readFile(source, 'utf8')).toBe(content);
      expect(await fs.readFile(survivor, 'utf8')).toBe(content);
    });
    it('fails closed if the helper cannot start', async () => {
      const missing = new WindowsGuardedRemoval(path.join(build, 'missing.exe'));
      try {
        await expect(missing.remove(root, source, survivor, expected)).rejects.toThrow();
        expect(await fs.readFile(source, 'utf8')).toBe(content);
      } finally {
        missing.close();
      }
    });
  },
);
