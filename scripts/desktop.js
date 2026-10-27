/**
 * 桌面版启动器
 *
 * 本机（或某些开发环境）设置了用户级环境变量 ELECTRON_RUN_AS_NODE=1，
 * 它会让 electron.exe 以纯 Node 模式运行（require('electron') 拿到的是 npm 包路径
 * 而不是内置 API，导致 app 为 undefined）。这里显式清除后再启动。
 *
 * 用法：node scripts/desktop.js
 */
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
// 关键：清除 ELECTRON_RUN_AS_NODE（包括大小写变体）
for (const key of Object.keys(process.env)) {
  if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') {
    delete process.env[key];
  }
}

const electronPkg = path.join(ROOT, 'node_modules', 'electron');
const exeCandidates = [
  path.join(electronPkg, 'dist', 'electron.exe'),
  path.join(electronPkg, 'dist', 'Electron.exe'),
];
const exe = exeCandidates.find((p) => fs.existsSync(p));
if (!exe) {
  console.error('未找到 Electron 可执行文件，请先执行：cmd /c "npm install" 并确保 postinstall 下载完成');
  console.error('（如果 node_modules/electron/dist 为空，可运行：node node_modules/electron/install.js）');
  process.exit(1);
}

const args = ['.', ...process.argv.slice(2)];
const child = spawn(exe, args, {
  cwd: ROOT,
  stdio: 'inherit',
  env: process.env,
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
