# 更新日志

## v0.2.0（2026-10-28）

### 新增

**所属色（House Color）渲染**
- SHP / VXL 面板各加一个「所属色」下拉，把调色板索引 16~31（RA2 的阵营重映射区间）替换成指定玩家色
- **22 个选项**：原始 / RA2 标准 8 色（gold / red / blue / green / orange / purple / pink / teal）/ 扩展 11 色（white / gray / black / brown / lime / cyan / magenta / darkred / darkblue / olive / navy / maroon）/ **自定义 RGB**
- 每个颜色自动展开成 **16 个色阶**（亮度 0.30 → 1.00，最后几档往白偏）
- **只改显示，不动文件**：SHP 走前端 LUT（瞬时），VXL 走后端 palette（重新渲染）
- 13 处渲染入口全部覆盖：`vxl/render`、`vxl/render-8`、`vxl/to-shp`、`shp/*`、`render/*`、`tile/*` 等

**影子预览**
- 部分 SHP（如 `yurix.shp`）文件头写 576 帧但后半段帧头全 0、数据区只装了前一半
- 勾选「影子预览」后，空帧复用 `index % 有效帧数` 的像素并染灰显示（对齐 SHP Builder 的推断行为）
- **默认关闭**，下拉旁有悬停说明「这是 SHP Builder 的推断行为，不是文件里真有数据」

### 修复

**空帧导致 `ImageData` 崩溃**
- 现象：打开 `yurix.shp` 翻到第 288 帧报 `加载失败：Failed to construct 'ImageData': The source width is zero or not a number`
- 根因：`codec.js` 的 `new ImageData(rgba, w, h)` 遇到 `w=0` / `h=0` 直接抛错，而缩略图条会一次性画 576 张
- 修法：`w<=0 || h<=0` 返回 1×1 全透明；解析器标记 `empty: true`；`/api/shp/frame` 返回占位 PNG（带 `X-Frame-Empty` 头）；缩略图与主画布画灰底斜线占位

**VXL 渲染全黑**
- 现象：打包版渲染任何 VXL 都是一片纯黑
- 根因：`defaultPalettePath` 只找 `VXL/vxlse/palettes/RA2/unittem.pal`，打包版里 `PROJECT_ROOT` 是 `resources/app`，那个目录不存在 → 回退到「全黑调色板」
- 修法：候选路径扩到 4 处（工具自带 / `test/fixtures` / `resources/app/test/fixtures` / 游戏目录）
- 实测：修复前渲染结果只有 **1 种颜色**（纯黑），修复后 **425 种**

**后端端口随机导致设置丢失**
- 现象：勾选「使用前说明」的「不再显示」后，重启又弹出来
- 根因：`startServer(0)` 每次启动分配随机端口，而 `localStorage` 按 origin 隔离 —— 换端口等于换一套存储，快捷键 / 语言设置同样会丢
- 修法：`electron/main.js` 改用固定端口 **7799**（冲突时 `startServer` 内部自动 +1）；说明状态双写 `localStorage` + 后端 `out/config.json` 的 `noticeDismissed`

### 已知限制

- `yurix.shp` 这类「后半段无数据」的 SHP，后一半只能靠「影子预览」显示推断结果
- 影子帧的实际像素数据并不在文件里（数据区实测只有前 288 帧的 289344 字节）

---
## v0.2.0（2026-10）

### 新增
- **8 方向 SHP 合成**：目录里 8 张方向图 → 一个游戏可用 SHP（方向优先、自动裁剪、调色板量化）
- **地图地块**：等距地块图集生成（16 种自动连接变体）、地图编辑器（铺地块/自动连接/导出 PNG）
- **HVA 旋转工具**：给角度 + 轴直接生成旋转矩阵，不用手填 12 个数
- **四元数补间**：帧间补间改用 slerp，大角度旋转不再"收缩"
- **3D 预览隔离段**：只看选中段渲染，方便确认哪块是哪个 section
- **VPL 编辑**：改调色板颜色与 sector 重映射并保存
- **批量导出**：目录级批量导出（SHP → PNG 序列 / VXL → 8 方向 PNG）
- **最近打开文件**：总览页快速回到上次处理的素材
- **MCP 工具扩到 33 个**：新增 hva_save / hva_export / art_ini / render_vxl_anim / mix_create / vxl_save_as / read_vpl_info / shp_make_alpha / compose_8dir / map_gen_tileset / map_render

