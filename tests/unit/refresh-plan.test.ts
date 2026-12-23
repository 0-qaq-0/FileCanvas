import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DiskOperations } from '../../app/electron/disk-operations';
import { createProject, importPaths } from '../../app/electron/filesystem';
import { prepareRefresh } from '../../app/electron/refresh';
import { ProjectStorage } from '../../app/electron/storage';
import {
  importEntries,
  moveNodes,
  moveToNewFolder,
  renameNode,
  workspace,
} from '../../app/src/domain/workspace';
import type { Project, Workspace } from '../../app/src/domain/types';

// Refreshing takes in what changed outside without costing the user the plan made so far.
let base: string, root: string, state: Workspace;
beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'filecanvas-refresh-')));
  root = path.join(base, '下载');
  await fs.mkdir(path.join(root, '资料'), { recursive: true });
  for (const name of ['甲.txt', '乙.txt']) await fs.writeFile(path.join(root, name), name);
  await fs.writeFile(path.join(root, '资料', '旧.txt'), '旧');
  state = importEntries(
    workspace(createProject(root)),
    await importPaths(
      root,
      ['甲.txt', '乙.txt', '资料'].map((name) => path.join(root, name)),
    ),
    null,
  );
});
afterEach(() => fs.rm(base, { recursive: true, force: true }));
const find = (project: Project, name: string) =>
  Object.values(project.nodes).find((n) => n.name === name)!;
const ids = (...names: string[]) => names.map((name) => find(state.project, name).id);
const kinds = (changes: { kind: string; name: string }[]) =>
  changes.map((c) => `${c.kind} ${c.name}`).sort();

it('keeps files planned into a folder that was deleted outside', async () => {
  const planned = moveNodes(state, ids('甲.txt', '乙.txt'), ids('资料')[0]).project;
  await fs.rm(path.join(root, '资料'), { recursive: true });
  const review = await prepareRefresh(root, planned);
  expect(kinds(review.changes)).toEqual(['missing 旧.txt', 'recreate 资料']);
  const folder = find(review.project, '资料');
  expect(folder.source).toBeNull();
  expect(find(review.project, '甲.txt').parentId).toBe(folder.id);
  const disk = new DiskOperations(path.join(base, '记录'));
  await disk.apply(root, review.project);
  expect((await fs.readdir(path.join(root, '资料'))).sort()).toEqual(['乙.txt', '甲.txt'].sort());
});
it('recognizes a planned folder that has been created outside', async () => {
  const planned = moveToNewFolder(state, ids('甲.txt'), '图片', null).project;
  await fs.mkdir(path.join(root, '图片'));
  await fs.writeFile(path.join(root, '图片', '新.png'), '新');
  const review = await prepareRefresh(root, planned);
  expect(kinds(review.changes)).toEqual(['new 图片', 'new 新.png'].sort());
  const folder = find(review.project, '图片');
  expect(folder.source?.path).toBe(path.join(root, '图片'));
  expect(find(review.project, '甲.txt').parentId).toBe(folder.id);
  expect(find(review.project, '新.png').parentId).toBe(folder.id);
  const disk = new DiskOperations(path.join(base, '记录'));
  expect((await disk.preview(root, review.project)).issues).toBe(0);
});
it('leaves out a new file whose name the plan already uses, and says so', async () => {
  const planned = renameNode(state, ids('甲.txt')[0], '丙.txt').project;
  await fs.writeFile(path.join(root, '丙.txt'), '后来的');
  await fs.writeFile(path.join(root, '丁.txt'), '也是后来的');
  const review = await prepareRefresh(root, planned);
  expect(kinds(review.changes)).toEqual(['new 丁.txt']);
  expect(review.skipped).toMatchObject([
    { name: '丙.txt', reason: expect.stringContaining('同名') },
  ]);
  expect(find(review.project, '丙.txt').source?.name).toBe('甲.txt');
});
it('reads back records as large as a full project with long paths makes them', async () => {
  const pad = async (filename: string, megabytes: number) =>
    fs.appendFile(filename, ' '.repeat(megabytes * 1024 * 1024));
  const storage = new ProjectStorage(path.join(base, '项目'));
  await pad(await storage.save(state.project), 14);
  expect((await storage.load(state.project.id)).id).toBe(state.project.id);
  const records = path.join(base, '记录');
  const disk = new DiskOperations(records);
  await disk.apply(root, moveNodes(state, ids('甲.txt'), ids('资料')[0]).project);
  await pad(path.join(records, `${state.project.id}.json`), 40);
  await disk.undo(root, state.project.id);
  expect(await fs.readFile(path.join(root, '甲.txt'), 'utf8')).toBe('甲.txt');
});
