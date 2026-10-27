/**
 * Electron 引导器（自愈）
 *
 * 背景：本机用户环境变量里存在 ELECTRON_RUN_AS_NODE=1（部分开发工具会设置），
 * 它会让 electron.exe 以纯 Node 模式运行——此时 require('electron') 返回的是
 * npm 包路径字符串而不是内置 API，窗口无法创建。
 *
 * 处理：
 *   1. 正常（Electron 模式）→ 直接加载 main.js
 *   2. 检测到 Node 模式 → 清除该环境变量后重新 spawn 自己（干净 Electron 进程），
 *      父进程等待子进程退出。对用户完全透明，双击 electron.exe 即可。
 */
let electronRaw = null;
try {
  electronRaw = require('electron');
} catch {
  // 打包版没有 node_modules：以 Node 模式运行时 require('electron') 会直接抛错，
  // 说明当前不是 Electron 主进程，需要自愈重启。
  electronRaw = null;
}

function isElectronMain() {
  return !!electronRaw && typeof electronRaw === 'object' && typeof electronRaw.app !== 'undefined';
}

if (!isElectronMain()) {
  // 以 Node 模式运行：自愈重启
  const { spawn } = require('node:child_process');
  const path = require('node:path');
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[key];
  }
  const child = spawn(process.execPath, [__filename], {
    env,
    stdio: 'inherit',
    cwd: path.join(__dirname, '..'),
  });
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 0);
  });
  return;
}

require('./main.js');
