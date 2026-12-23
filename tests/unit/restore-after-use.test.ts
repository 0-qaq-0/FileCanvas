import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DiskOperations } from '../../app/electron/disk-operations';
import { createProject, importPaths } from '../../app/electron/filesystem';
import { importEntries, moveToNewFolder, workspace } from '../../app/src/domain/workspace';
import type { Project } from '../../app/src/domain/types';

// People keep working after organizing. Whatever they did to the files since, restoring either
// works or is refused with nothing changed; it never leaves the folder stuck in recovery.
let base: string, root: string, disk: DiskOperations, project: Project;
const at = (...parts: string[]) => path.join(root, ...parts);
const read = (...parts: string[]) => fs.readFile(at(...parts), 'utf8');
const exists = (...parts: string[]) =>
  fs.stat(at(...parts)).then(
    () => true,
    () => false,
  );
beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'filecanvas-restore-')));
  root = path.join(base, '下载');
  await fs.mkdir(root);
  for (const name of ['方案.md', '说明.txt', '留下.txt']) await fs.writeFile(at(name), name);
  const state = importEntries(
    workspace(createProject(root)),
    await importPaths(
      root,
      ['方案.md', '说明.txt', '留下.txt'].map((name) => at(name)),
    ),
    null,
  );
  const moving = Object.values(state.project.nodes).filter((n) => n.name !== '留下.txt');
  disk = new DiskOperations(path.join(base, '记录'));
  const planned = moveToNewFolder(
    state,
    moving.map((n) => n.id),
    '资料',
    null,
  ).project;
  project = (await disk.apply(root, planned)).project;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(base, { recursive: true, force: true });
});
const names = (p: Project) =>
  Object.values(p.nodes)
    .map((n) => n.name)
    .sort();
async function expectClean() {
  expect((await disk.status(root, project.id))?.status).toBe('undone');
  expect((await fs.readdir(root)).filter((name) => name.startsWith('.filecanvas'))).toEqual([]);
}

describe('restoring after the files were used', () => {
  it('says nothing special when nothing changed', async () => {
    await disk.undo(root, project.id);
    expect(await disk.restoreNotice(root, project.id)).toBeNull();
    await expectClean();
  });
  it('brings back a file edited in place with its latest content', async () => {
    await fs.writeFile(at('资料', '方案.md'), '整理后继续写的内容');
    const restored = await disk.undo(root, project.id);
    expect(await read('方案.md')).toBe('整理后继续写的内容');
    expect(await read('说明.txt')).toBe('说明.txt');
    expect(await exists('资料')).toBe(false);
    expect(names(restored)).toEqual(['方案.md', '留下.txt', '说明.txt'].sort());
    expect(await disk.restoreNotice(root, project.id)).toContain('1 个文件在整理后修改过');
    await expectClean();
  });
  it('brings back a file saved by replacing it, as Office does', async () => {
    await fs.writeFile(at('资料', '新.tmp'), '另存的新版本');
    await fs.rename(at('资料', '新.tmp'), at('资料', '方案.md'));
    await disk.undo(root, project.id);
    expect(await read('方案.md')).toBe('另存的新版本');
    await expectClean();
  });
  it('restores the rest when a moved file was deleted, and names it', async () => {
    await fs.rm(at('资料', '方案.md'));
    const restored = await disk.undo(root, project.id);
    expect(await read('说明.txt')).toBe('说明.txt');
    expect(names(restored)).toEqual(['留下.txt', '说明.txt'].sort());
    expect(await disk.restoreNotice(root, project.id)).toContain('“方案.md”');
    await expectClean();
  });
  it('leaves a moved file that was renamed since where it is', async () => {
    await fs.rename(at('资料', '方案.md'), at('资料', '方案-定稿.md'));
    await disk.undo(root, project.id);
    expect(await read('资料', '方案-定稿.md')).toBe('方案.md');
    expect(await read('说明.txt')).toBe('说明.txt');
    await expectClean();
  });
  it('accepts a file the user already put back by hand', async () => {
    await fs.rename(at('资料', '方案.md'), at('方案.md'));
    await disk.undo(root, project.id);
    expect(await read('方案.md')).toBe('方案.md');
    expect(await disk.restoreNotice(root, project.id)).toBeNull();
    await expectClean();
  });
  it('does not mind that another file on the canvas was deleted', async () => {
    await fs.rm(at('留下.txt'));
    const restored = await disk.undo(root, project.id);
    expect(names(restored)).toEqual(['方案.md', '说明.txt'].sort());
    await expectClean();
  });
  it('refuses to overwrite a file now at the original place, changes nothing, and works later', async () => {
    await fs.writeFile(at('方案.md'), '后来下载的同名文件');
    await expect(disk.undo(root, project.id)).rejects.toThrow('方案.md');
    const status = await disk.status(root, project.id);
    expect(status).toMatchObject({ status: 'applied', needsRecovery: false, canUndo: true });
    expect(await read('方案.md')).toBe('后来下载的同名文件');
    expect(await read('资料', '方案.md')).toBe('方案.md');
    expect((await fs.readdir(root)).some((name) => name.startsWith('.filecanvas'))).toBe(false);
    await fs.rename(at('方案.md'), at('方案-新.md'));
    await disk.undo(root, project.id);
    expect(await read('方案.md')).toBe('方案.md');
    expect(await read('方案-新.md')).toBe('后来下载的同名文件');
    await expectClean();
  });
  it('keeps the operation as it is when none of its files can be found', async () => {
    await fs.rename(at('资料'), at('改名后的资料'));
    await expect(disk.undo(root, project.id)).rejects.toThrow('没有可以恢复的');
    expect((await disk.status(root, project.id))?.needsRecovery).toBe(false);
    expect(await read('改名后的资料', '方案.md')).toBe('方案.md');
  });
  it('finishes a restore that was interrupted and then had a file edited', async () => {
    const original = fs.link.bind(fs);
    const spy = vi.spyOn(fs, 'link').mockImplementation(async (source, target) => {
      if (spy.mock.calls.length === 2) throw Object.assign(new Error('x'), { code: 'EIO' });
      return original(source, target);
    });
    await expect(disk.undo(root, project.id)).rejects.toThrow('恢复未完成');
    spy.mockRestore();
    expect((await disk.status(root, project.id))?.needsRecovery).toBe(true);
    // Records left stuck like this by 0.6.0 recover the same way.
    await fs.writeFile(at('资料', '方案.md'), '中断后又改了');
    await fs.writeFile(at('资料', '说明.txt'), '这个也改了');
    await disk.undo(root, project.id);
    expect(await read('方案.md')).toBe('中断后又改了');
    expect(await read('说明.txt')).toBe('这个也改了');
    await expectClean();
  });
});
