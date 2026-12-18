# WorkBuddy Chat — Obsidian 插件

在 Obsidian 右侧边栏嵌入一个对话框，直接与本机 WorkBuddy CLI、本机 magpie 网关或任意 OpenAI 兼容接口对话。

## 功能特性

- **右侧边栏嵌入**：对话框作为 ItemView 常驻右侧栏，启动 Obsidian 后自动展开，非弹窗。
- **三种后端**：
  - `workbuddy`：spawn 本机 WorkBuddy CLI（codebuddy），流式 NDJSON 输出，支持工具调用展示。
  - `magpie`：直连本机 magpie 网关（默认 `http://127.0.0.1:3425`），SSE 流式，模型数量可达数百个。
  - `openai`：任意标准 OpenAI 兼容接口（one-api / vLLM / LM Studio / DeepSeek / 各类中转 API），SSE 流式。
- **模型选择**：三种后端均支持从各自来源获取模型列表并一键刷新——workbuddy 从 CLI `--help` 解析，magpie / openai 从接口 `/v1/models` 获取（按前缀分组）；workbuddy 模式仅列出 `custom-local:*` 本地模型（见下文限制说明）。
- **Enter 即发送**，Shift+Enter 换行。
- **实时状态条**：显示当前阶段（连接中 / 思考中 / 回复中 / 调用工具）、已耗时、已输出字数；工具调用折叠列表。
- **携带当前笔记**：可选把当前活动笔记内容作为上下文随消息发送。
- **多轮会话**：workbuddy 后端使用 `--resume <session_id>` 保持上下文；「新对话」按钮开新会话。

## 安装

1. 下载本仓库，将 `workbuddy-chat` 文件夹（含 `main.js`、`manifest.json`、`styles.css`）放入你的 Vault：
   `<你的Vault>/.obsidian/plugins/workbuddy-chat/`
2. 在 Obsidian：设置 → 第三方插件 → 关闭安全模式 → 刷新 → 启用 **WorkBuddy Chat**。
3. 插件设置页点击「检测 WorkBuddy」，确认 CLI 与 Node 运行时被自动定位（找不到时手动填写）。

## 配置说明

| 配置项 | 说明 |
| --- | --- |
| 后端 | `workbuddy`（本机 CLI）/ `magpie`（本机 magpie 网关）/ `openai`（标准 OpenAI 兼容接口） |
| magpie 地址 / Key | 默认 `http://127.0.0.1:3425`，Key 任意非空即可（magpie 本地网关不校验） |
| OpenAI 接口地址 | Base URL，如 `http://127.0.0.1:8000/v1` 或 `https://api.deepseek.com`；可省略协议与 `/v1` 后缀，自动补全 |
| OpenAI API Key | 鉴权 Key（`sk-...`）；LM Studio / 部分 vLLM 默认配置可留空 |
| CLI 路径 | 留空则自动扫描各盘符 `Program Files\WorkBuddy\`（含 `versions\<ver>\` 版本化布局，兼容 5.13+）下的 `...\cli\bin\codebuddy` |
| Node 路径 | 留空则自动查找 `~/.workbuddy/binaries/node/versions/*/node.exe`，再退回系统 PATH |
| 权限模式 | `default` / `acceptEdits` / `bypassPermissions`（对应 CLI 的 `--permission-mode`） |
| 携带笔记 | 发送时附带当前笔记正文 |
| 显示思考 | 展示模型 thinking / reasoning 内容 |
| 空闲超时 | 无输出超过此秒数判定超时 |

## 已知限制

> [!warning] WorkBuddy 内置云端模型不可用
> WorkBuddy 桌面端的内置模型（如 `hy4 flash` 等）鉴权依赖桌面端账号会话。插件以独立子进程 spawn CLI，无法继承该会话，选内置模型必报 `Authentication required`。因此模型下拉仅列出 `custom-local:*` 本地模型；若配置中残留内置模型 ID，发送时会自动切回默认模型并提示。

> [!note] WorkBuddy 5.11.3 CLI 的 bundle 变量
> 该版本 CLI 的 `dist/` 仅打包 `codebuddy-lite-wb.mjs`，插件启动子进程时自动注入 `CODEBUDDY_FORCE_LITE_WB_BUNDLE=1`，否则会报 `MODULE_NOT_FOUND`。

## 开发与调试

插件为单文件 CommonJS（Obsidian 插件规范），无构建步骤，改完 `main.js` 重载插件即可：

```bash
node --check main.js
```

## License

MIT