### 修复
- **VXL tailer 变体**：默认改为 compact（92 字节）——原版 184 个 VXL 全部是 compact，之前默认 standard 导致游戏不认
- **法线默认值**：232 才是正朝上（之前误用 12，实际朝下偏斜）
- **AlphaImage 语义纠正**：它是光照贴图（127 中性、<127 变暗、>127 变亮），不是透明度；半透明请用 Translucency
- **调色板路径解析**：打包版渲染时找不到调色板（未按程序根目录解析）
- **HVA 面板折叠**：移入「⚙ 高级」开关，普通用户默认看不到

### 新增（由子代理并行完成）
- **TMP 地形格式**：完整逆向（菱形裁剪 900 像素 + 52 字节 tile 头 + Z 数据），`src/formats/tmp.ts` 解析/编码，139 个 .sno 样本 651 图块全通过、往返逐字节一致
- **Cameo 制作**：任意图 → 60×48 SHP/PCX（最近邻缩放、底色/边框、cameo.pal 量化），API + SHP 面板 UI + MCP
- **调色板增强**：批量调色（亮度/对比度/饱和度/色相/gamma）、渐变生成、最近色、量化合并、调色板比较、动画段识别、art.ini 调色板段导出
- **MCP 工具扩到 36 个**：+tmp_render / cameo_make / pal_batch

### 新增（实验性）
- **TMP 地形制作器**（`/api/tmp/make` + 「TMP 地形」面板）：图片 → 60×30 地形图块（缩放、量化到地形调色板、菱形裁剪、写出 TMP、回读渲染自检）
  - 标记【实验性】：仅 1×1 图块、平面地形（无斜坡/悬崖）；多图块/额外图像/Z 数据编辑留待后续
- **调色板动画 → SHP 多帧**（`/api/pal/anim/to-shp`）：把色带旋转「烘」成索引平移的多帧 SHP（原版引擎没有调色板循环，这是唯一能让它真动的方式）
- **TMP 游戏实测包**：`out/tmp/patch-isosnow.mix`（补丁 MIX）+ `out/tmp/测试说明.txt`（含备份与恢复步骤）

### 修复
- **桌面版启动失败 `ERR_ABORTED (-3)`**：`startBackend()` 之后新增健康检查重试（最多 20 秒轮询 `/api/health`），避免服务未就绪就 `loadURL`
- **TMP 地形颜色不对**：新增「目标场景」选择（温带/雪地/沙漠/城市/城市夜/月球），地形调色板必须与地图场景匹配（温带与雪地有 234/256 色不同）
- **SHP 无法保存成文件**：新增「保存 SHP」（整份所有帧写回）与「另存为…」；原「保存帧」改名「保存当前帧」以消除歧义
- **渲染出图没有 SHP 入口**：新增「SHP 8 方向工具」（把 SHP 按方向优先拆成 8 组 PNG，用于验证方向布局）

### 新增 / 修复
- **拖拽导入**：把 `.shp` 拖到 SHP 面板、`.vxl` 拖到 VXL 面板即可直接打开（拖入时面板高亮）；桌面版经 preload 的 `webUtils.getPathForFile` 取绝对路径，浏览器版会提示改用文件浏览
- **TMP 面板浏览按钮报错修复**：原代码调用了不存在的 `RA2.fileBrowser.pick`，改为嵌入式 `RA2.FileBrowser.create`（与 SHP/VXL 面板同一套）
- **桌面版启动失败 `ERR_ABORTED (-3)`**：`startBackend()` 后新增 `/api/health` 轮询重试（最多 20 秒）

### 新增
- **设置面板**（顶部「⚙ 设置」/ 菜单「文件 → 设置…」/ `Ctrl+,`）：19 项快捷键可视化改键（点击录制、单项重置、全部恢复默认）+ 语言切换（简体中文 / English）
- **PS 风格画布手势**：空格+拖拽平移、中键拖拽平移、滚轮垂直平移、Shift+滚轮水平平移、Alt/Ctrl+滚轮以鼠标为锚点缩放、Ctrl+0 适应窗口
- **i18n 骨架**：`RA2.i18n`（词典 + `t()` + `data-i18n` 自动替换），已备中英两套文案，后续可逐步补全
- **雪地 TMP 游戏测试包**：`out/tmp/patch-snow.mix`（ISOSNO.PAL 量化）+ 说明

