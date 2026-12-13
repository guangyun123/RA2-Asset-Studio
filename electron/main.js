/**
 * 红警2素材工坊 - Electron 桌面主进程
 *
 * 启动内置 HTTP 服务（随机空闲端口），再用 BrowserWindow 加载本地 Web UI。
 * 桌面版与 Web 版共用同一套后端与前端，无功能差异。
 */
const electronRaw = require('electron');
// 防御：若以 Node 模式运行（ELECTRON_RUN_AS_NODE=1），require('electron') 返回的是 npm 包路径字符串
if (typeof electronRaw === 'string' || !electronRaw || typeof electronRaw.app === 'undefined') {
  console.error(
    '\n[红警2素材工坊] 当前不是以 Electron 主进程运行（ELECTRON_RUN_AS_NODE 可能被设置）。\n' +
      '请使用 start-desktop.cmd 或 npm run desktop 启动桌面版。\n'
  );
  process.exit(1);
}
const { app, BrowserWindow, shell, Menu, dialog, ipcMain } = electronRaw;
const path = require('node:path');
const fs = require('node:fs');

let mainWindow = null;
let backendPort = 0;

/** 启动编译后的内置服务，返回实际端口 */
/**
 * 等待后端 HTTP 真正可用（健康检查重试）。
 * 只 spawn 完就拿端口去 loadURL 会偶发 ERR_ABORTED，尤其是首次启动/慢磁盘/杀毒扫描时。
 */
async function waitForBackend(port, timeoutMs = 20000) {
  const started = Date.now();
  const url = `http://127.0.0.1:${port}/api/health`;
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
    } catch {
      // 服务还没监听：等下一轮
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function startBackend() {
  const serverPath = path.join(__dirname, '..', 'dist', 'src', 'server', 'index.js');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod = require(serverPath);
  const config = mod.defaultConfig();

  // 优先用固定端口。原因：页面 origin 是 http://127.0.0.1:<port>，
  // 而 localStorage 按 origin 隔离 —— 端口一变，用户的快捷键/语言/「不再显示说明」
  // 就全丢了。固定端口让这些设置能跨启动保留。
  //
  // 注：startServer 内部对 EADDRINUSE 会自动 +1 重试（见 src/server/index.ts），
  // 只有"同时开两个实例"这种少见情况下端口才会漂移。
  const PREFERRED_PORT = 7799;
  const { port } = await mod.startServer(PREFERRED_PORT, config);

  const ready = await waitForBackend(port);
  if (!ready) {
    throw new Error(`后端服务在 20 秒内没有就绪（端口 ${port}）`);
  }
  return port;
}

function buildMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        { label: '刷新页面', accelerator: 'F5', click: () => mainWindow && mainWindow.reload() },
        { type: 'separator' },
        {
          label: '在浏览器中打开',
          click: () => shell.openExternal(`http://127.0.0.1:${backendPort}/`),
        },
        { label: '打开素材根目录', click: () => shell.openPath(path.join(__dirname, '..')) },
        { type: 'separator' },
        {
          label: '设置…',
          accelerator: 'CmdOrCtrl+,',
          click: () => {
            if (!mainWindow) return;
            mainWindow.webContents.executeJavaScript(
              "window.RA2 && RA2.modules && RA2.modules.settings ? (RA2.modules.settings.open(), true) : false"
            );
          },
        },
        { type: 'separator' },
        { type: 'separator' },
        { label: '退出', role: 'quit' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '刷新' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于',
          click: () => {
            // 版本从 package.json 读，避免硬编码过期
            let ver = '0.3.0';
            try {
              ver = JSON.parse(fs.readFileSync(require('node:path').join(__dirname, '..', 'package.json'), 'utf8')).version || ver;
            } catch (_) { /* 忽略 */ }
            const repoUrl = 'https://github.com/guangyun123/RA2-Asset-Studio';
            dialog
              .showMessageBox(mainWindow, {
                type: 'info',
                title: '关于 红警2素材工坊',
                message: '红警2素材工坊 RA2 Asset Studio',
                detail:
                  '版本：' + ver + '\n' +
                  '制作人：GuangYun\n' +
                  '许可证：MIT\n\n' +
                  'SHP / VXL / HVA / VPL / PAL / MIX / TMP\n' +
                  '素材制作平台（10 个面板）\n\n' +
                  'Web UI + MCP(stdio/HTTP) 双形态\n' +
                  '内置 AI 助手：多模态看图 · 会话持久化 · 工具调用\n\n' +
                  '开源仓库（欢迎 Fork，不接受 PR）：\n' +
                  repoUrl + '\n\n' +
                  '格式知识参考了 OS SHP Builder / VXLSE III / HVA Builder 等开源工具。\n' +
                  '游戏素材版权属于 EA / Westwood。',
                buttons: ['打开开源仓库', '关闭'],
                defaultId: 1,
                cancelId: 1,
                noLink: true,
              })
              .then((r) => {
                if (r.response === 0) shell.openExternal(repoUrl);
              });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * 带重试的页面加载。
 *
 * 为什么要重试：Electron 偶尔会在后端刚 ready、但 TCP 监听还没完全
 * 稳定的瞬间发起 loadURL，Chromium 侧就报 ERR_ABORTED (-3)。
 * 这是竞态，不是错误——重试 2~3 次基本必成。
 */
async function loadWithRetry(win, url, tries = 3) {
  let lastErr = null;
  for (let i = 1; i <= tries; i++) {
    try {
      await win.loadURL(url);
      if (i > 1) console.log(`[启动] 第 ${i} 次加载成功`);
      return;
    } catch (e) {
      lastErr = e;
      const msg = e && e.message ? e.message : String(e);
      console.warn(`[启动] 加载失败（第 ${i}/${tries} 次）: ${msg}`);
      if (i < tries) {
        await new Promise((r) => setTimeout(r, 600 * i));
      }
    }
  }
  throw lastErr;
}

async function createWindow() {
  backendPort = await startBackend();
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    title: '红警2素材工坊 RA2 Asset Studio',
    backgroundColor: '#0d1117',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: require('node:path').join(__dirname, 'preload.js'),
    },
  });
  await loadWithRetry(mainWindow, `http://127.0.0.1:${backendPort}/`);
  // 禁止浏览器级页面缩放（Ctrl +/-/0 与 Ctrl+滚轮），统一使用面板内缩放控件，
  // 避免「界面缩放」与「视图缩放」割裂。
  // 禁用浏览器级（Chromium）页面缩放，界面缩放改由页面内的「界面缩放」控件接管
  // （Ctrl +/-/0 在页面里映射到应用内缩放，避免与切片缩放割裂）。
  mainWindow.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  // 外部链接交给系统浏览器，本地地址留在窗口内
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`http://127.0.0.1:${backendPort}`)) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

