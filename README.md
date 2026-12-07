# dsh-web-search-opencode

将 **OpenCode**（`anomalyco/opencode`）核心仓内置的 **免 Key（Keyless）Web Search 服务** 按原样 1:1 移植并适配到 **DeepSeek Harness（`dsh`）** 的 `ctx.web` 能力接缝（Capability Seam）。

无需注册账号、无需配置 `DEEPSEEK_API_KEY` 或任何第三方搜索 API Key，安装后 DSH 原生的 `web_search` 工具即可直接免费联网检索，并在图形界面 **插件 -> 网页搜索与获取** 中正常展示与切换。

## 1:1 还原的 OpenCode 特性

| 内置后端 | ID | 协议与目标端点 | 免 Key（Keyless）实现细节 | 可选提额环境变量 |
| :--- | :--- | :--- | :--- | :--- |
| **Exa** | `exa` | MCP JSON-RPC `POST https://mcp.exa.ai/mcp` (`web_search_exa`) | 省略 `exaApiKey` 查询参数，走 Exa 公共 MCP 免费额度；解析 `---` 分隔文本块 | `EXA_API_KEY` |
| **Tavily** | `tavily` | REST `POST https://api.tavily.com/search` | 注入 `X-Client-Name: opencode2` 与 `X-Tavily-Access-Mode: keyless` 请求头 | `TAVILY_API_KEY` |
| **TinyFish** | `tinyfish` | MCP JSON-RPC `POST https://agent.tinyfish.ai/mcp` (`search`) | 注入 `X-TinyFish-Access-Mode: keyless` 头并跳过 `initialize` 握手（配 Key 时自动启用 `Mcp-Session-Id` 三步握手） | `TINYFISH_API_KEY` |
| **Firecrawl** | `firecrawl` | MCP JSON-RPC `POST https://mcp.firecrawl.dev/v2/mcp` (`firecrawl_search`) | 省略 `Authorization` 头，走 Firecrawl 按 IP 免费配额 | `FIRECRAWL_API_KEY` |
| **Parallel** | `parallel` | MCP JSON-RPC `POST https://search.parallel.ai/mcp` (`web_search`) | 省略 `Authorization` 头，兼容 `structuredContent` 与文本 JSON 双格式 | `PARALLEL_API_KEY` |

同时完整保留 OpenCode `packages/core/src/websearch.ts` 与 `mcp.ts` 的底层行为：

- **25 秒单次请求超时**（与 DSH 调用方 `AbortSignal` 联动，取消会话立即返回 `WEB_ABORTED`）与 **256 KiB 流式响应体上限保护**。
- **SSE 与 JSON 双协议自适应解析**：自动跳过 MCP 流中前置的 `notifications/*` 与服务端 `ping` 帧。
- **`random` 会话亲和与自动冷却故障转移（默认模式）**：按模型路由维持选中后端亲和性；遇到 **HTTP `429`**（读取 `Retry-After`，默认冷却 60 秒）、**HTTP `402` / `432`**（冷却 15 分钟）或 **MCP `result.isError: true` 配额错误**（冷却 15 分钟）时，当次请求自动切流至下一个可用后端。
- **零 `@deepseek-ai/*` 运行时依赖、零构建步骤**：纯 Node.js 原生 ESM（Node `>= 20.3`），不会被任何 DSH 版本的 `evaluatePluginCompatibility` 门控拦截。

## 安装方式

### 方式零：直接从 GitHub 安装

```bash
dsh plugin --profile web add github:wushap/dsh-web-search-opencode
# 或可复现安装（锁定 commit）：
dsh plugin --profile web add github:wushap/dsh-web-search-opencode#f85cd219311dcb06cd1c2a683ed89af148f4e6b7
```

仓库地址：<https://github.com/wushap/dsh-web-search-opencode>

### 方式一：通过 `dsh plugin` 一键安装本地目录（推荐开发时使用）

解压本插件目录后，把 `<profile>` 替换为你实际运行的环境（Web 端为 `web`，命令行无头端为 `headless`）：

```bash
npx -y @deepseek-ai/dsh plugin --profile web add /path/to/dsh-web-search-opencode
```

由于 `package.json` 声明了 `dsh.bundle.patch` 指向 `./cordis.patch.yml`，安装命令会自动将该补丁挂载到当前 profile 的顶层（将 `web.config.searchProvider` 设为 `opencode-websearch`，并显式保留 `fetchProvider: http` 防止 `web_fetch` 歧义报错）。重启 `dsh --profile web` 后立即生效。

可通过以下命令验证配置已生效：

```bash
npx -y @deepseek-ai/dsh --profile web --dump-config | grep -A4 "^- id: web"
```

### 方式二：桌面端（`desktop` profile）手动软链接入

当 Electron 桌面端独占管理 `desktop` profile 时，可按以下步骤手动挂载：

1. 将解压后的目录放到 `~/.dsh/local-plugins/dsh-web-search-opencode`，并在 `~/.dsh/profiles/desktop/node_modules/` 下创建软链接：
   ```bash
   mkdir -p ~/.dsh/local-plugins
   cp -R /path/to/dsh-web-search-opencode ~/.dsh/local-plugins/
   ln -sfn ../../../local-plugins/dsh-web-search-opencode ~/.dsh/profiles/desktop/node_modules/dsh-web-search-opencode
   ```
2. 在 `~/.dsh/profiles/desktop/cordis.patch.yml` 追加：
   ```yaml
   - id: web
     config:
       searchProvider: opencode-websearch
       fetchProvider: http
   - insert:
       - id: web-search-opencode
         name: 'dsh-web-search-opencode'
   ```
3. 重启 DSH 桌面端即可。

## 可选配置

无需修改代码，可通过启动环境变量（写入系统环境或 `~/.dsh/.env`）或 `cordis.patch.yml` 中的插件 `config` 控制：

- **`OPENCODE_WEBSEARCH_PROVIDER`**（对应 `config.provider`）：默认 `random`（自动亲和 + 冷却轮换）；也可固定为单一后端：`exa`、`tavily`、`tinyfish`、`firecrawl` 或 `parallel`。
- **`OPENCODE_WEBSEARCH_RESILIENT=1`**（对应 `config.resilientKeylessFailover: true`）：默认关闭以严格保持与 OpenCode 源码一致；开启后，在未配置 Key 的免钥模式下若个别节点遭遇 Cloudflare `403`、上游 `5xx` 或网络抖动，也会自动进入 60 秒冷却并切流至其他免钥后端。
- **任意后端可选提额 Key**：`EXA_API_KEY`、`TAVILY_API_KEY`、`TINYFISH_API_KEY`、`FIRECRAWL_API_KEY`、`PARALLEL_API_KEY`。

## 运行测试

```bash
npm test
```