### 修复 / 完善
- **设置面板样式错乱**：动态注入用了不存在的 `.modal`（实际样式是 `.modal-box`），导致遮罩透明、背景透出 → 已改用 `.modal-box` + 补 `.hidden`
- **快捷键被覆盖**：`RA2.shortcuts.on()` 原本是单函数覆盖，VXL 后注册把 SHP 的 `tool.brush` 覆盖掉了 → 改为多处理器数组，任一返回 true 即算已处理
- **快捷键派发**：B/E/G/I（工具）、Ctrl+Z（撤销）、Ctrl+S（保存）、P（播放）、←/→（帧）、Ctrl+±（缩放）已全部接到 SHP/VXL 面板
- **重复键盘绑定**：SHP 的 `bindKeys` 自己又处理一遍方向键/Ctrl+Z → 与全局系统双重触发（方向键跳两帧），已清空交给全局
- **i18n 应用**：品牌标题、7 个标签页、设置/高级按钮已加 `data-i18n`，中英切换实测生效并持久化

### 新增
- **快捷键冲突检测**：录制新组合键时自动检测同键位的其它动作并解绑（提示「已绑定 B；冲突动作已解绑：橡皮」）；列表里冲突行标红，顶部显示「检测到 N 组冲突」明细
- **i18n 引子文档** [docs/I18N.md](docs/I18N.md)：机制说明、补全步骤、命名约定、TODO 清单（全量翻译留给后续）

### 验证
- **TMP 地形制作器游戏内实测通过（状态从「实验性-未完成」升级为「实验性」）**（Mental Omega，雪地地图）：图片 → 60×30 图块 → `expandmo99.mix` → 游戏内正常显示
- 记录四条关键经验到 [docs/TMP-FORMAT.md](docs/TMP-FORMAT.md)：①MO 用 `expandmo*.mix` ②**散装文件优先级高于 MIX**（最常见的"不生效"原因）③地形图块必须用目标场景调色板 ④图案需与背景有对比度

### 新增（10 轮迭代）
- **【实验性】骨骼动画**（第 1-6 轮）：`Skeleton`/`Bone`/`Part`/`Animation` 数据模型 + 关键帧插值（5 种缓动）+ 最近邻渲染引擎 + 烘焙管线（骨架动作 → 序列帧 → SHP）+ 5 个 API + 9 个前端面板 + [docs/SKELETON.md](docs/SKELETON.md)
  - 实测：3 骨骼 / 2 部件骨架 → 5 帧烘焙 → 单方向 SHP（2211B）/ 8 方向近似（40 帧 16928B）
- **MCP 补全**（第 7 轮）：新增 6 个工具 → 总数 **36 → 42**（`tmp_make` / `pal_anim_to_shp` / `shp_split_8dir` / `skel_list` / `skel_bake` / `skel_to_shp`）
- **调色板工具 UI**（第 8 轮）：Gradient（渐变生成）/ Find（最近色）/ Merge（量化合并）三个入口，此前只有 API 没有界面
- **快捷键单键策略**（第 9 轮）：单键（B/E/P）在输入框聚焦时不触发，组合键（Ctrl+S）始终生效；录制单键时提示该规则

### 新增（P0 可观测性 + P1 PNG 导入）
- **活动日志（可观测性）** ⭐：后端记录每次 API 调用（时间/方法/路径/参数摘要/状态/耗时/结果，自动脱敏 key/token/base64），提供 `GET /api/activity`（历史）+ `GET /api/events`（SSE 实时推送）；前端右下角「活动」悬浮球，实时显示外部 Agent 做了什么（绿色成功/红色失败、点击展开完整参数、未读角标、断线自动重连）
- **PNG 序列导入**：SHP 面板新增「导入 PNG 序列 → SHP」，按文件名排序读目录内 PNG，自动裁到内容边界后合成多帧 SHP（后端 API 早已存在，这次补上界面入口）

### 新增（P2 骨架创建）
- **骨架模板 + 新建骨架**：`GET /api/skel/templates` 提供 3 个模板（火柴人 3骨1动作 / 双足小人 8骨2动作 / 载具 3骨1动作）；面板加「＋ 新建骨架」按钮，选模板 + 填 ID 即可创建（此前只能靠 API/脚本）
- **上传部件图**：面板加「上传部件图」按钮，走新增的 `POST /api/fs/read-base64`（浏览器拿不到绝对路径，改由后端读盘转 base64）
- 创建后自动提示下一步（需要哪些 `<部件名>.png` 放进哪个目录）

