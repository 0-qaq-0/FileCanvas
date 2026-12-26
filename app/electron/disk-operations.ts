import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  checkPath,
  generatePreview,
  noLinks,
  readableError,
  validateAuthorized,
  inside,
} from './filesystem';
import {
  digest,
  hashFile,
  identity,
  inventoryDigest,
  originalProject,
  rebase,
  retryTransient,
  scopedInventory,
  statOrNull,
  writeAtomic,
} from './operation-plan';
import type { Fingerprint, Inventory } from './operation-plan';
import { unavailableRemoval, type GuardedRemoval } from './guarded-removal';
import { remapCanvasGroups } from '../src/domain/workspace';
import type {
  CanvasGroup,
  Project,
  Preview,
  OperationStatus,
  OperationProgress,
} from '../src/domain/types';

interface FileMove {
  source: string;
  target: string;
  stage: string;
  sha256: string;
  identity: string;
  // Recorded since 0.4.1. With them, size + mtime + file identity prove a file is
  // unchanged during an operation; journals without them fall back to hashing.
  size?: string;
  modified?: string;
}
interface Journal {
  version: 2;
  id: string;
  root: string;
  // New records bind the authorized directory itself, not just individual paths.
  rootIdentity?: string;
  projectId: string;
  status:
    | 'prepared'
    | 'applying'
    | 'applied'
    | 'restoring'
    | 'rolled-back'
    | 'needs-attention'
    | 'undone';
  before: Project;
  planned: Project;
  committed?: Project;
  acknowledged: boolean;
  moves: FileMove[];
  createdDirectories: string[];
  removedDirectories: string[];
  baseline: Inventory;
  staging: string;
  createdAt: string;
  error?: string;
  recoveryNotes?: Array<{
    source: string;
    state: 'present' | 'restored' | 'blocked';
    reason?: string;
  }>;
}
interface Prepared {
  id: string;
  projectDigest: string;
  rootIdentity: string;
  // Fingerprints of only the paths this plan reads or writes, not of the whole root.
  scope: string[];
  baseline: Inventory;
  hashes: Record<string, string>;
}
const recoverable = ['prepared', 'applying', 'restoring', 'needs-attention'];
const byDepth = (a: string, b: string) => a.split(path.sep).length - b.split(path.sep).length;
const lower = (p: string) => p.toLowerCase();
const FOLDER: Fingerprint = { kind: 'folder', identity: '', size: '', modified: '' };
// How many finished operations stay under history/ for troubleshooting.
const HISTORY_KEPT = 20;

function ancestors(root: string, filename: string): string[] {
  const output: string[] = [];
  for (let d = path.dirname(filename); d !== root && inside(root, d); d = path.dirname(d))
    output.push(d);
  return output;
}
// Every path whose state a plan depends on. Baseline, recheck and verification
// all use this one definition so they always compare the same set of paths.
function scopeOf(
  root: string,
  parts: { moves: { source: string; target: string }[]; created: string[]; removed: string[] },
): string[] {
  const scope = new Set<string>();
  for (const m of parts.moves) {
    scope.add(m.source);
    scope.add(m.target);
    for (const a of ancestors(root, m.source)) scope.add(a);
  }
  for (const d of [...parts.created, ...parts.removed]) scope.add(d);
  return [...scope];
}
function planParts(root: string, project: Project, preview: Preview) {
  // Canvas files that change place, plus the system files travelling with a moved folder.
  const files = [
    ...preview.changes
      .filter((c) => c.source && project.nodes[c.id].kind === 'file' && c.kind !== 'unchanged')
      .map((c) => ({ source: c.source!, target: c.target })),
    ...(preview.companions ?? []),
  ];
  const removedDirectories = preview.changes
    .filter((c) => c.source && project.nodes[c.id].kind === 'folder' && c.kind !== 'unchanged')
    .map((c) => c.source!);
  const desiredDirs = new Set(
    preview.changes.filter((c) => project.nodes[c.id].kind === 'folder').map((c) => c.target),
  );
  for (const c of preview.changes) {
    let d = path.dirname(c.target);
    while (d !== root) {
      desiredDirs.add(d);
      d = path.dirname(d);
    }
  }
  return { files, removedDirectories, desiredDirs };
}

