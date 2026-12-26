import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import type { ReadStream } from 'node:fs';
import path from 'node:path';
import { Writable, type PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { MAX_NODES, uniqueGroupFiles } from '../src/domain/workspace';
import type { SourceEntry } from '../src/domain/types';
import { readEntry, readableError, systemOrPartial } from './filesystem';

async function groupEntry(root: string, file: string) {
  try {
    const entry = await readEntry(root, file);
    if (entry.kind !== 'file') throw new Error('请展开文件夹并选择里面的文件。');
    const blocked = systemOrPartial(entry.name);
    if (blocked) throw new Error(blocked);
    return entry;
  } catch (error) {
    throw new Error(`“${path.basename(file)}”：${readableError(error)}`);
  }
}

function checkList(paths: string[]) {
  if (
    !Array.isArray(paths) ||
    !paths.length ||
    paths.length > MAX_NODES ||
    paths.some((file) => typeof file !== 'string')
  )
    throw new Error('请选择要加入文件集的文件。');
}

export async function resolveGroupFiles(root: string, paths: string[]): Promise<SourceEntry[]> {
  checkList(paths);
  const entries: SourceEntry[] = [];
  for (const file of uniqueGroupFiles(paths)) entries.push(await groupEntry(root, file));
  return [...new Map(entries.map((entry) => [entry.id, entry])).values()];
}

/** The files of a set that can still be read, and the ones that cannot (moved, renamed, deleted). */
export async function availableGroupFiles(root: string, paths: string[]) {
  checkList(paths);
  const entries: SourceEntry[] = [];
  const missing: string[] = [];
  for (const file of uniqueGroupFiles(paths)) {
    try {
      entries.push(await groupEntry(root, file));
    } catch {
      missing.push(file);
    }
  }
  return { entries: [...new Map(entries.map((entry) => [entry.id, entry])).values()], missing };
}

async function presentGroupFiles(root: string, paths: string[]) {
  const found = await availableGroupFiles(root, paths);
  if (!found.entries.length) throw new Error('这个文件集里的文件都找不到了，可能已被移动或删除。');
  return found;
}

function uniqueName(name: string, taken: (name: string) => boolean) {
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  let count = 2;
  let next = name;
  while (taken(next.toLowerCase())) {
    const suffix = ` (${count++})${ext}`;
    next = stem.slice(0, Math.max(1, 255 - suffix.length)) + suffix;
  }
  return next;
}

/** Copies the files of a set into a new folder named after it inside `directory`. Nothing is overwritten. */
export async function copyGroupFiles(
  root: string,
  files: string[],
  directory: string,
  name: string,
) {
  const { entries, missing } = await presentGroupFiles(root, files);
  const parent = await fs.realpath(directory);
  const existing = new Set((await fs.readdir(parent)).map((item) => item.toLowerCase()));
  let folder = '';
  for (let attempt = 0; ; attempt++) {
    const candidate = uniqueName(name, (item) => existing.has(item));
    folder = path.join(parent, candidate);
    try {
      await fs.mkdir(folder);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 20) throw error;
      existing.add(candidate.toLowerCase());
    }
  }
  const names = archiveNames(entries);
  const failed: string[] = [];
  for (const [index, entry] of entries.entries()) {
    try {
      await fs.copyFile(entry.path, path.join(folder, names[index]), constants.COPYFILE_EXCL);
    } catch (error) {
      failed.push(`“${entry.name}”：${readableError(error)}`);
    }
  }
  return { folder, copied: entries.length - failed.length, missing, failed };
}

function archiveNames(entries: SourceEntry[]) {
  const reserved = new Set(entries.map((entry) => entry.name.toLowerCase()));
  const used = new Set<string>();
  return entries.map((entry) => {
    const name = used.has(entry.name.toLowerCase())
      ? uniqueName(entry.name, (item) => reserved.has(item) || used.has(item))
      : entry.name;
    used.add(name.toLowerCase());
    return name;
  });
}