### 新增（6 轮：风格取样器）
- **风格取样器**（实验性）：从参考素材提取「画风指纹」（亮度直方图 / 饱和度 / 色相 / 抖动 / 色数 / 暗部占比），再套到新素材上，让 AI 生成的素材更容易融入目标 MOD
  - 引擎 `src/engine/style.ts`：`analyzeStyle()` + `applyStyle()`，应用顺序为「亮度曲线 → 饱和度 → 色相偏移（减半）→ Bayer 抖动」
  - API 5 个：`/api/style/{analyze,save,list,get,apply}`（apply 可选同时出 SHP）
  - 第 10 个前端面板「风格取样」：三栏布局（分析参考图 / 应用到新素材 + 对比预览 / 已保存风格）
  - MCP 工具 +2 → **44 个**（`style_analyze` / `style_apply`）
  - 验证脚本 `scripts/verify-style.js`：**16/16 通过**（指纹合理性 / 双向迁移 / strength 单调 / 透明与 1×1 边界）
  - 文档 [docs/STYLE-SAMPLER.md](docs/STYLE-SAMPLER.md)：能对齐什么、不能对齐什么、应用顺序原理、已知限制

### 新增（A 像素化 + C 自动刷新）
- **像素化后处理**（`src/engine/pixelize.ts` + `/api/pixel/post` + MCP `pixel_post`）：把 AI 生成的「照片感」图变成「像素画」
  - 四道工序：**色阶量化**（只调亮度、量化色相/饱和度，避免彩色噪点）→ **抗锯齿消除**（alpha 二值化）→ **轮廓描边**（1px 深色边）→ **Bayer 抖动**
  - 三个预设：小单位 8 阶 / 中单位 12 阶 / 建筑 16 阶
  - 实测：色数 128 → 27、半透明 276 → 0、描边 184 像素
  - 可与风格取样器串联：`/api/style/apply` 加 `pixelize: true` 一次完成「套风格 + 像素化 + 出 SHP」
- **文件变化自动刷新**（`src/server/watcher.ts`）：`fs.watch` 递归监听 `out/`，防抖 600ms 后经 SSE 推送，前端自动刷新对应面板
  - 效果：**你在看骨骼面板时，AI 新建骨架 → 列表自动从 5 个变成 6 个**，活动面板显示「📄 文件变化：skel/xxx/skeleton.json」，状态栏显示「🔄 已自动刷新：骨骼」
  - 忽略 `.tmp`/`.swp`/`~` 等临时文件；目录级事件也能正确归类到面板

### 新增（P3 AI 助手 · 基础版）
- **内置 AI 助手**（`src/server/ai.ts` + `web/js/ai-assistant.js`）：
  - 右下角紫色「✦ AI」悬浮球，点开是对话面板（与「活动」球并排）
  - 设置里新增「AI 助手」页：服务商下拉（DeepSeek/OpenAI/Kimi/智谱/通义/**本地 Ollama**/自定义）+ Base URL + 模型 + API Key + 系统提示词 + 启用开关 + 测试连通性
  - **安全**：Key 存 `out/ai-config.json`，前端只见脱敏值（`sk-t***cdef`），对话走后端代理，Key 不出页面
  - 系统提示词预置 RA2 素材专家角色（SHP/VXL/HVA/VPL/PAL/MIX/TMP + 工坊 45 个 MCP 工具）
  - 5 个 API：`/api/ai/{config,clear-key,test,chat}`
  - 文档 [docs/AI-ASSISTANT.md](docs/AI-ASSISTANT.md)：配置、安全设计、成本参考、**还没做的 function calling 与上下文注入**
- **实测**：配置 4/4 + 保存 4/4 + 错误处理 4/4 + UI 11/11

### 新增（AI 助手：B 上下文注入 + A Function Calling）
- **B · 上下文注入**：每次发消息附上「当前面板 / 当前文件 / 文件信息 / 界面参数 / 最近 6 条操作」，后端拼成额外 system 消息 → AI 能针对你正在看的东西回答，不再反问"哪个文件"
- **A · Function Calling**：对话面板加「工具」勾选（默认关）；开启后 AI **可以直接调用工坊 45 个 MCP 工具**（模型请求 → 执行 → 结果回灌 → 最多 5 轮）
  - 回答前显示「🔧 调用了 N 个工具」及工具名/参数
  - 安全提示：开启后可写文件，建议先只读提问或提前备份
