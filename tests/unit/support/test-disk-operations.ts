import fs from 'node:fs/promises';
import { DiskOperations as ProductionDiskOperations } from '../../../app/electron/disk-operations';
import type { OperationProgress } from '../../../app/src/domain/types';
// Test-only model of file system operations, so unit tests can inject unlink failures.
// Native Windows semantics are tested separately; this adapter is not bundled.
export class DiskOperations extends ProductionDiskOperations {
  constructor(directory: string, progress?: (p: OperationProgress) => void) {
    super(directory, progress, {
      async ready() {},
      async checkDirectory() {},
      async remove(_root, source) {
        await fs.unlink(source);
      },
      close() {},
    });
  }
}
