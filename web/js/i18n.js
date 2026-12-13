/* =========================================================================
   i18n.js — 国际化骨架

   用法：
     RA2.i18n.t('menu.file')              → 当前语言的文案（找不到回退 key）
     RA2.i18n.setLang('en-US')            → 切换语言（存 localStorage，刷新后保持）
     RA2.i18n.apply(root)                 → 把 root 下所有 [data-i18n] 元素替换成译文

   约定：
   · data-i18n="key"          替换 textContent
   · data-i18n-title="key"    替换 title 属性
   · data-i18n-ph="key"       替换 placeholder 属性

   目前先覆盖「菜单 / 设置 / 常用按钮」，其余文案维持中文（后续逐步补全）。
   ========================================================================= */
(function (RA2) {
  'use strict';

  const STORAGE_KEY = 'ra2.lang';
  const LANGS = [
    { id: 'zh-CN', label: '简体中文' },
    { id: 'en-US', label: 'English' },
  ];

  const DICT = {
    'zh-CN': {
      'menu.file': '文件',
      'menu.view': '视图',
      'menu.help': '帮助',
      'menu.settings': '设置…',
      'app.title': '红警2素材工坊',
      'tab.dashboard': '总览',
      'tab.shp': 'SHP 动画',
      'tab.vxl': 'VXL 体素',
      'tab.hva': 'HVA 动画',
      'tab.pal': '调色板',
      'tab.mix': 'MIX 容器',
      'tab.render': '渲染出图',
      'tab.tmp': 'TMP 地形',
      'tab.skel': '骨骼动画',
      'tab.style': '风格取样',
      'tab.csf': 'CSF 文本',
      'header.settings': '⚙ 设置',
      'header.advanced': '⚙ 高级',
      'common.experimental': '实验性',
      'settings.title': '设置',
      'settings.tab.shortcuts': '快捷键',
      'settings.tab.language': '语言',
      'settings.tab.about': '关于',
      'settings.shortcut.hint': '点击按键框后按下新的组合键即可重新绑定；Esc 取消，Delete 清空。',
      'settings.shortcut.reset': '恢复默认',
      'settings.shortcut.resetAll': '全部恢复默认',
      'settings.language.hint': '切换后界面文案立即更新（部分面板的说明文字仍在补全中）。',
      'settings.close': '关闭',
      'settings.saved': '设置已保存',
      'action.view.pan': '平移画布（按住 + 拖拽）',
      'action.view.zoomIn': '放大',
      'action.view.zoomOut': '缩小',
      'action.view.zoomFit': '适应窗口',
      'action.view.wheelPan': '滚轮平移',
      'action.view.wheelPanH': 'Shift + 滚轮水平平移',
      'action.view.wheelZoom': 'Alt/Ctrl + 滚轮缩放',
      'action.edit.undo': '撤销',
      'action.edit.redo': '重做',
      'action.edit.save': '保存',
      'action.edit.saveAs': '另存为',
      'action.edit.delete': '删除',
      'action.tool.brush': '画笔',
      'action.tool.eraser': '橡皮',
      'action.tool.fill': '填充',
      'action.tool.picker': '吸管',
      'action.anim.play': '播放 / 暂停',
      'action.anim.prev': '上一帧',
      'action.anim.next': '下一帧',
    },
    'en-US': {
      'menu.file': 'File',
      'menu.view': 'View',
      'menu.help': 'Help',
      'menu.settings': 'Settings…',
      'app.title': 'RA2 Asset Studio',
      'tab.dashboard': 'Overview',
      'tab.shp': 'SHP Anim',
      'tab.vxl': 'VXL Voxel',
      'tab.hva': 'HVA Anim',
      'tab.pal': 'Palette',
      'tab.mix': 'MIX Archive',
      'tab.render': 'Render',
      'tab.tmp': 'TMP Terrain',
      'tab.skel': 'Skeleton Anim',
      'tab.style': 'Style Sample',
      'header.settings': '⚙ Settings',
      'header.advanced': '⚙ Advanced',
      'common.experimental': 'Experimental',
      'settings.title': 'Settings',
      'settings.tab.shortcuts': 'Shortcuts',
      'settings.tab.language': 'Language',
      'settings.tab.about': 'About',
      'settings.shortcut.hint': 'Click a key box, then press the new combo. Esc cancels, Delete clears.',
      'settings.shortcut.reset': 'Reset',
      'settings.shortcut.resetAll': 'Reset all',
      'settings.language.hint': 'UI text updates immediately (some panel descriptions are still being translated).',
      'settings.close': 'Close',
      'settings.saved': 'Settings saved',
      'action.view.pan': 'Pan canvas (hold + drag)',
      'action.view.zoomIn': 'Zoom in',
      'action.view.zoomOut': 'Zoom out',
      'action.view.zoomFit': 'Fit to window',
      'action.view.wheelPan': 'Wheel pan',
      'action.view.wheelPanH': 'Shift + wheel horizontal pan',
      'action.view.wheelZoom': 'Alt/Ctrl + wheel zoom',
      'action.edit.undo': 'Undo',
      'action.edit.redo': 'Redo',
      'action.edit.save': 'Save',
      'action.edit.saveAs': 'Save as',
      'action.edit.delete': 'Delete',
      'action.tool.brush': 'Brush',
      'action.tool.eraser': 'Eraser',
      'action.tool.fill': 'Fill',
      'action.tool.picker': 'Color picker',
      'action.anim.play': 'Play / Pause',
      'action.anim.prev': 'Previous frame',
      'action.anim.next': 'Next frame',
    },
  };

  let current = 'zh-CN';
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && DICT[saved]) current = saved;
  } catch (_) {
    /* 忽略 */
  }

  function t(key, fallback) {
    const table = DICT[current] || DICT['zh-CN'];
    if (table && Object.prototype.hasOwnProperty.call(table, key)) return table[key];
    const zh = DICT['zh-CN'];
    if (zh && Object.prototype.hasOwnProperty.call(zh, key)) return zh[key];
    return fallback != null ? fallback : key;
  }

  function setLang(lang) {
    if (!DICT[lang]) return false;
    current = lang;
    try {
      localStorage.setItem(STORAGE_KEY, lang);
    } catch (_) {
      /* 忽略 */
    }
    apply(document);
    document.documentElement.setAttribute('lang', lang);
    return true;
  }

  function apply(root) {
    const host = root || document;
    host.querySelectorAll('[data-i18n]').forEach(function (el) {
      el.textContent = t(el.getAttribute('data-i18n'));
    });
    host.querySelectorAll('[data-i18n-title]').forEach(function (el) {
      el.title = t(el.getAttribute('data-i18n-title'));
    });
    host.querySelectorAll('[data-i18n-ph]').forEach(function (el) {
      el.placeholder = t(el.getAttribute('data-i18n-ph'));
    });
  }

  RA2.i18n = {
    t: t,
    setLang: setLang,
    apply: apply,
    get lang() {
      return current;
    },
    LANGS: LANGS,
  };
})(window.RA2 = window.RA2 || {});