- **修复**：AI 悬浮球与活动悬浮球重叠（right 108→132px，活动球内边距 14→12px，并加窄屏兜底）
- 实测：上下文 10/10、Function Calling 14/14、UI 4/4

### 新增（骨骼动画易用性三件事）
- **新手引导**：骨骼面板顶部加三层折叠说明（对照表 + 劝退警告 + 6 步流程 + 5 个常见坑），明确「只想要 SHP 就别用这个面板」
- **可视化关键帧编辑器**：骨骼下拉 + 可点击时间轴 + 参数输入（时间/旋转/X/Y/缓动）+ 关键帧表格 + 加帧/改帧/删帧/保存，不再需要手改 JSON
- **部件自动拆分**：`src/engine/split.ts` + `/api/skel/split-parts`；两种模式（连通区域 / 网格），自动去噪点、按面积排序、输出到 `out/skel/<id>/split/`
- **修复**：拆分产物目录被骨架列表误认成骨架（现在要求目录里有 skeleton.json）；AI 悬浮球与活动球重叠（right 108→132px）
- 实测：引导 4/4、关键帧编辑器 8/9（1 项为测试断言问题）、部件拆分 9/9、UI 6/6

### 新增（5 轮：一键绑定 + 轴心建议）
- **一键绑定**（`src/engine/part-match.ts` + `/api/skel/auto-bind` + UI「⚡ 一键绑定」）：拆分 → 自动匹配部件名 → 复制成 `<部件名>.png` 落盘 → 回填尺寸/轴心 → 直接可烘焙
  - 匹配综合 6 类线索：名字方位 / 实际位置 / 形状 / 尺寸 / 面积 / 顺序
  - 实测双足 6/6 全对（置信度 0.59~0.80）、载具 2/2
- **轴心自动建议**：head→底部中心（脖子）、torso→顶部中心、肢体→顶部中心（关节）、炮塔→中心；只在占位值时覆盖
- **文案修正**：明确「爆炸/火焰/烟雾没有部件，不适合骨骼动画」，只有旗帜/触手/机械臂这类有部件的特效才适合
- 实测：匹配 13/13、绑定 13/13、轴心 10/10、UI 9/9

### 新增（可观测性：产物预览）
- **活动日志文件变化可点击预览**：以前只显示「📄 文件变化: xxx.png」一行字，现在点一下就弹出预览窗（图片按最近邻放大 2~8 倍显示、带尺寸信息、可「用系统打开」）
  - 解决了「AI 说做完了但界面上看不到东西」的核心问题
  - 非图片文件给出提示并引导用系统程序打开
- 实测 7/7

### 新增（C：API 文档与一致性）
- **`docs/API.md` 重写为自动生成**：`scripts/gen-api-doc.js` 扫描 `src/server/index.ts` 的 82 个路由，提取真实参数、标注返回类型（JSON/二进制），修改路由后重跑即可同步
- **标注 3 个二进制接口**：`GET /api/fs/file`、`POST /api/shp/frame`、`POST /api/vxl/render` 返回 PNG 字节（前端必须 `arrayBuffer()`）
- **标注命名陷阱**：`mix/list` 不存在（实际 `mix/info`）、`vxl/render` 是单方向二进制 vs `render-8` 是 JSON 帧数组、`tmp/make` 需要 `imagePath`
- **加 3 个兼容别名**：`/api/mix/list` → `mix/info`、`/api/vxl/render-8dirs` → `render-8`、`/api/shp/import` → `import-frames`
- **修复**：风格分析大图时栈溢出（`Math.min(...lums)` 展开 66 万元素超参数上限 → 改循环，658×1007 图现在 132ms 完成）
- 实测：别名 5/5

### 新增（启动说明 + 退出）
- **首次启动显示「使用前说明」**：说明工具定位（便捷化素材创作，非专业修改体系），避免误用
  - 「我明白（进入）」→ 进入主界面，可勾选「下次打开将不显示本说明」
  - 「我不明白（退出）」→ **直接关闭软件**（不记录选择，下次仍显示）
- 桌面版新增 `ra2-quit` IPC：`preload.js` 暴露 `window.ra2Desktop.quit()`，主进程 `app.quit()`
- 实测：桌面版点「退出」后 4 个 Electron 进程全部结束

