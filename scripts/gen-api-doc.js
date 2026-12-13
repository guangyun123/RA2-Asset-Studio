const fs = require('fs');
const path = require('node:path');
// 用脚本自身位置推导项目根，别写死本机路径（换机器/开源版也能跑）
const ROOT = path.join(__dirname, '..');
const scan = JSON.parse(fs.readFileSync(path.join(ROOT, 'out', 'api-scan.json'), 'utf8'));

// 分组
const groups = {};
for (const r of scan) {
  const seg = r.path.split('/')[2] || 'root';
  (groups[seg] = groups[seg] || []).push(r);
}

const DESC = {
  'shp': 'SHP 帧动画（序列帧位图）',
  'vxl': 'VXL 体素模型',
  'hva': 'HVA 层级动画',
  'pal': '调色板（PAL）',
  'vpl': 'VPL 光照',
  'mix': 'MIX 归档容器',
  'csf': 'CSF 字符串表（界面 / 任务文本）',
  'tmp': 'TMP 等距地形',
  'skel': '骨骼动画（实验性）',
  'style': '风格取样器（实验性）',
  'pixel': '像素化后处理',
  'cameo': 'Cameo 建造栏图标',
  'map': '地图相关',
  'render': '渲染出图',
  'fs': '文件系统',
  'scan': '素材扫描',
  'config': '配置',
  'health': '健康检查',
  'activity': '活动日志',
  'events': '事件流（SSE）',
  'ai': 'AI 助手',
  'batch': '批量操作',
  'palette': '调色板',
};

let md = `# API 参考

> **自动生成**：本文件由 \`scripts/gen-api-doc.js\` 从 \`src/server/index.ts\` 的路由定义扫描生成。
> 共 **${scan.length}** 个路由。修改路由后请重新生成，避免文档与实现脱节。

## 通用约定

| 项 | 说明 |
| --- | --- |
| 服务地址 | 默认 \`http://127.0.0.1:7799\`（端口占用会自动 +1，以界面右上角为准） |
| 请求体 | POST 用 JSON；\`Content-Type: application/json\` |
| 成功响应 | 大多数返回 \`{ ok: true, ...数据 }\`；**部分接口只返回数据本身（无 ok 字段）** |
| 失败响应 | HTTP 500 + \`{ error: "中文错误信息" }\` |
| 路径参数 | 相对路径基于项目根目录；也接受绝对路径 |
| 输出路径 | 建议传 \`outPath\` 显式指定，否则落在 \`out/\` 下的默认位置 |

### ⚠️ 返回二进制的接口

以下接口**返回原始字节**（不是 JSON），前端必须用 \`arrayBuffer()\` 接、不能 \`.json()\`：

| 接口 | 返回 |
| --- | --- |
${scan.filter(r => r.binary).map(r => '| `' + r.method + ' ' + r.path + '` | PNG 图片（\`image/png\`） |').join('\n')}

### ⚠️ 易混淆的命名

| 容易搞错 | 正确的是 | 说明 |
| --- | --- | --- |
| \`/api/mix/list\` | **\`/api/mix/info\`** | 没有 \`list\`，只有 \`info\` |
| \`/api/vxl/render\` | 单方向 → **返回 PNG 二进制** | 8 方向请用 \`/api/vxl/render-8\`（返回 JSON 帧数组） |
| \`/api/vxl/render-8\` | 返回 \`{ frames: [{ name, width, height, png(base64) }] }\` | 不是图片二进制 |
| \`/api/shp/frame\` | 返回 **PNG 二进制** | 参数里**没有 \`outPath\`**（不写文件，只回字节） |
| \`/api/tmp/make\` | 需要 \`imagePath\` | 是「图片 → 地形」，不是「凭空生成」 |

---
`;

for (const [seg, list] of Object.entries(groups).sort()) {
  const desc = DESC[seg] || '';
  md += `\n## ${seg}${desc ? ' — ' + desc : ''}\n\n`;
  for (const r of list) {
    const params = [...r.params];
    if (r.query.length) params.push(...r.query.map(q => q + '（query）'));
    md += `### \`${r.method} ${r.path}\`\n\n`;
    if (params.length) {
      md += `**参数**：${params.map(p => '`' + p + '`').join('、')}\n\n`;
    } else {
      md += `**参数**：无\n\n`;
    }
    if (r.binary) md += `**返回**：二进制（PNG）\n\n`;
    else if (r.sendJson) md += `**返回**：JSON\n\n`;
    else md += `**返回**：见实现\n\n`;
  }
}

md += `
---

## 与 MCP 工具的关系

工坊的 **45 个 MCP 工具**（\`src/mcp/tools.ts\`）和这里 **${scan.length} 个 HTTP 路由**是**两套独立接口**：

- **MCP 工具**：给外部 AI（DSH / Claude Desktop / Cursor）调用，参数经过 schema 校验、返回结构化文本
- **HTTP 路由**：给界面和脚本调用，更贴近实现、参数更自由

两者**不是一一对应**（有些 MCP 工具在内部组合了多个 HTTP 调用，有些 HTTP 路由没有对应 MCP 工具）。

## 重新生成

\`\`\`bash
node scripts/gen-api-doc.js
\`\`\`
`;

fs.writeFileSync(ROOT + '/docs/API.md', md, 'utf8');
console.log('docs/API.md 已生成，' + md.length + ' 字符，' + scan.length + ' 个路由');
