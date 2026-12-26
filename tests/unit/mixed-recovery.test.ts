import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DiskOperations } from '../../app/electron/disk-operations';
import type { GuardedRemoval } from '../../app/electron/guarded-removal';
import { createProject, importPaths } from '../../app/electron/filesystem';
import { workspace, importEntries, moveNodes } from '../../app/src/domain/workspace';
import type { Project } from '../../app/src/domain/types';

// Real temp-directory operations with an in-memory guard rejection. This models
// a directory becoming unsupported; it is not a real NTFS case-sensitive fixture.
describe('mixed supported and rejected directory recovery', () => {
  let base: string, root: string, records: string, project: Project, disk: DiskOperations;
  let first: string, second: string, blocked: string | undefined;
  let failAfterFirst: boolean;
  let removed: string[];
  const guard: GuardedRemoval = {
    async ready() {},
    async checkDirectory(_root, directory) {
      if (blocked && (directory === blocked || directory.startsWith(blocked + path.sep)))
        throw new Error('simulated unsupported ancestor');
    },
    async remove(_root, filename) {
      await guard.checkDirectory(root, path.dirname(filename));
      await fs.unlink(filename);
      removed.push(filename);
      if (failAfterFirst && filename === first) blocked = path.dirname(second);
    },
    close() {},
  };
  beforeEach(async () => {
    base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mixed-filecanvas-')));
    root = path.join(base, 'root');
    records = path.join(base, 'records');
    for (const folder of ['A', 'B', 'destination'])
      await fs.mkdir(path.join(root, folder), { recursive: true });
    const a = path.join(root, 'A', 'one.txt'),
      b = path.join(root, 'B', 'two.txt');
    await fs.writeFile(a, 'first fixture');
    await fs.writeFile(b, 'second fixture');
    const state = importEntries(
      workspace(createProject(root)),
      await importPaths(
        root,
        ['A', 'B', 'destination'].map((n) => path.join(root, n)),
      ),
      null,
    );
    const nodes = Object.values(state.project.nodes);
    const ids = nodes.filter((n) => n.kind === 'file').map((n) => n.id);
    project = moveNodes(state, ids, nodes.find((n) => n.name === 'destination')!.id).project;
    disk = new DiskOperations(records, undefined, guard);
    blocked = undefined;
    removed = [];
    failAfterFirst = false;
    const initial = await disk.preview(root, project);
    const moves = initial.changes.filter(
      (c) => c.kind !== 'unchanged' && c.source && (c.source === a || c.source === b),
    );
    expect(moves).toHaveLength(2);
    first = moves[0].source!;
    second = moves[1].source!;
  });
  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  it('refuses a mixed-directory preview before any project source is removed', async () => {
    blocked = path.dirname(second);
    const preview = await disk.preview(root, project);
    expect(preview.issues).toBeGreaterThan(0);
    expect(preview.planId).toBeUndefined();
    expect(
      preview.changes.some((c) =>
        c.issues.some((x) => x.includes('simulated unsupported ancestor')),
      ),
    ).toBe(true);
    expect(await fs.readFile(first, 'utf8')).toContain('fixture');
    expect(await fs.readFile(second, 'utf8')).toContain('fixture');
    expect(removed).toEqual([]);
  });

  it('rechecks all affected directories before applying a previously confirmed plan', async () => {
    const preview = await disk.preview(root, project);
    expect(preview.issues).toBe(0);
    blocked = path.dirname(second);
    await expect(disk.apply(root, project, preview.planId)).rejects.toThrow(
      'simulated unsupported ancestor',
    );
    expect(removed).toEqual([]);
    expect(await fs.readdir(root)).toEqual(['A', 'B', 'destination']);
    expect(await fs.readFile(first, 'utf8')).toContain('fixture');
    expect(await fs.readFile(second, 'utf8')).toContain('fixture');
  });

  it('restores the safe earlier source independently and keeps the recovery journal if a later directory becomes refused mid-operation', async () => {
    const beforeFirst = await fs.readFile(first, 'utf8');
    const beforeSecond = await fs.readFile(second, 'utf8');
    const preview = await disk.preview(root, project);
    failAfterFirst = true;
    await expect(disk.apply(root, project, preview.planId)).rejects.toThrow('补回 1 项');
    expect(removed).toContain(first);
    expect(removed).not.toContain(second);
    expect(await fs.readFile(first, 'utf8')).toBe(beforeFirst);
    expect(await fs.readFile(second, 'utf8')).toBe(beforeSecond);
    const journalFile = path.join(records, project.id + '.json');
    const journal = JSON.parse(await fs.readFile(journalFile, 'utf8'));
    expect(journal.status).toBe('needs-attention');
    expect(journal.recoveryNotes).toContainEqual({ source: first, state: 'restored' });
    expect(journal.recoveryNotes).toContainEqual({ source: second, state: 'present' });
    for (const move of journal.moves)
      expect(await fs.readFile(move.stage, 'utf8')).toContain('fixture');
    await expect(disk.undo(root, project.id)).rejects.toThrow('已确认原位置文件 2/2');
    expect(await fs.readFile(first, 'utf8')).toBe(beforeFirst);
    expect(await fs.readFile(second, 'utf8')).toBe(beforeSecond);
    blocked = undefined;
    failAfterFirst = false;
    await disk.undo(root, project.id);
    expect(await fs.readdir(root)).toEqual(['A', 'B', 'destination']);
    expect(await fs.readFile(first, 'utf8')).toBe(beforeFirst);
    expect(await fs.readFile(second, 'utf8')).toBe(beforeSecond);
  });
});