### 修复
- **`ra2-quit` 被误插到 `ra2-open-path` 回调内部**（只有点过「打开输出文件夹」才会注册）→ 移到顶层
- `initNotice()` 写在 IIFE 外面导致 ReferenceError（静默失败）→ 移进 IIFE 并加 DOM 就绪检查

### 新增（扩大画布 / 扩大网格）
- **SHP「扩大画布」**：`POST /api/shp/expand`，支持 `center` / `topLeft` / `topCenter` / `bottomCenter` / 自定义 `{x,y}` 五种锚点
  - 帧头 x/y 同步调整，**保持图形在单位坐标系中的位置不变**
  - 默认**另存为 `xxx-expanded.shp`**，不覆盖原文件（传 `overwrite:true` 才覆盖）
- **VXL「扩大网格」**：`POST /api/vxl/expand`，支持新尺寸 x/y/z + 偏移 dx/dy/dz
  - 同步更新 `grid` 和 `tailer` 的尺寸字段（`encodeVxl` 从 tailer 读）
  - 同样默认另存为 `xxx-expanded.vxl`
- 前端：SHP 工具栏加「扩大画布」、VXL 工具栏加「扩大网格」，用 `U.prompt` 输入尺寸

### 修复
- **SHP 帧头 x/y 被当成无符号数**：扩大画布后负数变成 65521 → 新增 `readI16/writeI16`，x/y 按 int16 读写
- **扩大画布默认覆盖原文件**（危险）→ 改为默认另存为

### 新增（AI 助手能看图 + 精确数据 + 表格渲染）
- **AI 助手支持多模态**：`deepseek-flash` 有视觉能力（实测能认出 `ECM.shp` 里的 "ECM" 三个字母）
  - `ChatMessage.content` 支持 `string | ContentPart[]`（OpenAI 兼容格式）
  - `/api/ai/chat` 透传 multimodal 内容（原来 filter 只认 string，数组会被丢弃）
  - AI 面板加「带图」勾选框（默认开），发送时把当前面板画布截图附上
  - **缩放策略**按模型侧规则反向优化：小图先放大（最近邻，像素不糊）、大图先缩小到 1300
- **画布特征文字化**（弥补"看得不准"）：程序化测量并注入上下文——尺寸/非透明占比/内容框/色数/主亮度/标准差/主色 Top5
- **真实文件信息注入**：SHP 画布尺寸+帧数+当前帧尺寸+帧头偏移+非透明像素+调色板索引数；VXL 段数+网格+实体素数
- **Markdown 表格渲染**：`| a | b |` + `|---|---|` → 真正的 `<table>`（AI 经常用表格）

### 修复
- `collectContext` 里 `state.frame` → `state.frIndex`（字段名错，导致当前帧数据一直取不到）
- 前端 `shp.frames[i]` 是**拍平结构**（`x/y/w/h` 直接在帧上），不是 `header.width` → 已适配

### 新增（AI 会话管理 + 上下文继承 + 启动重试）
- **会话持久化**：`out/ai-sessions.json`（服务端文件，**关掉软件不丢**、多窗口共享）
  - 7 个 API：列表 / 取详情 / 活跃会话 / 新建 / 切换 / 追加 / 重命名 / 删除 / 清空
  - 空会话自动去重（不会堆一堆"新对话"）
  - 标题从首条用户消息自动生成
  - 上限：100 个会话 / 每个 200 条消息
- **会话管理 UI**：AI 面板加「☰ 历史」按钮 → 会话列表抽屉（标题 / 时间 / 消息数 / 删除）
- **上下文继承**：新增 2 个 MCP 工具 `list_sessions` / `read_session`（支持 keyword 过滤）
  - AI 能回答「上次聊到哪」「我之前问过什么」
- **启动重试**：`loadWithRetry()`——`loadURL` 失败时重试 3 次（间隔 600/1200ms），实测连续 3 次启动全成功
- **错误提示更具体**：启动失败时给出「端口占用 / 杀毒拦截」等可能原因
- **提示词强化**：明确要求「需要精确数据时调工具而不是猜」「能访问历史会话」「不知道就说不知道」

