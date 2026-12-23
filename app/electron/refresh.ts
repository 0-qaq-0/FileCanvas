import { randomUUID } from 'node:crypto';
import {
  importSummary,
  listDirectory,
  readEntry,
  readMany,
  skippedKind,
  validateAuthorized,
} from './filesystem';
import {
  MAX_NODES,
  importEntries,
  validateProject,
  withDescendants,
  workspace,
} from '../src/domain/workspace';
import type { CanvasNode, ImportEntry, NodeMap, Project, RefreshReview } from '../src/domain/types';

// Puts `next` in place of a folder whose id changes, taking what is inside along.
function replaceNode(
  nodes: NodeMap,
  id: string,
  next: CanvasNode,
  renamed: Map<string, string>,
): void {
  delete nodes[id];
  nodes[next.id] = next;
  for (const node of Object.values(nodes)) if (node.parentId === id) node.parentId = next.id;
  renamed.set(id, next.id);
}

export async function prepareRefresh(root: string, project: Project): Promise<RefreshReview> {
  validateAuthorized(project, root);
  const candidate = structuredClone(project),
    changes: RefreshReview['changes'] = [];
  const missing = new Set<string>();
  const planned = Object.values(candidate.nodes).filter((node) => node.source);
  const found = await readMany(planned, (node) =>
    readEntry(root, node.source!.path).catch((error: unknown) => ({ error })),
  );
  for (const [index, node] of planned.entries()) {
    if (!node.source) continue;
    try {
      const current = found[index];
      if ('error' in current) throw current.error;
      if (current.kind !== node.kind) throw new Error('文件类型已改变');
      // A folder's own time changes whenever something inside it does, which says nothing new.
      const edited =
        node.kind === 'file' &&
        (current.size !== node.source.size || Math.abs(current.mtimeMs - node.source.mtimeMs) > 1);
      if (edited || current.name !== node.source.name)
        changes.push({ kind: 'modified', path: current.path, name: node.name });
      if (node.name === node.source.name) node.name = current.name;
      node.source = current;
    } catch (e) {
      if (
        (e as NodeJS.ErrnoException).code !== 'ENOENT' &&
        (e as Error).message !== '文件类型已改变'
      )
        throw e;
      missing.add(node.id);
    }
  }
  const renamed = new Map<string, string>();
  // Folders on the way to a file that still exists. When such a folder was deleted outside, the
  // file was only planned to go there: the folder becomes one the plan will create again, instead
  // of taking the file and the user's arrangement down with it.
  const needed = new Set<string>();
  for (const node of Object.values(candidate.nodes))
    if (node.source && !missing.has(node.id))
      for (let up = node.parentId; up && !needed.has(up); up = candidate.nodes[up].parentId)
        needed.add(up);
  for (const id of withDescendants(candidate.nodes, missing)) {
    const node = candidate.nodes[id];
    if (needed.has(id)) {
      if (!missing.has(id)) continue;
      changes.push({ kind: 'recreate', path: node.source!.path, name: node.name });
      replaceNode(candidate.nodes, id, { ...node, id: randomUUID(), source: null }, renamed);
    } else if (!node.source || missing.has(id)) {
      changes.push({ kind: 'missing', path: node.source?.path ?? node.name, name: node.name });
      delete candidate.nodes[id];
    }
  }
  const roots = await listDirectory(root, root, { cap: true });
  // Windows' own files (desktop.ini) sit in almost every folder and are never organized, so
  // listing them on every refresh would only look like a problem.
  const blocked = roots.filter((e) => e.blocked && skippedKind(e.name) !== 'system');
  const known = new Set(Object.keys(candidate.nodes));
  const summary = await importSummary(
    root,
    roots.filter((e) => !e.blocked).map((e) => e.path),
    { room: MAX_NODES - known.size, known },
  );
  // Items the user took off the canvas stay off, along with what is inside them.
  const left = new Set(project.view?.removedIds ?? []);
  const entries: ImportEntry[] = [];
  // What the plan already has at each place, so a new item never clashes with it by name.
  const placeOf = (parentId: string | null, name: string) =>
    `${parentId ?? ''}\0${name.toLowerCase()}`;
  const index = () =>
    new Map(Object.values(candidate.nodes).map((n) => [placeOf(n.parentId, n.name), n]));
  let taken = index();
  const clashing = new Set<string>();
  const clashes: RefreshReview['skipped'] = [];
  for (const item of summary.entries) {
    if (
      !candidate.nodes[item.entry.id] &&
      (left.has(item.entry.id) || (item.parentSourceId && left.has(item.parentSourceId)))
    ) {
      left.add(item.entry.id);
      continue;
    }
    const { entry, parentSourceId } = item;
    if (parentSourceId && clashing.has(parentSourceId)) {
      clashing.add(entry.id);
      continue;
    }
    if (!candidate.nodes[entry.id]) {
      const place = placeOf(parentSourceId, entry.name);
      const other = taken.get(place);
      if (other && !other.source && entry.kind === 'folder') {
        // The folder the plan was going to create now exists: it is the same folder.
        const real: CanvasNode = { ...other, id: entry.id, name: entry.name, source: entry };
        replaceNode(candidate.nodes, other.id, real, renamed);
        changes.push({ kind: 'new', path: entry.path, name: entry.name });
        taken = index();
        continue;
      }
      if (other) {
        clashing.add(entry.id);
        clashes.push({
          path: entry.path,
          name: entry.name,
          reason: '画布的这个位置已经安排了同名条目。给其中一个改名后，再刷新一次。',
        });
        continue;
      }
      taken.set(place, { ...entry, parentId: parentSourceId, source: entry, x: 0, y: 0 });
    }
    entries.push(item);
  }
  for (const { entry } of entries)
    if (!candidate.nodes[entry.id])
      changes.push({ kind: 'new', path: entry.path, name: entry.name });
  if (candidate.view && renamed.size) {
    const current = (id: string) => renamed.get(id) ?? id;
    const { parentId, expandedIds } = candidate.view;
    if (parentId) candidate.view.parentId = current(parentId);
    if (expandedIds) candidate.view.expandedIds = expandedIds.map(current);
  }
  const refreshed = importEntries(workspace(candidate), entries, null).project;
  validateProject(refreshed);
  return {
    project: { ...refreshed, updatedAt: new Date().toISOString() },
    changes,
    skipped: [
      ...clashes,
      ...blocked.map((e) => ({ path: e.path, name: e.name, reason: e.blocked! })),
      ...(summary.limited
        ? [
            {
              path: root,
              name: '部分文件夹的内容',
              reason: `项目最多容纳 ${MAX_NODES} 个条目，内容较多的文件夹没有完整加入，这些文件夹暂时不能整体移动。`,
            },
          ]
        : []),
    ],
  };
}
