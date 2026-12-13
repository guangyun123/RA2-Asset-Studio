/**
 * 便携版打包脚本（不依赖 electron-builder）
 *
 * 产物：release/RA2-Asset-Studio/
 *   ├── electron.exe          ← 双击启动
 *   ├── *.dll / *.pak ...     ← Electron 运行时
 *   ├── resources/app/        ← 应用代码（dist/web/electron/docs）
 *   └── 启动说明.txt
 *
 * 用法：node scripts/pack-desktop.js
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'release', 'RA2-Asset-Studio');
const ELECTRON_DIST = path.join(ROOT, 'node_modules', 'electron', 'dist');
const APP_DIR = path.join(OUT, 'resources', 'app');

/** 可选内容（默认不带）：docs 开发文档 / scripts 维护脚本 */
const ARGS = process.argv.slice(2);
const WITH_DOCS = ARGS.includes('--with-docs');
const WITH_SCRIPTS = ARGS.includes('--with-scripts');

function copyDir(src, dst, skip = []) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip.includes(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d, skip);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function sizeOf(dir) {
  let total = 0;
  const walk = (p) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, e.name);
      if (e.isDirectory()) walk(full);
      else total += fs.statSync(full).size;
    }
  };
  walk(dir);
  return total;
}

function main() {
  if (!fs.existsSync(path.join(ELECTRON_DIST, 'electron.exe'))) {
    console.error('未找到 Electron 运行时，请先安装：cmd /c "npm install"，并确保 node_modules/electron/dist 完整。');
    console.error('如缺失可执行：node node_modules/electron/install.js');
    process.exit(1);
  }
  if (!fs.existsSync(path.join(ROOT, 'dist', 'src', 'cli.js'))) {
    console.error('未找到编译产物 dist/，请先执行：npx tsc -p tsconfig.json');
    process.exit(1);
  }

  console.log('清理旧产物...');
  fs.rmSync(OUT, { recursive: true, force: true });

  console.log('复制 Electron 运行时...');
  copyDir(ELECTRON_DIST, OUT);

  // 移除默认应用壳，避免解析歧义
  const defaultApp = path.join(OUT, 'resources', 'default_app.asar');
  if (fs.existsSync(defaultApp)) fs.rmSync(defaultApp, { force: true });

  console.log('复制应用代码...');
  copyDir(path.join(ROOT, 'dist'), path.join(APP_DIR, 'dist'), ['test']); // 测试产物不打包
  copyDir(path.join(ROOT, 'web'), path.join(APP_DIR, 'web'));
  copyDir(path.join(ROOT, 'electron'), path.join(APP_DIR, 'electron'));
  // docs / scripts 默认**不**打包：
  //   · docs 是开发与逆向文档（含 FORMATS / RENDER-ALGO / MIX-HASH 等逆向报告），
  //     运行时零引用（web 里唯一提到它的链接也是死链），发给最终用户只是噪音
  //   · scripts 需要 Node 才能跑，便携版没有 Node 环境
  // 需要时显式加参数：node scripts/pack-desktop.js --with-docs --with-scripts
  if (WITH_DOCS) {
    console.log('  + docs（--with-docs）');
    copyDir(path.join(ROOT, 'docs'), path.join(APP_DIR, 'docs'));
  }
  if (WITH_SCRIPTS) {
    console.log('  + scripts（--with-scripts）');
    copyDir(path.join(ROOT, 'scripts'), path.join(APP_DIR, 'scripts'));
  }
  fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(APP_DIR, 'README.md'));
  // 开源材料随包分发（许可证是必须的，MIT 要求保留版权声明）
  if (fs.existsSync(path.join(ROOT, 'LICENSE'))) {
    fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(APP_DIR, 'LICENSE'));
  }

  // 精简运行时 package.json
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const runtimePkg = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    main: 'electron/bootstrap.js',
    type: pkg.type,
  };
  fs.writeFileSync(path.join(APP_DIR, 'package.json'), JSON.stringify(runtimePkg, null, 2));

  // 启动说明
  const readme = `红警2素材工坊 RA2 Asset Studio ${pkg.version}
================================================

【推荐启动方式】
  双击 "启动桌面版.cmd"（或桌面快捷方式"红警2素材工坊"）。

  原因：本机若设置了环境变量 ELECTRON_RUN_AS_NODE=1（部分开发工具会设置），
  直接双击 electron.exe 会让它以纯 Node 模式运行而立即退出。
  "启动桌面版.cmd" 会先清除该变量再启动，任何环境下都能正常打开。

【其他信息】
  1. 桌面版自带本地服务（随机空闲端口），无需联网。
  2. 首次启动若提示安全警告，选择"更多信息 → 仍要运行"。
  3. 素材样本从哪里读：
     - 第一次打开时，请到「设置 → 素材目录」填你自己的红警2 / Mental Omega 游戏目录
     - 本安装包不自带任何游戏素材（版权原因）
  4. 如需 MCP 服务（让 AI 创作素材），请使用源码目录：node dist/src/cli.js mcp

目录说明：
  resources/app/dist       格式引擎与 HTTP/MCP 服务（编译产物）
  resources/app/web        Web UI 前端
  resources/app/README.md  功能说明与常见问题

（格式规格与逆向报告只在源码仓库的 docs/ 里，安装包内不再附带）
`;
  fs.writeFileSync(path.join(OUT, '启动说明.txt'), readme, 'utf8');

  // 专用启动器（清除 ELECTRON_RUN_AS_NODE，规避 Node 模式）
  const launcher = `@echo off
chcp 65001 >nul
cd /d "%~dp0"
set ELECTRON_RUN_AS_NODE=
start "" "electron.exe"
`;
  fs.writeFileSync(path.join(OUT, '启动桌面版.cmd'), launcher, 'utf8');

  // 注意：不复制 test/fixtures —— 那里是《红色警戒2》的原版素材（EA/Westwood 版权），
  // 不应随安装包公开分发。用户首次打开请在「设置 → 素材目录」里指向自己的游戏目录。

  // 统一文件修改时间：Electron 官方包里的运行时文件是 1980-01-01（ZIP 纪元起点），
  // 看着像"坏文件"，这里全改成打包时间（不影响运行）。
  try {
    const now = new Date();
    const touchAll = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const fp = path.join(dir, e.name);
        if (e.isDirectory()) touchAll(fp);
        else { try { fs.utimesSync(fp, now, now); } catch (_) { /* 忽略 */ } }
      }
    };
    touchAll(OUT);
    console.log('已统一文件时间戳（1980 → 当前时间）');
  } catch (_) { /* 忽略 */ }

  const size = sizeOf(OUT);
  console.log(`\n打包完成: ${OUT}`);
  console.log(`总大小: ${(size / 1024 / 1024).toFixed(1)} MB`);
  console.log(`启动: ${path.join(OUT, 'electron.exe')}`);
}

main();