// 界面缩放：页面通过 preload 的 IPC 请求，主进程执行真正的页面缩放（布局会正确重排）
ipcMain.on('ra2-set-zoom', (event, factor) => {
  const f = Math.max(0.8, Math.min(1.6, Number(factor) || 1));
  try {
    event.sender.setZoomFactor(f);
  } catch (e) {
    /* 忽略 */
  }
});
ipcMain.on('ra2-get-zoom', (event) => {
  try {
    event.returnValue = event.sender.getZoomFactor();
  } catch (e) {
    event.returnValue = 1;
  }
});
// 打开目录（资源管理器），用于「打开输出文件夹」
ipcMain.on('ra2-open-path', (event, dir) => {
  const target = String(dir || '').trim();
  if (!target) return;
  shell.openPath(target).catch(() => {
    /* 忽略：目录不存在等情况由页面提示 */
  });

});

// 选目录（给「设置游戏目录」用）——Electron 原生目录选择器
ipcMain.handle('ra2-pick-dir', async (_event, opts) => {
  if (!mainWindow) return null;
  const o = opts || {};
  try {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: o.title || '选择目录',
      defaultPath: o.defaultPath || undefined,
      properties: ['openDirectory'],
    });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  } catch (_) {
    return null;
  }
});

// 退出软件（页面上的「我不明白（退出）」按钮用）
ipcMain.on('ra2-quit', () => {
  app.quit();
});

app.whenReady().then(async () => {
  buildMenu();
  try {
    await createWindow();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    dialog.showErrorBox(
      '红警2素材工坊启动失败',
      msg + '\n\n可能的原因：\n' +
      '· 端口被占用（关掉其它工坊窗口后重试）\n' +
      '· 后端服务启动超时（检查是否有杀毒软件拦截）\n' +
      '\n可以试着再打开一次。'
    );
    app.quit();
  }
});

app.on('window-all-closed', () => {
  app.quit();
});

app.on('activate', () => {
  if (!mainWindow) createWindow();
});
