import { describe, expect, it } from 'vitest';
import { createProject } from '../../app/electron/filesystem';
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
