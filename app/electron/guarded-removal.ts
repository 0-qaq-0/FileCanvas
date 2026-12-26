import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface RemovalIdentity {
  identity: string;
  size?: string;
  modified?: string;
  sha256: string;
  rootIdentity?: string;
}

export interface GuardedRemoval {
  ready(root: string, expectedRoot?: string): Promise<void>;
  checkDirectory(root: string, directory: string, expectedRoot?: string): Promise<void>;
  remove(root: string, source: string, survivor: string, expected: RemovalIdentity): Promise<void>;
  close(): void;
}

const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64');
const failed = () => new Error('安全文件操作组件不可用或未确认结果，已停止并保留恢复记录。');

export const unavailableRemoval: GuardedRemoval = {
  async ready() {
    throw failed();
  },
  async checkDirectory() {
    throw failed();
  },
  async remove() {
    throw failed();
  },
  close() {},
};

// Fixed executable location provided by the Electron main process, never the renderer.
// One request at a time; any uncertain transport result fails closed.
export class WindowsGuardedRemoval implements GuardedRemoval {
  private worker?: ChildProcessWithoutNullStreams;
  private root?: string;
  private rootIdentity?: string;
  private sequence = 1;
  private pending?: {
    resolve: (line: string) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  constructor(private readonly helper: string) {}
  private stop(error = failed()) {
    const current = this.worker;
    this.worker = undefined;
    this.root = undefined;
    this.rootIdentity = undefined;
    this.sequence = 1;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(error);
      this.pending = undefined;
    }
    current?.kill();
  }
  close() {
    if (this.pending) {
      this.stop();
      return;
    }
    const current = this.worker;
    this.worker = undefined;
    this.root = undefined;
    this.rootIdentity = undefined;
    this.sequence = 1;
    if (!current) return;
    // No outstanding request: let the helper exit gracefully on EOF.
    const timer = setTimeout(() => current.kill(), 2000);
    timer.unref();
    current.once('exit', () => clearTimeout(timer));
    current.stdin.end();
  }

  private response(worker: ChildProcessWithoutNullStreams, request: string) {
    if (this.pending || worker !== this.worker) return Promise.reject(failed());
    return new Promise<string>((resolve, reject) => {
      this.pending = {
        resolve,
        reject,
        timer: setTimeout(() => this.stop(), 30_000),
      };
      worker.stdin.write(request + '\n', 'utf8', (error) => {
        if (error && this.worker === worker) this.stop();
      });
    });
  }

  async ready(root: string, expectedRoot?: string) {
    if (process.platform !== 'win32') throw failed();
    if (this.worker && this.root === root) {
      if (expectedRoot && this.rootIdentity !== expectedRoot) {
        this.stop();
        throw new Error('授权根目录身份已变化，已停止。');
      }
      return;
    }
    this.close();
    const worker = spawn(this.helper, ['--worker'], { windowsHide: true, stdio: 'pipe' });
    this.worker = worker;
    worker.stderr.resume();
    const fail = () => {
      if (worker === this.worker) this.stop();
    };
    worker.on('error', fail);
    worker.stdin.on('error', fail);
    worker.on('exit', fail);
    const lines = createInterface({ input: worker.stdout });
    lines.on('line', (line) => {
      if (worker !== this.worker) return;
      const p = this.pending;
      if (!p || line.length > 262144) {
        this.stop();
        return;
      }
      this.pending = undefined;
      clearTimeout(p.timer);
      p.resolve(line);
    });
    try {
      const fields = (await this.response(worker, 'FC1\t' + encode(root))).split('\t');
      if (fields.length !== 2 || fields[0] !== 'READY' || !/^\d+:\d+$/.test(fields[1]))
        throw failed();
      if (expectedRoot && expectedRoot !== fields[1])
        throw new Error('授权根目录身份已变化，已停止。');
      this.root = root;
      this.rootIdentity = fields[1];
    } catch (error) {
      if (worker === this.worker) this.stop();
      throw error;
    }
  }

  async checkDirectory(root: string, directory: string, expectedRoot?: string) {
    await this.ready(root, expectedRoot);
    await this.send(['CHECK', encode(directory)]);
  }

  async remove(root: string, source: string, survivor: string, expected: RemovalIdentity) {
    await this.ready(root, expected.rootIdentity);
    await this.send(
      [
        source,
        survivor,
        expected.identity,
        expected.size ?? '',
        expected.modified ?? '',
        expected.sha256,
      ].map(encode),
    );
  }

  private async send(fieldsToSend: string[]) {
    const worker = this.worker;
    if (!worker) throw failed();
    const id = String(this.sequence++);
    const request = [id, ...fieldsToSend].join('\t');
    const fields = (await this.response(worker, request)).split('\t');
    if (fields[0] !== id) {
      this.stop();
      throw failed();
    }
    if (fields.length === 2 && fields[1] === 'OK') return;
    if (fields.length !== 4 || fields[1] !== 'ERR' || !/^\d{1,10}$/.test(fields[2])) {
      this.stop();
      throw failed();
    }
    const details = Buffer.from(fields[3], 'base64').toString('utf8');
    // Only a definite, pre-deletion OS sharing/permission rejection may be retried.
    // A lost response is never retried by this class.
    const error = new Error('安全文件操作已拒绝：' + details) as NodeJS.ErrnoException;
    if (fields[2] === '32' || fields[2] === '33') error.code = 'EBUSY';
    else if (fields[2] === '5') error.code = 'EACCES';
    throw error;
  }
}
