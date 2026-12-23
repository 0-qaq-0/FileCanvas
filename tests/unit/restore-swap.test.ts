import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DiskOperations } from '../../app/electron/disk-operations';
import { createProject, importPaths } from '../../app/electron/filesystem';
import { importEntries, workspace } from '../../app/src/domain/workspace';
import type { Project } from '../../app/src/domain/types';

// Files can take each other's names in one operation, so the original place of one is where
// another one now is. That is not "another file in the way".
let base: string, root: string, disk: DiskOperations, project: Project;
const at = (name: string) => path.join(root, name);
const content = async () =>
  Object.fromEntries(
    await Promise.all(
      (await fs.readdir(root)).sort().map(async (n) => [n, await fs.readFile(at(n), 'utf8')]),
    ),
  );
async function rename(names: Record<string, string>) {
  for (const name of Object.keys(names)) await fs.writeFile(at(name), `原 ${name}`);
  const { project: before } = importEntries(
    workspace(createProject(root)),
    await importPaths(root, Object.keys(names).map(at)),
    null,
  );
  const nodes = Object.fromEntries(
    Object.values(before.nodes).map((n) => [n.id, { ...n, name: names[n.name] }]),
  );
  project = (await disk.apply(root, { ...before, nodes })).project;
}
beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'filecanvas-swap-')));
  root = path.join(base, '下载');
  await fs.mkdir(root);
  disk = new DiskOperations(path.join(base, '记录'));
});
afterEach(() => fs.rm(base, { recursive: true, force: true }));

describe('planning files that take each other’s places', () => {
  it('still refuses a place whose file stays', async () => {
    await fs.writeFile(at('c.txt'), '不在画布上');
    await expect(rename({ 'a.txt': 'b.txt', 'b.txt': 'c.txt' })).rejects.toThrow('请处理预览问题');
    expect(await content()).toMatchObject({ 'a.txt': '原 a.txt', 'c.txt': '不在画布上' });
  });
  it('renumbers many files at once, back and forth', async () => {
    const name = (n: number) => `${String(n).padStart(3, '0')}.txt`;
    const shifted = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [name(i), name(i + 1)]),
    );
    await rename(shifted);
    expect(await fs.readFile(at('060.txt'), 'utf8')).toBe('原 059.txt');
    expect(Object.values(project.nodes).every((n) => n.source?.name === n.name)).toBe(true);
    await disk.undo(root, project.id);
    expect(Object.entries(await content()).every(([n, text]) => text === `原 ${n}`)).toBe(true);
  });
});
describe('restoring files that took each other’s places', () => {
  it('restores two swapped names', async () => {
    await rename({ 'a.txt': 'b.txt', 'b.txt': 'a.txt' });
    expect(await content()).toEqual({ 'a.txt': '原 b.txt', 'b.txt': '原 a.txt' });
    await disk.undo(root, project.id);
    expect(await content()).toEqual({ 'a.txt': '原 a.txt', 'b.txt': '原 b.txt' });
  });
  it('restores a chain of names', async () => {
    await rename({ 'a.txt': 'b.txt', 'b.txt': 'c.txt' });
    await disk.undo(root, project.id);
    expect(await content()).toEqual({ 'a.txt': '原 a.txt', 'b.txt': '原 b.txt' });
  });
  it('keeps the edits of a swapped file', async () => {
    await rename({ 'a.txt': 'b.txt', 'b.txt': 'a.txt' });
    await fs.writeFile(at('b.txt'), '改过的 a');
    await disk.undo(root, project.id);
    expect(await content()).toEqual({ 'a.txt': '改过的 a', 'b.txt': '原 b.txt' });
  });
  it('keeps a swapped file that was saved by replacing it', async () => {
    await rename({ 'a.txt': 'b.txt', 'b.txt': 'a.txt' });
    await fs.writeFile(at('新.tmp'), '另存的 a');
    await fs.rename(at('新.tmp'), at('b.txt'));
    await disk.undo(root, project.id);
    expect(await content()).toEqual({ 'a.txt': '另存的 a', 'b.txt': '原 b.txt' });
  });
  it('restores the other one when one of a swapped pair was deleted', async () => {
    await rename({ 'a.txt': 'b.txt', 'b.txt': 'a.txt' });
    await fs.rm(at('b.txt'));
    await disk.undo(root, project.id);
    expect(await content()).toEqual({ 'b.txt': '原 b.txt' });
  });
  it('restores the end of a chain whose start was deleted', async () => {
    await rename({ 'a.txt': 'b.txt', 'b.txt': 'c.txt' });
    await fs.rm(at('b.txt'));
    await disk.undo(root, project.id);
    expect(await content()).toEqual({ 'b.txt': '原 b.txt' });
  });
  it('still refuses when a stranger took the place, and changes nothing', async () => {
    await rename({ 'a.txt': 'b.txt', 'b.txt': 'c.txt' });
    await fs.writeFile(at('a.txt'), '后来的文件');
    const before = await content();
    await expect(disk.undo(root, project.id)).rejects.toThrow('a.txt');
    expect(await content()).toEqual(before);
    expect((await disk.status(root, project.id))?.status).toBe('applied');
  });
});
