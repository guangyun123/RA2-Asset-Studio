# 开源路线图（Open Source Roadmap）

> 目标：把这个工具整理成一个可以公开分享的开源项目。
> 现状：**材料已备好**（`.gitignore` / `LICENSE`），随时可以按下面步骤上传 GitHub。
> 作者：GuangYun · 许可证：MIT

---

## 一、开源前必须做的事

### 1. 不要提交的内容（已在 `.gitignore` 排除）

| 目录 / 文件 | 原因 |
|---|---|
| `node_modules/` | 依赖，别人 `npm install` 自己装 |
| `dist/` | 构建产物，别人 `npx tsc` 自己编 |
| `release/` | 400MB 打包产物 |
| `out/` | 导出/测试产物 |
| `test/fixtures/` | **从游戏里提取的参考素材**，版权属于厂商，不能随仓库分发 |
| `test/output/` | 测试产物 |

> `test/fixtures/` 被排除后，别人 clone 下来跑测试会缺样本。
> 解决办法：在 README 里写一句「测试样本请从自己的游戏目录提取」，或者提供 `scripts/make-fixtures.js`
> 让用户指向自己的游戏目录自动生成（后续可做）。

### 2. 检查有没有硬编码的个人路径

已经确认：源码里没有写死 `<项目目录>` 或 `<游戏目录>\...`（都是命令行参数或配置项）。
发布前可以再刷一遍：

```powershell
Select-String -Path src\**\*.ts,web\js\*.js -Pattern 'D:\\lijia|D:\\xlzj|C:\\Users' 
```

## 二、GitHub 上传步骤（从零开始，照着做即可）

### 第 0 步：装 Git

1. 打开 <https://git-scm.com/download/win>
2. 下载 64-bit 安装包，一路默认「下一步」安装完
3. 装完后打开 PowerShell，输入 `git --version`，能显示版本号就成功

> 不想用命令行也可以装 **GitHub Desktop**（<https://desktop.github.com/>），图形界面点按钮上传。

### 第 1 步：注册 GitHub 账号

1. 打开 <https://github.com>
2. 点 **Sign up**，填邮箱、密码、用户名（比如 `GuangYun`）
3. 验证邮箱

### 第 2 步：在 GitHub 上创建仓库

1. 登录后点右上角 **+** → **New repository**
2. 填写：
   - **Repository name**：`ra2-asset-studio`（或你喜欢的名字）
   - **Description**：`红警2素材工坊 - SHP/VXL/HVA/VPL/PAL/MIX 素材制作工具（Web UI + MCP）`
   - **Public**（公开）✓
   - **不要**勾选 "Add a README file"（本地已经有）
   - **不要**选 .gitignore / license 模板（本地已有）
3. 点 **Create repository**
4. 记下页面显示的仓库地址，形如：`https://github.com/GuangYun/ra2-asset-studio.git`

### 第 3 步：本地初始化并提交

在项目目录 `<项目目录>` 打开 PowerShell，依次执行：

```powershell
# 1) 初始化仓库
git init

# 2) 设置提交者信息（第一次用 Git 需要）
git config user.name "GuangYun"
git config user.email "你的GitHub邮箱"

# 3) 把文件加入暂存区（.gitignore 会自动排除不该传的）
git add .

# 4) 首次提交
git commit -m "initial commit: 红警2素材工坊 v0.1.0"

# 5) 关联远程仓库（换成你自己的地址）
git remote add origin https://github.com/GuangYun/ra2-asset-studio.git

# 6) 推送（第一次会弹窗要求登录授权）
git push -u origin main
```

> 如果第 6 步提示分支名不是 main，先执行 `git branch -M main` 再 push。
> 如果提示需要认证：GitHub 现在不接受密码，要用 **Personal Access Token**
> （GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic) → Generate new token，
> 勾选 `repo` 权限，复制生成的 token，粘贴到密码位置）。

### 第 4 步：以后每次更新

```powershell
git add .
git commit -m "描述这次改了什么"
git push
```

## 三、仓库里放什么（建议结构）

```
ra2-asset-studio/
├── README.md              ← 项目介绍、功能清单、使用方法
├── LICENSE                ← MIT 许可证（含素材版权说明）
├── .gitignore
├── package.json
├── tsconfig.json
├── src/                   ← TypeScript 源码（格式层 + 服务端 + MCP）
├── web/                   ← 前端界面（原生 JS + Canvas，无需构建）
├── electron/              ← 桌面壳
├── docs/                  ← 格式文档、逆向笔记、本路线图
├── scripts/               ← 打包 / 测试脚本
└── test/                  ← 单元测试（不含 fixtures）
```

## 四、README 里建议强调的卖点

- 纯本地、离线可用，不需要联网
- 覆盖 RA2/YR 全套素材格式（SHP / VXL / HVA / VPL / PAL / MIX）
- 内置 **MCP 服务**（stdio + HTTP），AI 可以直接调用工具生成/编辑素材
- 桌面包 + Web 版双形态，开箱即用

## 五、后续可做（开源后优先级）

1. **HVA 编辑**：当前只能读 + 从 VXL 导出，还不能逐段改矩阵
2. **MIX 打包**：把做好的 vxl/hva/shp 打进一个 MIX
3. **单位配置生成**：根据素材生成 `art.ini` / `rules.ini` 片段
4. **测试样本生成器**：`scripts/make-fixtures.js`，让新用户从自己的游戏目录生成测试样本
5. **界面主题**：浅色主题 / 高对比度选项
6. **英文界面**：面向国际 mod 社区
