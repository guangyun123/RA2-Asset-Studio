/**
 * Electron preload：向页面暴露最小化的桌面能力
 *
 * 只暴露「界面缩放」相关接口（通过 IPC 交给主进程执行真正的页面缩放
 * webContents.setZoomFactor），避免 sandbox 下页面直接拿到 Node 能力。
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('ra2Desktop', {
  /** 设置界面缩放倍率（0.8 ~ 1.6），由主进程执行 webContents.setZoomFactor */
  setZoom: (factor) => ipcRenderer.send('ra2-set-zoom', Number(factor) || 1),
  /** 读取当前缩放倍率 */
  getZoom: () => ipcRenderer.sendSync('ra2-get-zoom'),
  /** 打开系统目录选择器，返回绝对路径；取消返回 null */
  pickDir: (opts) => ipcRenderer.invoke('ra2-pick-dir', opts || {}),
  /** 用系统文件管理器打开目录（Electron shell.openPath，比子进程 exec 可靠） */
  openPath: (dir) => ipcRenderer.send('ra2-open-path', String(dir || '')),
  /** 拖拽导入：从 File 对象拿到绝对路径（Electron 32+ 移除了 File.path，必须走 webUtils） */
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  /** 退出软件（主进程 app.quit） */
  quit: () => ipcRenderer.send('ra2-quit'),
  isDesktop: true,
});