export async function writeGroupZip(root: string, files: string[], destination: string) {
  const { entries, missing } = await presentGroupFiles(root, files);
  // Work next to the destination, then publish exclusively. A failed pack never
  // truncates an existing file or leaves a half-written archive from the encoder.
  const directory = await fs.realpath(path.dirname(destination));
  const target = path.join(directory, path.basename(destination));
  const conflict = '目标位置已经有同名文件，请换一个压缩包名称。';
  try {
    await fs.lstat(target);
    throw new Error(conflict);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const staging = await fs.mkdtemp(path.join(directory, '.filecanvas-zip-'));
  const temporary = path.join(staging, 'archive.zip');
  const stageIdentity = await fs.lstat(staging, { bigint: true });
  const sameObject = async (name: string, dev: bigint, ino: bigint) => {
    if (!ino) return false;
    const found = await fs.lstat(name, { bigint: true }).catch(() => null);
    return found?.dev === dev && found?.ino === ino && !found.isSymbolicLink();
  };
  const ownsStage = () => sameObject(staging, stageIdentity.dev, stageIdentity.ino);
  let temporaryHandle: Awaited<ReturnType<typeof fs.open>> | undefined;
  const ownsTemporary = async () => {
    if (!temporaryHandle || !(await ownsStage())) return false;
    const info = await temporaryHandle.stat({ bigint: true });
    return info.isFile() && sameObject(temporary, info.dev, info.ino);
  };
  const zip = new ZipFile();
  const stream = zip.outputStream as PassThrough;
  let active: ReadStream | undefined;
  const fail = (error: Error) => stream.destroy(error);
  zip.on('error', fail);
  let output: Promise<void> | undefined;
  try {
    temporaryHandle = await fs.open(temporary, 'wx');
    // Only the FileHandle owner closes the descriptor. A failed pipeline
    // may destroy the writable, but must not close a descriptor behind us.
    const archiveHandle = temporaryHandle;
    let pendingWrite: Promise<void> = Promise.resolve();
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        pendingWrite = (async () => {
          let offset = 0;
          while (offset < chunk.length) {
            const { bytesWritten } = await archiveHandle.write(
              chunk,
              offset,
              chunk.length - offset,
            );
            if (!bytesWritten) throw new Error('ZIP write made no progress');
            offset += bytesWritten;
          }
        })();
        void pendingWrite.then(() => callback(), callback);
      },
      destroy(error, callback) {
        void pendingWrite.then(
          () => callback(error),
          (writeError) => callback(error ?? writeError),
        );
      },
    });
    output = pipeline(stream, sink);

    const names = archiveNames(entries);
    entries.forEach((entry, index) => {
      zip.addReadStreamLazy(
        names[index],
        { mtime: new Date(entry.mtimeMs), size: entry.size },
        (open) => {
          void (async () => {
            const current = await groupEntry(root, entry.path);
            if (stream.destroyed) return;
            if (current.size !== entry.size || current.mtimeMs !== entry.mtimeMs)
              throw new Error(`“${entry.name}”在打包时发生了变化，请重试。`);
            // Stream the verified open handle, not a later reopen of the path.
            const handle = await fs.open(current.path, 'r');
            try {
              const held = await handle.stat({ bigint: true });
              const verified = await groupEntry(root, entry.path);
              const named = await fs.lstat(verified.path, { bigint: true });
              if (stream.destroyed) {
                await handle.close();
                return;
              }
              if (
                !held.isFile() ||
                !named.isFile() ||
                !held.ino ||
                held.dev !== named.dev ||
                held.ino !== named.ino ||
                held.size !== BigInt(entry.size) ||
                verified.mtimeMs !== entry.mtimeMs
              )
                throw new Error('打包期间文件发生了变化，请重试。');
              active = handle.createReadStream();
            } catch (error) {
              await handle.close();
              throw error;
            }
            active.once('error', (error) =>
              fail(new Error(`“${entry.name}”：${readableError(error)}`)),
            );
            open(null, active);
          })().catch(fail);
        },
      );
    });
    zip.end();
    await output;
    // Publish the complete file in one no-replace operation. Never expose a partial ZIP.
    try {
      if (!(await ownsTemporary())) throw new Error('暂存文件发生变化，已保留相关文件，请重试。');
      const expected = await temporaryHandle.stat({ bigint: true });
      await fs.link(temporary, target);
      if (!(await sameObject(target, expected.dev, expected.ino)))
        throw new Error('ZIP publication identity changed; preserving all unknown entries.');
    } catch (error) {
      if (
        ['EOPNOTSUPP', 'ENOTSUP', 'EXDEV', 'ENOSYS', 'EPERM'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        throw new Error(
          '无法在目标目录安全发布 ZIP；请选择支持硬链接且可写的目录（如本机 NTFS）。',
        );
      throw error;
    }
    return { path: target, missing };
  } catch (error) {
    stream.destroy();
    await output?.catch(() => {});
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(conflict);
    throw error;
  } finally {
    active?.destroy();
    try {
      // If our exclusive open failed (or the name now refers elsewhere), retain it.
      if (await ownsTemporary()) await fs.unlink(temporary).catch(() => {});
    } catch (error) {
      console.warn('ZIP staging cleanup skipped:', readableError(error));
    } finally {
      await temporaryHandle
        ?.close()
        .catch((error) =>
          console.warn('ZIP staging handle cleanup skipped:', readableError(error)),
        );
      if (await ownsStage()) await fs.rmdir(staging).catch(() => {});
    }
  }
}