export class DiskOperations {
  private running = false;
  private prepared: Prepared | null = null;
  private linkVerified = new Set<string>();
  constructor(
    private directory: string,
    private progress: (p: OperationProgress) => void = () => {},
    private removal: GuardedRemoval = unavailableRemoval,
  ) {}
  dispose() {
    this.removal.close();
  }
  isBusy() {
    return this.running;
  }
  private filename(projectId: string) {
    if (!/^[a-zA-Z0-9-]{1,100}$/.test(projectId)) throw new Error('项目 ID 无效。');
    return path.join(this.directory, `${projectId}.json`);
  }
  private async save(j: Journal) {
    await fs.mkdir(this.directory, { recursive: true });
    await noLinks(this.directory, this.directory);
    await writeAtomic(this.filename(j.projectId), j);
  }
  private async load(root: string, projectId: string): Promise<Journal | null> {
    const filename = this.filename(projectId);
    await noLinks(this.directory, filename);
    let raw: any;
    try {
      if ((await fs.stat(filename)).size > 32 * 1024 * 1024) throw new Error('整理记录过大。');
      raw = JSON.parse(await fs.readFile(filename, 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      // Unreadable as a record, so nothing can be recovered from it. Kept under another name
      // rather than leaving the project impossible to open.
      if (e instanceof SyntaxError) {
        await fs.rename(filename, `${filename}.damaged-${Date.now()}`).catch(() => {});
        return null;
      }
      throw e;
    }
    if (raw.root !== root || raw.projectId !== projectId)
      throw new Error('整理记录与当前项目不一致。');
    validateAuthorized(raw.before, root);
    if (raw.version === undefined) return this.migrateLegacy(raw, filename);
    if (raw.version !== 2)
      throw new Error('整理记录来自不支持的版本，请保留文件并使用对应版本恢复。');
    validateAuthorized(raw.planned, root);
    if (
      raw.rootIdentity !== undefined &&
      (typeof raw.rootIdentity !== 'string' || !/^\d+:\d+$/.test(raw.rootIdentity))
    )
      throw new Error('授权根目录恢复记录无效。');
    if (
      !/^[a-zA-Z0-9-]{1,100}$/.test(raw.id) ||
      raw.staging !== path.join(root, `.filecanvas-operation-${raw.id}`)
    )
      throw new Error('恢复区路径无效。');
    if (
      ![
        'prepared',
        'applying',
        'applied',
        'restoring',
        'rolled-back',
        'needs-attention',
        'undone',
      ].includes(raw.status)
    )
      throw new Error('整理记录状态无效。');
    for (const m of raw.moves) {
      checkPath(root, m.source);
      checkPath(root, m.target);
      checkPath(root, m.stage);
      if (
        path.dirname(m.stage) !== raw.staging ||
        !/^[a-f0-9]{64}$/.test(m.sha256) ||
        typeof m.identity !== 'string'
      )
        throw new Error('文件恢复记录无效。');
    }
    for (const d of [
      ...raw.createdDirectories,
      ...raw.removedDirectories,
      ...Object.keys(raw.baseline),
    ])
      checkPath(root, d);
    return raw as Journal;
  }
  private async migrateLegacy(raw: any, filename: string): Promise<Journal> {
    if (!/^[a-zA-Z0-9-]{1,100}$/.test(raw.id)) throw new Error('旧记录 ID 无效。');
    const staging = path.join(raw.root, `.filecanvas-operation-${raw.id}`);
    const baseline = await scopedInventory(
      raw.root,
      scopeOf(raw.root, {
        moves: raw.moves.map((m: { source: string; target: string }) => ({
          source: m.source,
          target: m.target,
        })),
        created: raw.directories,
        removed: [],
      }),
    );
    const moves: FileMove[] = [];
    for (const [index, m] of raw.moves.entries()) {
      checkPath(raw.root, m.source);
      checkPath(raw.root, m.target);
      await noLinks(raw.root, m.source);
      await noLinks(raw.root, m.target);
      const a = await statOrNull(m.source),
        b = await statOrNull(m.target),
        s = a ?? b;
      if (
        !s?.isFile() ||
        (a && b && identity(a) !== identity(b)) ||
        (await hashFile(a ? m.source : m.target)) !== m.sha256
      )
        throw new Error('旧记录中的文件发生变化，已保留记录，请先核对文件。');
      moves.push({
        source: m.source,
        target: m.target,
        sha256: m.sha256,
        identity: identity(s),
        size: s.size.toString(),
        modified: s.mtimeNs.toString(),
        stage: path.join(staging, `${index}`),
      });
      delete baseline[m.target];
      baseline[m.source] = {
        kind: 'file',
        identity: identity(s),
        size: s.size.toString(),
        modified: s.mtimeNs.toString(),
      };
    }
    for (const d of raw.directories) {
      checkPath(raw.root, d);
      delete baseline[d];
    }
    const j: Journal = {
      version: 2,
      id: raw.id,
      root: raw.root,
      projectId: raw.projectId,
      status: raw.status,
      before: raw.before,
      planned: raw.before,
      acknowledged: true,
      moves,
      createdDirectories: raw.directories,
      removedDirectories: [],
      baseline,
      staging,
      createdAt: raw.createdAt,
    };
    await fs.copyFile(filename, `${filename}.v1-backup`, fs.constants.COPYFILE_EXCL).catch((e) => {
      if (e.code !== 'EEXIST') throw e;
    });
    await this.save(j);
    return j;
  }
  private async pending(root: string): Promise<Journal | null> {
    await fs.mkdir(this.directory, { recursive: true });
    for (const name of await fs.readdir(this.directory)) {
      if (!/^[a-zA-Z0-9-]+\.json$/.test(name)) continue;
      const filename = path.join(this.directory, name);
      await noLinks(this.directory, filename);
      // Every folder's records live here, so one unreadable record must not stop this folder.
      let raw: { root?: unknown; status?: unknown };
      try {
        if ((await fs.stat(filename)).size > 32 * 1024 * 1024) continue;
        raw = JSON.parse(await fs.readFile(filename, 'utf8'));
      } catch {
        continue;
      }
      if (raw?.root === root && recoverable.includes(raw.status as string))
        return this.load(root, name.slice(0, -5));
    }
    return null;
  }
  private async keepHistory(previous: Journal) {
    const history = path.join(this.directory, 'history');
    await fs.mkdir(history, { recursive: true });
    await noLinks(this.directory, history);
    await writeAtomic(path.join(history, `${previous.id}.json`), previous);
    // Old records are only for troubleshooting; failing to clear them never stops an operation.
    try {
      const records = await Promise.all(
        (await fs.readdir(history)).map(async (name) => {
          const filename = path.join(history, name);
          return { filename, changed: (await fs.stat(filename)).mtimeMs };
        }),
      );
      records.sort((a, b) => b.changed - a.changed);
      for (const { filename } of records.slice(HISTORY_KEPT))
        await fs.rm(filename, { force: true });
    } catch {}
  }
  async status(root: string, projectId: string): Promise<OperationStatus | null> {
    const j = (await this.pending(root)) ?? (await this.load(root, projectId));
    if (!j) return null;
    return {
      id: j.id,
      projectId: j.projectId,
      status: j.status,
      needsRecovery: recoverable.includes(j.status),
      canUndo: j.status === 'applied' || recoverable.includes(j.status),
      createdAt: j.createdAt,
      message:
        j.error ??
        (recoverable.includes(j.status)
          ? '上次文件整理未完成，请先恢复文件位置。'
          : j.status === 'applied'
            ? '上次整理已应用并核验，可恢复文件位置。'
            : '文件位置已恢复。'),
    };
  }
  async available(root: string, projectId: string) {
    return !!(await this.status(root, projectId))?.canUndo;
  }
  async acknowledge(root: string, projectId: string) {
    const j = await this.load(root, projectId);
    if (j) {
      j.acknowledged = true;
      await this.save(j);
    }
  }
  // Every move is built from hard links, so a folder on a volume without them
  // (exFAT/FAT32 sticks, some network drives) must be refused before the user
  // spends time on a plan that could not be applied.
  async linkSupport(root: string): Promise<string | null> {
    if (this.linkVerified.has(lower(root))) return null;
    await noLinks(root, root);
    try {
      await this.removal.ready(root);
    } catch (error) {
      return 'Windows 安全移动组件不可用：' + readableError(error);
    } finally {
      this.removal.close();
    }
    const id = randomUUID();
    const probeDir = path.join(root, '.filecanvas-probe-' + id);
    const a = path.join(probeDir, 'a');
    const b = path.join(probeDir, 'b');
    let directoryId: string | undefined;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    let linked = false;
    try {
      try {
        // An existing entry is never used, even in the unlikely event of a name collision.
        await fs.mkdir(probeDir, { mode: 0o700 });
        const st = await fs.lstat(probeDir, { bigint: true });
        if (!st.isDirectory() || !st.ino) throw new Error('无法识别检测目录。');
        directoryId = identity(st);
        handle = await fs.open(a, 'wx');
        await handle.writeFile('FileCanvas link probe');
      } catch (e) {
        return `无法在所选目录创建检测文件，请确认有写入权限：${readableError(e)}`;
      }
      try {
        await fs.link(a, b);
        linked = true;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? '未知';
        return `所选目录所在的磁盘不支持硬链接（常见于 exFAT、FAT32 的 U 盘或部分网络盘，错误 ${code}），当前版本无法安全应用整理。可先导出整理方案，再手动整理。`;
      }
      this.linkVerified.add(lower(root));
      return null;
    } finally {
      // Never delete an entry we did not create. Retain names with unknown identity.
      const ownedDirectory = async () => {
        const dir = await statOrNull(probeDir);
        return dir?.isDirectory() && identity(dir) === directoryId;
      };
      if (handle) {
        try {
          const own = await handle.stat({ bigint: true });
          for (const name of linked ? [b, a] : [a]) {
            if (!(await ownedDirectory())) break;
            const found = await statOrNull(name);
            if (found?.isFile() && own.ino !== 0n && identity(found) === identity(own))
              await fs.unlink(name);
            else if (found) console.warn('Preserved unverified probe:', name);
          }
        } catch (error) {
          console.warn('Probe cleanup skipped:', readableError(error));
        } finally {
          await handle.close();
        }
      }
      if (directoryId && (await ownedDirectory())) await fs.rmdir(probeDir).catch(() => {});
    }
  }
  async reconcile(project: Project): Promise<Project> {
    const j = await this.load(project.rootPath, project.id);
    if (j?.committed && !j.acknowledged && !recoverable.includes(j.status))
      return structuredClone(j.committed);
    return project;
  }
  private async checkDirectories(
    root: string,
    rootIdentity: string | undefined,
    directories: string[],
  ) {
    await this.removal.ready(root, rootIdentity);
    // Deduplicate only exact paths. Case-sensitive directories are rejected by the native check.
    for (const directory of new Set(directories)) {
      try {
        await this.removal.checkDirectory(root, directory, rootIdentity);
      } catch (error) {
        throw new Error('目录安全预检未通过：' + directory + '；' + readableError(error));
      }
    }
  }
  private planDirectories(
    files: Array<{ source: string; target: string }>,
    dirs: Iterable<string>,
  ) {
    return [...dirs, ...files.flatMap((m) => [path.dirname(m.source), path.dirname(m.target)])];
  }
  private async rootIdentity(root: string) {
    await noLinks(root, root);
    const info = await statOrNull(root);
    if (!info?.isDirectory() || !info.ino) throw new Error('无法确认授权根目录身份。');
    return identity(info);
  }
  async preview(root: string, project: Project): Promise<Preview> {
    this.prepared = null;
    const preview = await generatePreview(root, project);
    if (await this.pending(root)) {
      preview.changes.forEach((c) => c.issues.push('此目录有未完成整理，请先恢复。'));
      preview.issues = preview.changes.filter((c) => c.issues.length).length;
      return preview;
    }
    if (preview.issues || !preview.changed) return preview;
    const unsupported = await this.linkSupport(root);
    if (unsupported) {
      preview.changes
        .filter((c) => c.kind !== 'unchanged')
        .forEach((c) => c.issues.push(unsupported));
      preview.issues = preview.changes.filter((c) => c.issues.length).length;
      return preview;
    }
    const rootIdentity = await this.rootIdentity(root);
    const { files, removedDirectories, desiredDirs } = planParts(root, project, preview);
    try {
      await this.checkDirectories(
        root,
        rootIdentity,
        this.planDirectories(files, [
          ...removedDirectories,
          ...preview.changes
            .filter((c) => c.kind !== 'unchanged' && project.nodes[c.id]?.kind === 'folder')
            .map((c) => c.target),
        ]),
      );
    } catch (error) {
      preview.changes
        .filter((c) => c.kind !== 'unchanged')
        .forEach((c) => c.issues.push(readableError(error)));
      preview.issues = preview.changes.filter((c) => c.issues.length).length;
      return preview;
    } finally {
      if (!this.running) this.removal.close();
    }
    const scope = scopeOf(root, {
      moves: files,
      created: [...desiredDirs],
      removed: removedDirectories,
    });
    const listed = new Map<string, string[]>();
    const baseline = await scopedInventory(root, scope, listed);
    const hashes: Record<string, string> = {};
    const id = randomUUID();
    for (const [i, c] of files.entries()) {
      this.progress({
        operationId: id,
        phase: '读取并校验文件',
        completed: i,
        total: files.length,
      });
      hashes[c.source] = await hashFile(c.source);
    }
    if ((await this.rootIdentity(root)) !== rootIdentity)
      throw new Error('授权根目录在预览期间发生变化。');
    this.prepared = { id, projectDigest: digest(project), rootIdentity, scope, baseline, hashes };
    // Travelling system files move too, so they are not counted as left in place.
    const known = new Set([
      ...Object.values(project.nodes)
        .filter((n) => n.source)
        .map((n) => lower(n.source!.path)),
      ...files.map((c) => lower(c.source)),
    ]);
    let preserved = 0;
    for (const [directory, names] of listed)
      for (const name of names) if (!known.has(lower(path.join(directory, name)))) preserved++;
    return { ...preview, planId: id, preserved };
  }
  private emit(j: Journal, phase: string, completed: number, total: number) {
    this.progress({ operationId: j.id, phase, completed, total });
  }
  // Hard links share one inode, so file identity + size + mtime already prove a
  // path still holds the exact file that was planned. Reading the whole content
  // (`deep`) is reserved for the final verification, and for journals written
  // before size/mtime were recorded.
  private async assertFile(j: Journal, filename: string, m: FileMove, deep = false) {
    await noLinks(j.root, filename);
    const stat = await statOrNull(filename);
    if (!stat) return false;
    const unchanged =
      stat.isFile() &&
      identity(stat) === m.identity &&
      (m.size === undefined ||
        (stat.size.toString() === m.size && stat.mtimeNs.toString() === m.modified)) &&
      (!(deep || m.size === undefined) || (await hashFile(filename)) === m.sha256);
    if (!unchanged) throw new Error(`文件被修改或位置被占用，已停止且不覆盖：${filename}`);
    return true;
  }
  private async unlinkVerified(j: Journal, filename: string, m: FileMove, survivor: string) {
    await retryTransient(async () => {
      // A busy path may refer to another file by the time the wait ends.
      if (!(await this.assertFile(j, filename, m))) return;
      if (!(await this.assertFile(j, survivor, m)))
        throw new Error('安全副本已消失，停止操作并保留剩余文件：' + filename);
      await this.removal.remove(j.root, filename, survivor, { ...m, rootIdentity: j.rootIdentity });
    });
  }
  private async mkdir(j: Journal, directory: string): Promise<void> {
    checkPath(j.root, directory);
    await noLinks(j.root, directory);
    const stat = await statOrNull(directory);
    if (stat) {
      if (!stat.isDirectory()) throw new Error(`目标上级不是文件夹：${directory}`);
      return;
    }
    await this.mkdir(j, path.dirname(directory));
    await fs.mkdir(directory);
  }
  private async secure(j: Journal) {
    await this.mkdir(j, j.staging);
    // The persisted intent contains all endpoints. Physical identity, rather
    // than a possibly stale step counter, determines recovery after exit.
    for (const [i, m] of j.moves.entries()) {
      this.emit(j, '建立恢复点', i, j.moves.length);
      const stage = await this.assertFile(j, m.stage, m);
      const source = await this.assertFile(j, m.source, m);
      const target = await this.assertFile(j, m.target, m);
      if (!stage) {
        const available = source ? m.source : target ? m.target : null;
        if (!available) throw new Error(`无法恢复：文件已消失：${m.source}`);
        await fs.link(available, m.stage);
        if (!(await this.assertFile(j, m.stage, m))) throw new Error('安全副本未建立。');
      }
    }
  }
  private async evacuate(j: Journal) {
    for (const [i, m] of j.moves.entries()) {
      if (!(await this.assertFile(j, m.stage, m))) throw new Error('安全副本已消失，停止操作。');
      const seen = new Set<string>();
      for (const filename of [m.source, m.target]) {
        if (seen.has(filename.toLowerCase())) continue;
        seen.add(filename.toLowerCase());
        await this.unlinkVerified(j, filename, m, m.stage);
      }
      this.emit(j, '调整文件位置', i + 1, j.moves.length);
    }
  }
  private async removeEmpty(j: Journal, directories: string[], keepNonempty = false) {
    for (const d of [...directories].sort((a, b) => byDepth(b, a))) {
      await noLinks(j.root, d);
      try {
        await retryTransient(() => fs.rmdir(d));
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || (keepNonempty && (code === 'ENOTEMPTY' || code === 'EEXIST')))
          continue;
        throw new Error(`目录不为空或无法调整，已停止：${d}`);
      }
    }
  }
  private async place(j: Journal, restore: boolean) {
    await this.secure(j);
    await this.evacuate(j);
    await this.removeEmpty(j, restore ? j.createdDirectories : j.removedDirectories, restore);
    const directories = restore ? this.restoreDirectories(j) : j.createdDirectories;
    for (const d of [...directories].sort(byDepth)) await this.mkdir(j, d);
    for (const [i, m] of j.moves.entries()) {
      const destination = restore ? m.source : m.target;
      await this.mkdir(j, path.dirname(destination));
      if (!(await this.assertFile(j, m.stage, m))) throw new Error('安全副本已消失，停止操作。');
      await fs.link(m.stage, destination);
      if (!(await this.assertFile(j, destination, m)))
        throw new Error('目标文件已消失，停止操作。');
      this.emit(j, restore ? '恢复原位置' : '写入最终位置', i + 1, j.moves.length);
    }
  }
  private scope(j: Journal): string[] {
    return scopeOf(j.root, {
      moves: j.moves,
      created: j.createdDirectories,
      removed: j.removedDirectories,
    });
  }
  // Folders that must exist again once the original layout is restored.
  private restoreDirectories(j: Journal): string[] {
    const scope = new Set(this.scope(j).map(lower));
    const directories = new Set(j.removedDirectories);
    for (const [p, f] of Object.entries(j.baseline))
      if (f.kind === 'folder' && scope.has(lower(p))) directories.add(p);
    for (const m of j.moves) for (const a of ancestors(j.root, m.source)) directories.add(a);
    return [...directories];
  }
  // Created folders that restoring must leave in place because something that is
  // not part of this operation (a file added afterwards) now lives in them.
  private async retainedDirectories(j: Journal): Promise<Set<string>> {
    const endpoints = new Set(j.moves.flatMap((m) => [lower(m.source), lower(m.target)]));
    const created = new Set(j.createdDirectories.map(lower));
    const kept = new Set<string>();
    const retained = new Set<string>();
    for (const d of [...j.createdDirectories].sort((a, b) => byDepth(b, a))) {
      await noLinks(j.root, d);
      let names: string[];
      try {
        names = await fs.readdir(d);
      } catch (e) {
        if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) continue;
        throw e;
      }
      const stays = names.some((name) => {
        const child = lower(path.join(d, name));
        return endpoints.has(child) ? false : created.has(child) ? kept.has(child) : true;
      });
      if (stays) {
        kept.add(lower(d));
        retained.add(d);
      }
    }
    return retained;
  }
  // The state of the plan's own paths expected after applying (or restoring). Only
  // paths in the journal's scope are compared; unrelated files may come and go.
  private expected(j: Journal, restore: boolean, retained = new Set<string>()): Inventory {
    const scope = new Set(this.scope(j).map(lower));
    const result: Inventory = {};
    for (const [p, f] of Object.entries(j.baseline)) if (scope.has(lower(p))) result[p] = f;
    if (!restore) {
      for (const m of j.moves) delete result[m.source];
      for (const d of j.removedDirectories) delete result[d];
      for (const m of j.moves) result[m.target] = j.baseline[m.source];
      for (const d of j.createdDirectories) result[d] = FOLDER;
      return result;
    }
    for (const d of j.createdDirectories) {
      if (retained.has(d)) result[d] = FOLDER;
      else delete result[d];
    }
    for (const d of j.removedDirectories) result[d] = j.baseline[d] ?? FOLDER;
    for (const m of j.moves) {
      delete result[m.target];
      result[m.source] = j.baseline[m.source];
      for (const a of ancestors(j.root, m.source)) result[a] ??= j.baseline[a] ?? FOLDER;
    }
    return result;
  }
  private async matches(j: Journal, restore: boolean, retained?: Set<string>) {
    return (
      inventoryDigest(await scopedInventory(j.root, this.scope(j))) ===
      inventoryDigest(this.expected(j, restore, retained))
    );
  }
  private async verify(j: Journal, restore: boolean, retained?: Set<string>) {
    this.emit(j, '核对真实目录与内容', 0, j.moves.length);
    if (!(await this.matches(j, restore, retained)))
      throw new Error('整理涉及的路径与确认计划不一致，可能被其他程序改动。');
    for (const [i, m] of j.moves.entries()) {
      const destination = restore ? m.source : m.target;
      if (!(await this.assertFile(j, destination, m, true)))
        throw new Error(`核验缺少文件：${destination}`);
      this.emit(j, '核对真实目录与内容', i + 1, j.moves.length);
    }
  }
  private async cleanup(j: Journal, restore: boolean) {
    for (const m of j.moves) {
      await this.unlinkVerified(j, m.stage, m, restore ? m.source : m.target);
    }
    await this.removeEmpty(j, [j.staging]);
  }
  // If the normal batch restoration is blocked, make each independently safe old
  // path reachable again. Never remove a stage/target link or overwrite an occupied
  // source in this conservative path. Keep the complete journal for another attempt.
  private async restoreAvailableSources(j: Journal) {
    const notes: NonNullable<Journal['recoveryNotes']> = [];
    for (const m of j.moves) {
      try {
        await this.removal.ready(j.root, j.rootIdentity);
        if (j.rootIdentity && (await this.rootIdentity(j.root)) !== j.rootIdentity)
          throw new Error('授权根目录身份已变化。');
        if (await this.assertFile(j, m.source, m, true)) {
          notes.push({ source: m.source, state: 'present' });
          continue;
        }
        let available: string | undefined;
        for (const candidate of new Set([m.stage, m.target])) {
          try {
            if (await this.assertFile(j, candidate, m, true)) {
              available = candidate;
              break;
            }
          } catch {
            /* An unknown candidate is retained; another valid link may remain. */
          }
        }
        if (!available) throw new Error('没有可确认内容的恢复链接。');
        await this.checkDirectories(j.root, j.rootIdentity, [
          path.dirname(m.source),
          path.dirname(available),
        ]);
        await this.mkdir(j, path.dirname(m.source));
        if (!(await this.assertFile(j, available, m, true))) throw new Error('恢复链接已消失。');
        const created = !(await this.assertFile(j, m.source, m));
        if (created) {
          await fs.link(available, m.source); // No replacement; existing entry is preserved.
        }
        if (!(await this.assertFile(j, m.source, m, true))) throw new Error('原位置恢复未核验。');
        notes.push({ source: m.source, state: created ? 'restored' : 'present' });
      } catch (error) {
        notes.push({ source: m.source, state: 'blocked', reason: readableError(error) });
      }
    }
    j.recoveryNotes = notes;
    const reachable = notes.filter((n) => n.state !== 'blocked').length;
    const restored = notes.filter((n) => n.state === 'restored').length;
    return (
      '已确认原位置文件 ' +
      reachable +
      '/' +
      j.moves.length +
      ' 项，其中补回 ' +
      restored +
      ' 项；未清理其他恢复链接，完整记录已保留。'
    );
  }
  private async restore(j: Journal, status: 'undone' | 'rolled-back') {
    await this.removal.ready(j.root, j.rootIdentity);
    if (j.rootIdentity && (await this.rootIdentity(j.root)) !== j.rootIdentity)
      throw new Error('授权根目录身份已变化。');
    j.status = 'restoring';
    j.acknowledged = false;
    await this.save(j);
    try {
      // Preserve later changes to unrelated files. Only this operation's paths
      // and empty directories belong to recovery, not the whole historical tree.
      const retained = await this.retainedDirectories(j);
      await this.checkDirectories(
        j.root,
        j.rootIdentity,
        this.planDirectories(j.moves, [
          ...j.createdDirectories,
          ...this.restoreDirectories(j),
          j.staging,
        ]),
      );
      if (!(await this.matches(j, true, retained))) await this.place(j, true);
      await this.verify(j, true, retained);
      j.committed = await rebase(j.before, true);
      await this.cleanup(j, true);
      j.status = status;
      j.error = undefined;
      j.recoveryNotes = undefined;
      await this.save(j);
      return j.committed;
    } catch (error) {
      const partial = await this.restoreAvailableSources(j);
      throw new Error(readableError(error) + '；' + partial);
    }
  }

