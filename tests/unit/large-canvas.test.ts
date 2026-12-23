import { describe, expect, it } from 'vitest';
import { createProject, readMany } from '../../app/electron/filesystem';
import { buildClassificationDraft } from '../../app/src/domain/drafts';
import {
  importEntries,
  moveConflict,
  moveNodes,
  moveToNewFolder,
  withDescendants,
  workspace,
} from '../../app/src/domain/workspace';
import type { ImportEntry } from '../../app/src/domain/types';

// The page freezes while these run, so a full 下载 folder has to stay well under a second each.
// They used to take 5 to 15 seconds; the limit is loose enough for a slow, busy machine.
const LIMIT = 2500;
const FILES = 4500;
const TYPES = ['png', 'pdf', 'docx', 'zip', 'mp3', 'unknown'];
const entries: ImportEntry[] = Array.from({ length: FILES }, (_, i) => {
  const name = `文件 ${i}.${TYPES[i % TYPES.length]}`;
  return {
    parentSourceId: null,
    entry: { id: `f${i}`, name, path: `C:\\下载\\${name}`, kind: 'file', size: i, mtimeMs: i + 1 },
  };
});
function timed<T>(task: () => T): T {
  const start = performance.now();
  const result = task();
  expect(performance.now() - start).toBeLessThan(LIMIT);
  return result;
}
const state = importEntries(workspace(createProject('C:\\下载')), entries, null);
const ids = Object.keys(state.project.nodes);
const overlaps = (list: { x: number; y: number }[]) => {
  const seen = new Set(list.map((n) => `${n.x},${n.y}`));
  return list.length - seen.size;
};

describe(`a canvas with ${FILES} files`, () => {
  it('imports them without two cards in one place', () => {
    const next = timed(() =>
      importEntries(workspace(createProject('C:\\下载')), entries, null, { x: 100, y: 100 }),
    );
    expect(overlaps(Object.values(next.project.nodes))).toBe(0);
  });
  it('moves all of them into a folder and says beforehand that it can', () => {
    const withFolder = moveToNewFolder(state, [ids[0]], '资料', null, 'folder');
    const rest = ids.slice(1);
    expect(timed(() => moveConflict(withFolder.project.nodes, rest, 'folder'))).toBeNull();
    const moved = timed(() => moveNodes(withFolder, rest, 'folder')).project.nodes;
    const inside = Object.values(moved).filter((n) => n.parentId === 'folder');
    expect(inside).toHaveLength(FILES);
    expect(overlaps(inside)).toBe(0);
    expect(timed(() => withDescendants(moved, ['folder'])).size).toBe(FILES + 1);
  });
  it('drafts a classification', () => {
    const draft = timed(() => buildClassificationDraft(state, null, 'type', { mergeSmall: true }));
    expect(draft.issues).toEqual([]);
    expect(draft.rows).toHaveLength(FILES);
  });
});

describe('reading many files at once', () => {
  it('keeps the order, limits how many run together and reports the first failure', async () => {
    let running = 0;
    let most = 0;
    const task = async (n: number) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, n % 3));
      running--;
      if (n === 90 || n === 91) throw new Error(`第 ${n} 项`);
      return n * 2;
    };
    const list = Array.from({ length: 80 }, (_, i) => i);
    expect(await readMany(list, task)).toEqual(list.map((n) => n * 2));
    expect(most).toBeLessThanOrEqual(16);
    expect(await readMany([], task)).toEqual([]);
    await expect(readMany([1, 90, 91], task)).rejects.toThrow('第 90 项');
  });
});
