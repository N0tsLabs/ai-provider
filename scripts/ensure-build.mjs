import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const required = [
  'dist/server.js',
  'dist-admin/index.html',
  'dist-admin/assets/app.js',
  'dist-admin/assets/app.css',
];

function missingOutputs() {
  return required.filter((file) => !fs.existsSync(path.join(root, file)));
}

const sourceInputs = [
  'src',
  'admin/src',
  'admin/public',
  'admin/index.html',
  'admin/vite.config.ts',
  'admin/tsconfig.json',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
];

function newestMtime(target) {
  const full = path.join(root, target);
  if (!fs.existsSync(full)) return 0;
  const stat = fs.statSync(full);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let newest = 0;
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const child = path.join(target, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(child) : fs.statSync(path.join(root, child)).mtimeMs);
  }
  return newest;
}

const missing = missingOutputs();
const outputs = required
  .filter((file) => !missing.includes(file))
  .map((file) => fs.statSync(path.join(root, file)).mtimeMs);
const oldestOutput = outputs.length > 0 ? Math.min(...outputs) : 0;
const newestSource = Math.max(...sourceInputs.map(newestMtime));
const stale = missing.length === 0 && newestSource > oldestOutput;

if (missing.length > 0 || stale) {
  console.log(missing.length > 0
    ? '[启动] 未找到构建产物，正在自动构建后端与管理面板…'
    : '[启动] 检测到源码或构建配置比产物更新，正在自动重新构建后端与管理面板…');
  const command = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : 'npm';
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', 'npm run build'] : ['run', 'build'];
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error || result.status !== 0) {
    if (result.error) console.error(`[启动] 无法执行构建命令：${result.error.message}`);
    console.error('[启动] 自动构建失败。请确认已安装 Node.js 22+ 与开发依赖：');
    console.error('       npm ci --include=dev');
    console.error('       npm start');
    process.exit(result.status ?? 1);
  }
  const stillMissing = missingOutputs();
  if (stillMissing.length > 0) {
    console.error(`[启动] 构建结束但仍缺少产物：${stillMissing.join(', ')}`);
    process.exit(1);
  }
  console.log('[启动] 构建完成，正在启动网关…');
}
