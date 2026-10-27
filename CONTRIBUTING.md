# 贡献指南

感谢你想参与！下面是一些实际能帮上忙的方向。

---

## 最需要帮忙的事

按优先级排列：

| 优先级 | 方向 | 说明 |
|---|---|---|
| **高** | **真实 MOD 素材验证** | 用 MO / 其他 MOD 的真实素材跑一遍各功能，报告哪里不对 |
| **高** | **格式边界情况** | 特殊 SHP（大尺寸/非标准）、异常 MIX、罕见 PAL |
| **中** | **i18n 补全** | 把界面文案抽到词典（现在只有骨架） |
| **中** | **骨骼动画的真实素材测试** | 用真实拆分好的角色部件验证烘焙效果 |
| **低** | **性能优化** | 大 VXL 渲染、大图拆分 |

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

**改前端（`web/`）不需要重新编译**，直接刷新浏览器。但**记得改 `web/index.html` 里的 `?v=NN`**（缓存破坏），否则可能看到旧代码。

---

## 代码约定

### 语言

- **注释、错误信息、文档：简体中文**
- 变量名、函数名、API 名：英文
- 提交信息：中文或英文都可以

### TypeScript

- 编译目标 CommonJS（`tsconfig.json` 里配好了）
- 不用 `any` 除非必要（现有的 `any` 大多是 JSON 解析处）
- 导出用 `export function` / `export interface`

### 前端

- **无框架**：原生 DOM + Canvas
- **不用构建工具**：改完刷新即生效
- 模块用 IIFE 挂到 `window.RA2.modules`
- 工具函数在 `RA2.util`（`U.el` / `U.toast` / `U.log` 等）

### 格式相关

**改格式代码时请附上验证依据**：

```
✅ 好的提交：
  "修复 VXL tailer 的 compact 变体解析（用 xv-24.vxl 验证，段数 4 → 正确）"

❌ 不好的提交：
  "修复 VXL 解析"
```

---

## 测试

```powershell
npm test                          # 单元测试（147 项）
node scripts/final-acceptance.js  # 端到端（需要服务在跑）
node scripts/verify-style.js      # 风格取样专项
node scripts/verify-tmp.js        # TMP 专项
```

**新增功能请同时加测试**：
- 纯算法 → 加到 `scripts/verify-*.js` 或 `test/`
- API / 界面 → 加到 `scripts/final-acceptance.js`

---

## 提交规范

```
<type>: <简短描述>

<可选：详细说明>
```

| type | 含义 |
|---|---|
| `feat` | 新功能 |
| `fix` | 修 bug |
| `docs` | 文档 |
| `refactor` | 重构（不改行为） |
| `test` | 测试 |
| `chore` | 构建/依赖 |

**例子**：

```
feat: 骨骼动画支持上传部件图

- 新增 /api/skel/upload-part
- 前端加「上传部件图」按钮
- 实测 6 个部件全部绑定成功
```

---

## 关于「逆向格式」

这个项目的大量代码来自**逆向分析**。提交格式相关代码时请注意：

1. **不要提交游戏原版文件**（`.mix` / `.shp` / `.pal` 等）
2. **不要提交商业工具的反编译产物**
3. **`test/fixtures/` 只放格式验证必需的最小样本**（单帧 SHP、256 色 PAL）
4. **说明你的验证方法**（用什么文件、观察到什么）

---

## 行为准则

- 友善、就事论事
- 不接受「伸手党」式的催促（这是业余项目）
- 不讨论盗版、破解、外挂

---

## 提问前

1. 先看 [README](README.md) 的「已知限制」
2. 再看 [docs/](docs/) 里对应文档
3. 还是没答案，开 issue 时请附：
   - 你的操作系统 + Node 版本
   - 复现步骤
   - 报错信息（截图或文本）
   - 涉及的素材类型（不要上传原版文件）
