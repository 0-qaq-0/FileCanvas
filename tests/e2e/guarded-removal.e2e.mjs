import { _electron as electron, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Native guarded removal through the exact UI used for physical moves and undo.
const shots = path.resolve('test-results/native-guarded-removal');
await fs.mkdir(shots, { recursive: true });
const base = await fs.mkdtemp(path.join(shots, 'filecanvas-e2e-'));
const root = path.join(base, 'root');
const data = path.join(base, 'data');
await fs.mkdir(root);
await fs.mkdir(data);
const source = path.join(root, 'original.txt');
const target = path.join(root, 'renamed.txt');
await fs.writeFile(source, 'synthetic fixture');
const checksum = async (file) =>
  createHash('sha256')
    .update(await fs.readFile(file))
    .digest('hex');
const original = await checksum(source);
const env = {
  ...process.env,
  TEMP: shots,
  TMP: shots,
  FILECANVAS_E2E: '1',
  FILECANVAS_TEST_DATA: data,
  FILECANVAS_TEST_ROOT: root,
};
delete env.ELECTRON_RUN_AS_NODE;
let app;
try {
  app = await electron.launch({ args: ['.'], env, timeout: 30000 });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole('button', { name: '选择文件夹，开始整理' }).click();
  await expect(page.getByTestId('save-state')).toHaveText('项目已保存');
  await page
    .locator('[data-testid="canvas-card"][data-name="original.txt"]')
    .click({ button: 'right' });
  await page
    .getByRole('menu', { name: '文件操作', exact: true })
    .getByRole('menuitem', { name: '重命名', exact: true })
    .click();
  await page.getByLabel('名称', { exact: true }).fill('renamed.txt');
  await page.getByRole('button', { name: '确认重命名', exact: true }).click();
  expect(await checksum(source)).toBe(original);
  await page.getByRole('button', { name: /预览并应用/ }).click();
  const preview = page.getByRole('dialog', { name: '预览整理结果' });
  await expect(preview.getByRole('button', { name: '应用到本地文件', exact: true })).toBeEnabled();
  await preview.getByRole('button', { name: '应用到本地文件', exact: true }).click();
  const report = page.getByRole('dialog', { name: '整理完成', exact: true });
  await expect(report).toBeVisible({ timeout: 20000 });
  expect(await checksum(target)).toBe(original);
  await expect(fs.stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
  console.log('PASS UI physical rename preserved SHA256');
  await report.getByRole('button', { name: '恢复上次文件移动', exact: true }).click();
  await page.getByRole('button', { name: '恢复文件原位置', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 20000 });
  expect(await checksum(source)).toBe(original);
  await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readdir(root)).toEqual(['original.txt']);
  expect(errors).toEqual([]);
  console.log('PASS UI undo restored original path and SHA256; no recovery leftovers');
} finally {
  await app?.close();
}
