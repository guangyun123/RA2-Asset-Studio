# 开发笔记

> 本项目由**个人维护**，**不接受 Pull Request**。
> 这份文档是我自己的备忘，记录环境、约定和验证方法。

---

## 开发环境

```powershell
git clone <repo>
cd RA2-Asset-Studio
npm install

# 编译（改了 src/ 之后必须重编）
.\node_modules\.bin\tsc.cmd -p tsconfig.json

# 启动 Web 版
node dist/src/cli.js web
```

**改前端（`web/`）不需要重新编译**，直接刷新浏览器。

⚠ **改完 `web/` 记得改 `web/index.html` 里的 `?v=NN`**（缓存破坏），否则浏览器会加载旧代码，看到假象。

---

## 代码约定

### 语言

- **注释、错误信息、文档：简体中文**
- 变量名、函数名、API 名：英文

### TypeScript

- 编译目标 CommonJS（`tsconfig.json` 里配好了）
- 不用 `any` 除非必要（现有的 `any` 大多是 JSON 解析处）
- 导出用 `export function` / `export interface`

### 前端

- **无框架**：原生 DOM + Canvas
- **不用构建工具**：改完刷新即生效
- 模块用 IIFE 挂到 `window.RA2.modules`
- 工具函数在 `RA2.util`（`U.el` / `U.toast` / `U.log` 等）
- `U.log(container, text, kind)` **三个参数**——少传容器会让字符串当 DOM 容器，报 `appendChild is not a function`

### 格式相关

**改格式代码时附上验证依据**：

```
✅ 好的提交信息：
  "修复 VXL tailer 的 compact 变体解析（用 xv-24.vxl 验证，段数 4 → 正确）"

❌ 不好的：
  "修复 VXL 解析"
```

---

## 测试

```powershell
npm test                          # 单元测试（168 项）
node scripts/final-acceptance.js  # 端到端（需要服务在跑）
node scripts/verify-style.js      # 风格取样专项
node scripts/verify-tmp.js        # TMP 专项
```

**新增功能同时加测试**：
- 纯算法 → `scripts/verify-*.js` 或 `test/`
- API / 界面 → `scripts/final-acceptance.js`

### 打包后必须实测打包版

开发版正常 **不代表** 打包版正常。踩过的坑：

| 坑 | 原因 |
|---|---|
| **调色板扫不到 `out/pal`** | `PROJECT_ROOT` 写死 `resolve(__dirname,'..','..','..')`，打包版多一层 `resources/app/` |
| **VXL 渲染全黑** | 调色板只找一处路径，打包版里不存在 → 退回全黑调色板 |
| **设置重启后丢失** | 后端每次随机端口，`localStorage` 按 origin 隔离 → 改成固定 7799 |

**结论**：`PROJECT_ROOT` 必须**向上找 `package.json`**，不能写死 `..` 的层数。

---

## 关于「逆向格式」

这个项目大量代码来自**逆向分析**。自查清单：

1. **仓库里不放游戏原版文件**（`.mix` / `.shp` / `.pal` 等）
2. **不放商业工具的反编译产物**
3. **`test/fixtures/` 只放格式验证必需的最小样本**（单帧 SHP、256 色 PAL）
4. **每次改格式代码都记下验证方法**（用什么文件、观察到什么）

---

## 目录结构

```
src/          服务端 TypeScript（编译到 dist/）
web/          前端（原生 JS + Canvas，不用构建）
electron/     Electron 主进程
scripts/      构建 / 打包 / 验证脚本
docs/         功能文档（FORMATS / API / ART-INI …）
test/         单元测试 + fixtures
out/          运行时产物（按功能分 19 个子目录，启动时自动建）
```

**`out/` 分类**：
```
out/shp/（含 export、split）  out/pal/     out/mix/（含 extract）
out/anim/  out/skel/  out/map/  out/cameo/  out/style/
out/batch/ out/pixel/ out/render/ out/png/ out/vxl/
out/mcp/   out/tmp/   out/user-image/
```
配置文件在 `out/` 根：`config.json` / `ai-config.json` / `ai-sessions.json`