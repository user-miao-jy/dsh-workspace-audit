# 工作区文件审计（dsh-workspace-audit）

[English](README.en.md) | 简体中文

> **本插件由 AI 生成。** 代码、文档与图标由 DeepSeek Harness（`deepseek-flash`）于 2026-12-14 根据需求生成，并由仓库主理人审阅、测试和修改。详见 [AI-GENERATED.md](AI-GENERATED.md)。

一个只读的 DSH Host 插件，回答一个问题：**这个工作区里，哪些文件从来没有被任何会话使用过？**

它读取工作区自己的 DSH 会话日志，提取所有用户消息和工具调用参数；只有当一个文件的路径（或匹配它的通配符）出现在这些内容里，才算“被使用”。只在工具输出（目录列表、grep 结果）里出现过的文件会标记为 `仅列出`，仍然算未使用。插件不移动、不删除任何文件。

## 功能

### `/unused` 命令

在任意会话的输入框里直接输入，不经过模型、不消耗 token：

| 输入 | 结果 |
|---|---|
| `/unused` | 根目录中未被使用的文件 + 未被引用的目录 |
| `/unused --all` | 再加上全工作区最大的未引用文件 |
| `/unused --limit=50` | 调整每张列表的行数（10–500，默认 20） |
| `/unused some/file.txt` | 单独核对一个文件的使用证据 |

命令注册在 profile 里，即使创建它的那个对话被删除，仍然可以继续使用。

### 工具 `workspace_unused_files`

供 agent 调用，参数如下：

| 参数 | 含义 |
|---|---|
| `workspace` | 工作区绝对路径，默认取调用会话所属的工作区 |
| `scope` | `root`（默认）：根目录文件 + 未被引用的目录；`all`：再列出全工作区最大的未引用文件 |
| `limit` | 每张列表最多几行，默认 60，范围 10–500 |
| `exclude` | 额外跳过的目录/文件名，例如 `["vendor", "dist"]` |
| `include_caller` | 是否把调用会话自己算作证据，默认 `false` |

返回：统计数字、未使用的根目录文件（带日期和大小）、以及“没有任何文件被使用、也没有目录路径出现在调用里”的目录清单。

### 工具 `workspace_file_usage`

传入 1–10 个路径，逐个返回 `已被引用` / `仅列出` / `无使用证据`，并附带命中次数、会话 id 和一小段原文证据。适合在删除文件之前做最后确认。

## 安装

要求：DSH `>=0.2.0-rc.0 <0.3.0-0`，Node `>=20`。

### 从本地目录

```text
plugin_manager install_bundle → target: <本目录>
```

然后在工作区新开一个会话（或重载插件），输入 `/unused`，或让 agent 调用 `workspace_unused_files`。

### 从 GitHub Release

```bash
dsh plugin add https://github.com/user-miao-jy/dsh-workspace-audit/releases/latest/download/dsh-workspace-audit-0.2.0.tgz
```

### 从 npm（发布后）

```bash
dsh plugin add dsh-workspace-audit
```

## 判定口径

- **证据来源**：`$DSH_HOME/sessions` 下每个会话的日志；只读取 `user/message` 的正文和 `tool/call` 的参数，不把 assistant 文本或工具输出当作“使用”。
- **调用会话默认排除**：避免“审计自己提到过某个文件，就把该文件算成被用过”。
- **路径匹配**：文件名必须处在带有其相对目录的上下文中；根目录文件则要求路径片段是工作区目录本身（或 `$ws` 这类代表工作区的变量）。
- **通配符**：工具命令里的 `logo_*.bin`、`tmp\*.json` 等 glob 会展开到工作区文件，覆盖到的文件都算被使用。
- **仅列出**：文件只出现在目录列表、grep 结果等工具输出里时，标记为 `仅列出`，仍然算未使用。
- **目录级引用**：目录名后跟路径分隔符（如 `reimagined\`）也算该目录被引用，避免把整个项目误判为孤儿。
- **压缩日志**：会话日志是多帧 Zstandard JSONL，插件逐帧解压，读取完整历史而不是第一帧。
- **只读**：插件没有任何写入、移动、删除操作。

## 结果含义

| 状态 | 含义 |
|---|---|
| **已被引用** | 会话的用户消息或工具调用参数中出现过该路径（或覆盖它的 glob） |
| **仅列出** | 只在工具输出里出现过，没有任何调用真正使用它 |
| **无使用证据** | 日志中完全没有出现 |

## 示例输出

```text
WORKSPACE  C:\Users\you\projects\demo
EVIDENCE   12 sessions read (calling session excluded) · 1531 files scanned · 640 ms
TOTAL      1531 files: 402 referenced, 1129 without usage evidence (238.4 MB)
ROOT       87 files: 80 referenced, 7 unused (12.1 MB)

UNUSED ROOT FILES (7)
  2026-12-01      3 KB  build_old.py  [listed only]
  2026-11-28     40 KB  旧版说明.docx  [listed only]
  … and 5 more (raise limit or use scope=all)

UNREFERENCED DIRECTORIES (no file used, no directory path in any call)
  legacy-pack  ·  1240 files  ·  226.9 MB
```

## 边界与限制

- 只能看到仍然保存在 `$DSH_HOME/sessions` 里的会话。由已删除会话创建的文件会正确地显示为“未使用”。
- 只被外部脚本使用、但从未被任何会话点名的文件会被判为未使用——这是有意为之，问题问的就是“对话有没有用过”。
- 读取失败的会话会计入头部统计，但其证据缺失；出现“无法读取”提示时要谨慎对待结果。
- 目录遍历会跳过 `.git`、`node_modules` 等；插件自己的安装目录不会把自身算进结果。
- 目前主要在 Windows 上验证；macOS/Linux 的路径处理是按同一套逻辑写的，但尚未实测。

## 开发

```text
index.js              插件入口：注册 /unused 命令与两个工具
lib/audit.js          核心：会话日志解压、证据提取、文件系统遍历、匹配
locale/{en,zh}.json   Plugins 页显示的标题与描述
cordis.patch.yml      bundle 补丁（插入 workspace-audit 行）
.github/workflows/    推送时做语法与 JSON 校验
```

本地检查：

```bash
node --check index.js
node --check lib/audit.js
node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'))"
```

## AI 生成披露

本仓库在四个位置声明 AI 参与：本 README 顶部的横幅、[AI-GENERATED.md](AI-GENERATED.md)、仓库 topic `ai-generated`，以及 commit trailer（`AI-Generated: yes`）。GitHub 目前没有仓库级的一键 AI 标签；如需渲染徽章，可再接入 `ai-level.dev`、Quillx 或 `vibe-coded-badge-action`。

## 许可证

[MIT](LICENSE)。转载或修改时请保留本声明与许可证，让下游知道代码来源。