  async apply(
    root: string,
    project: Project,
    planId?: string,
  ): Promise<{ project: Project; moved: number; message: string }> {
    if (this.running) throw new Error('正在执行文件操作，请稍候。');
    this.running = true;
    let j: Journal | null = null;
    try {
      validateAuthorized(project, root);
      await this.removal.ready(root);
      if (await this.pending(root)) throw new Error('上次整理未完成，请先恢复上次文件操作。');
      if (!planId) {
        const p = await this.preview(root, project);
        if (p.issues) throw new Error('存在源文件变化、目标冲突或不支持的操作，请处理预览问题。');
        planId = p.planId;
      }
      const prepared = this.prepared;
      if (
        !prepared ||
        !planId ||
        prepared.id !== planId ||
        prepared.projectDigest !== digest(project)
      )
        throw new Error('整理计划已变化或过期，请重新预览后确认。');
      if ((await this.rootIdentity(root)) !== prepared.rootIdentity)
        throw new Error('授权根目录在预览后发生变化。');
      await this.removal.ready(root, prepared.rootIdentity);
      // Only the plan's own paths must be unchanged since the preview. Unrelated
      // files (downloads in progress, Office lock files) may appear or change.
      // Content is re-read once, in the final verification.
      if (
        inventoryDigest(await scopedInventory(root, prepared.scope)) !==
        inventoryDigest(prepared.baseline)
      )
        throw new Error('文件在预览后发生变化，请刷新核对并重新预览。');
      const preview = await generatePreview(root, project);
      if (preview.issues)
        throw new Error('存在源文件变化、目标冲突或不支持的操作，请先处理预览问题。');
      if (!preview.changed) throw new Error('当前没有需要应用的路径变化。');
      const previous = await this.load(root, project.id);
      if (previous) await this.keepHistory(previous);
      const id = randomUUID(),
        staging = path.join(root, `.filecanvas-operation-${id}`);
      if (await statOrNull(staging)) throw new Error('恢复区已存在，请重新预览。');
      const { files, removedDirectories, desiredDirs } = planParts(root, project, preview);
      await this.checkDirectories(
        root,
        prepared.rootIdentity,
        this.planDirectories(files, [
          ...removedDirectories,
          ...preview.changes
            .filter((c) => c.kind !== 'unchanged' && project.nodes[c.id]?.kind === 'folder')
            .map((c) => c.target),
        ]),
      );
      // A system file that appeared after the preview was never fingerprinted or hashed.
      if (files.some((c) => !prepared.baseline[c.source] || !prepared.hashes[c.source]))
        throw new Error('文件在预览后发生变化，请刷新核对并重新预览。');
      const createdDirectories = [...desiredDirs].filter(
        (d) => !prepared.baseline[d] || removedDirectories.includes(d),
      );
      const candidate: Journal = {
        version: 2,
        id,
        root,
        rootIdentity: prepared.rootIdentity,
        projectId: project.id,
        before: await originalProject(project),
        planned: structuredClone(project),
        acknowledged: false,
        status: 'prepared',
        moves: files.map((c, i) => ({
          source: c.source,
          target: c.target,
          stage: path.join(staging, `${i}`),
          sha256: prepared.hashes[c.source],
          identity: prepared.baseline[c.source].identity,
          size: prepared.baseline[c.source].size,
          modified: prepared.baseline[c.source].modified,
        })),
        baseline: prepared.baseline,
        removedDirectories,
        createdDirectories,
        staging,
        createdAt: new Date().toISOString(),
      };
      await this.save(candidate);
      j = candidate;
      this.prepared = null;
      j.status = 'applying';
      await this.save(j);
      await this.place(j, false);
      await this.verify(j, false);
      j.committed = await rebase(project);
      await this.cleanup(j, false);
      j.status = 'applied';
      await this.save(j);
      return {
        project: j.committed,
        moved: j.moves.length,
        message: `已应用并核验：${j.moves.length} 个文件，${removedDirectories.length} 个文件夹调整。可恢复上次文件移动。`,
      };
    } catch (e) {
      if (j) {
        try {
          await this.restore(j, 'rolled-back');
        } catch (rollback) {
          j.status = 'needs-attention';
          j.error = readableError(rollback);
          await this.save(j);
          throw new Error(`整理未完成，需要恢复。${j.error}`);
        }
        throw new Error(`整理未完成，文件已自动恢复到原位置。原因：${readableError(e)}`);
      }
      throw e;
    } finally {
      this.removal.close();
      this.running = false;
    }
  }
  async undo(root: string, projectId: string, groups?: CanvasGroup[]): Promise<Project> {
    if (this.running) throw new Error('正在执行文件操作，请稍候。');
    this.running = true;
    try {
      const j = await this.load(root, projectId);
      if (!j || !(j.status === 'applied' || recoverable.includes(j.status)))
        throw new Error('没有可恢复的磁盘整理记录。');
      await this.removal.ready(root, j.rootIdentity);
      if (j.status === 'applied' && groups) {
        const previousPaths = new Map(j.moves.map(({ target, source }) => [lower(target), source]));
        j.before.canvasGroups = remapCanvasGroups(groups, previousPaths);
      }
      try {
        return await this.restore(j, 'undone');
      } catch (e) {
        j.status = 'needs-attention';
        j.error = readableError(e);
        await this.save(j);
        throw new Error(`恢复未完成，已保留记录和文件。${j.error} 排除原因后可再次恢复。`);
      }
    } finally {
      this.removal.close();
      this.running = false;
    }
  }
}
