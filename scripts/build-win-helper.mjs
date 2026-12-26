import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export async function buildWindowsHelper(
  output = path.join(root, 'dist', 'native', 'guarded-removal.exe'),
) {
  if (process.platform !== 'win32') return;
  // Windows ships this .NET Framework compiler. No downloaded or prebuilt executable.
  const windows = process.env.SystemRoot || 'C:\\Windows';
  const csc = path.join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  try {
    await fs.access(csc);
  } catch {
    throw new Error(
      'Windows .NET Framework C# compiler is missing; cannot build the safe file removal component.',
    );
  }
  await fs.mkdir(path.dirname(output), { recursive: true });
  const result = spawnSync(
    csc,
    [
      '/nologo',
      '/target:exe',
      '/platform:x64',
      '/optimize+',
      '/out:' + output,
      path.join(root, 'app', 'electron', 'native', 'GuardedRemove.cs'),
    ],
    { windowsHide: true, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Windows guarded removal helper compilation failed.');
  const info = await fs.lstat(output);
  if (!info.isFile() || info.size === 0) throw new Error('Windows guarded removal helper missing.');
}