### 新增（调色板「新建」）
- **`POST /api/pal/new`**：从零创建 PAL（768 字节 / 256 色）
  - 4 个预置：`grayscale`（灰阶 0→63）/ `rainbow`（色相环）/ `ra2`（16 常色 + 灰阶）/ `blank`（全黑）
  - `preset: 'copy'` + `from`：复制现有 PAL
  - `base`：以现有 PAL 为底
- **调色板面板「新建」按钮**：对话框选预置 + 文件名，创建后自动加载
- **`U.formDialog` 支持 `<select>` 和 `<checkbox>`**（之前只支持 `<input>`）

### 修复
- `newPalette` 里 `U.log('...')` 少传了日志容器（`node.appendChild is not a function` → 显示"新建失败"但文件其实已创建）
- `formDialog` 的 `firstInput.select()` 在第一个字段是 `<select>` 时抛 `TypeError`（`<select>` 没有 `.select()` 方法）
- `loadPal` 函数名写错（实际是 `loadFile`）

### 新增 / 修复（6 轮迭代）
- **修复 toast 重叠**：`.toasts` 的 `bottom: 18px` 和活动球/AI 球完全重合 → 改 `bottom: 76px` + `z-index: 9500`
- **MIX 容器显示文件名**：`文件名` 列移到第 2 列；没名字的显示灰色 `0xID`；摘要加「已知名字 X/Y」
- **新增 `POST /api/mix/lookup-names`**：用全局库（`global mix database.dat`）给只有 ID 的条目补名字
  - 实测 `expandmo10.mix` 16 个全无名 → 补全 16/16（`motorize.wav` / `burn.wav` …）
- **MIX 面板加「补全名字」按钮**
- **新增 `POST /api/config`**：保存游戏目录到 `out/config.json`（重启仍生效）
- **`defaultConfig()` 优先读用户配置**
- **总览「游戏目录」卡片加「浏览…」+「打开」按钮**
- **设置面板加「目录」页**：浏览 / 保存路径 / 打开目录
- **文件浏览器加「游戏目录」按钮**（每个面板左侧都有，一键跳转）
- **修复 `settings.js` 的 tab 切换硬编码**：新增页签只认前三个 → 改成 `data-stab` 通用映射
- **Electron 新增 `ra2-pick-dir` IPC** + preload `pickDir`（原生目录选择器）

### 新增 / 修复（ra2.mix 名字补全）
- **新增递归查找 `global mix database.dat`**：原来只查顶层目录，而 XCC 的全局库通常装在「modder工具箱」里
  - 现在会递归搜索（限深度 4 / 4000 个目录），实测 167ms 找到
- **`ServerConfig` 加 `globalDb` 字段**：可在「设置 → 目录」里手动指定全局库路径
- **`POST /api/config` 支持 `globalDb`**
- **实测 `ra2.mix` 21/21、`ra2md.mix` 25/25 名字全部补上**
  - `ra2.mix` → `conquer.mix` / `generic.mix` / `local.mix` / `temperat.mix` / `urban.mix` / `snow.mix` …
  - 说明：`ra2.mix` 是**加密的嵌套容器**，里面装的都是子 MIX

### 修复（使用前说明不消失）
- **根因**：Electron 后端端口用 `startServer(0)` 每次随机（如 60606/60607），而 `localStorage` 按 origin 隔离 —— 换端口 = 换一套存储
- **修 1**：`electron/main.js` 改用固定端口 **7799**（冲突时 `startServer` 内部自动 +1）
- **修 2**：「不再显示说明」改成**双写**：`localStorage` + 后端 `out/config.json` 的 `noticeDismissed`
  - 启动时先看 localStorage（快），再向后端确认（可靠）
- 顺带影响：**快捷键 / 语言设置**也因为固定端口不再跨启动丢失

### 调整
- **移除「地图地块」编辑器 UI**（与 Final Alert 2 重复，且导出 PNG 不能进游戏）
- 保留 `/api/map/gen-tileset` 地块图集生成（可作贴图素材），移除 `/api/map/render` 的 UI 入口

### 已知限制
- AlphaImage 在游戏里兼容性差（单帧、不跟随、可能崩溃），工具里标注为实验性
- 地图输出是美术用 PNG，不是游戏 .map 二进制
- 骨骼动画（Spine/DragonBones）尚未实现

## v0.1.0

首个可用版本：SHP / VXL / HVA / PAL / VPL / MIX 读写与编辑、VXL 8 方向渲染、art.ini 生成、MCP 22 工具、Electron 桌面版。
