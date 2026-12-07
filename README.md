# dsh-web-search-opencode

把 **OpenCode**（`anomalyco/opencode`）核心仓内置的 **免 Key（Keyless）Web Search 服务** 按原样 1:1 移植到 **DeepSeek Harness（`dsh`）** 的 `ctx.web` 能力接缝。

不需要注册账号、不需要 `DEEPSEEK_API_KEY` 或任何第三方搜索 API Key：装好后 DSH 原生 `web_search` 工具即可直接联网检索，并能在图形界面 **插件 → 网页搜索与获取** 里展示与切换。

## 后端与免 Key 实现

| 后端 | ID | 协议与端点 | 免 Key 细节 | 可选提额变量 |
| :--- | :--- | :--- | :--- | :--- |
| **Exa** | `exa` | MCP JSON-RPC `POST https://mcp.exa.ai/mcp`（`web_search_exa`） | 省略 `exaApiKey` 查询参数，走公共 MCP 免费额度；解析 `---` 分隔文本块 | `EXA_API_KEY` |
| **Tavily** | `tavily` | REST `POST https://api.tavily.com/search` | 注入 `X-Client-Name: opencode2` 与 `X-Tavily-Access-Mode: keyless` | `TAVILY_API_KEY` |
| **TinyFish** | `tinyfish` | MCP JSON-RPC `POST https://agent.tinyfish.ai/mcp`（`search`） | 注入 `X-TinyFish-Access-Mode: keyless` 并跳过 `initialize` 握手（配 Key 时自动走 `Mcp-Session-Id` 三步握手） | `TINYFISH_API_KEY` |
| **Firecrawl** | `firecrawl` | MCP JSON-RPC `POST https://mcp.firecrawl.dev/v2/mcp`（`firecrawl_search`） | 省略 `Authorization`，走按 IP 的免费配额 | `FIRECRAWL_API_KEY` |
| **Parallel** | `parallel` | MCP JSON-RPC `POST https://search.parallel.ai/mcp`（`web_search`） | 省略 `Authorization`，兼容 `structuredContent` 与文本 JSON | `PARALLEL_API_KEY` |

同时保留 OpenCode `packages/core/src/websearch.ts`、`mcp.ts` 的底层行为：

- **25 s 单次超时**（与调用方 `AbortSignal` 联动，会话取消即返回 `WEB_ABORTED`）＋ **256 KiB 流式响应上限**。
- **SSE / JSON 双协议自适应**，自动跳过 MCP 流里的 `notifications/*` 与 `ping` 帧。
- **`random` 会话亲和 + 冷却故障转移**（默认）：按模型路由保持后端亲和；命中 HTTP `429`（读 `Retry-After`，默认冷却 60 s）、`402`/`432`（冷却 15 min）或 MCP `result.isError: true` 配额错误（冷却 15 min）时当次自动切流。
- **零 `@deepseek-ai/*` 运行时依赖、零构建**：纯原生 ESM，Node `>= 20.3`；兼容范围以 `engines.dsh` 声明（见[发布与收录](#发布与收录)）。

## 安装

配置层只有一份，就是包内的 [`cordis.patch.yml`](cordis.patch.yml)：把 `web.config.searchProvider` 设为 `opencode-websearch`（并显式保留 `fetchProvider: http`，避免 `web_fetch` 歧义），再插入插件行。

```yaml
- id: web
  config: { searchProvider: opencode-websearch, fetchProvider: http }
- insert:
    - { id: web-search-opencode, name: 'dsh-web-search-opencode' }
```

### 从 GitHub（或 npm）

```bash
dsh plugin --profile web add github:wushap/dsh-web-search-opencode
# 可复现安装：锁定 release tag
dsh plugin --profile web add github:wushap/dsh-web-search-opencode#v1.0.1
```

### 本地目录（开发时）

```bash
dsh plugin --profile web add /path/to/dsh-web-search-opencode
```

`package.json` 已声明 `dsh.bundle.patch`，安装会自动把该层挂到 profile 顶层；重启 `dsh --profile web` 生效。

### 桌面端（`desktop` profile 被 Electron 独占时）

```bash
mkdir -p ~/.dsh/local-plugins
cp -R /path/to/dsh-web-search-opencode ~/.dsh/local-plugins/
ln -sfn ../../../local-plugins/dsh-web-search-opencode \
  ~/.dsh/profiles/desktop/node_modules/dsh-web-search-opencode
```

再把上面那段配置层追加到 `~/.dsh/profiles/desktop/cordis.patch.yml`，重启桌面端。

### 验证

```bash
dsh --profile web --dump-config | grep -A4 "^- id: web"
# 403: # == @deepseek-ai/dsh-base, patched by dsh-web-search-opencode
# 407:     searchProvider: opencode-websearch
```

## 可选配置

不改代码，用启动环境变量（系统环境或 `~/.dsh/.env`）或 patch 里的插件 `config` 控制：

- **`OPENCODE_WEBSEARCH_PROVIDER`**（`config.provider`）：默认 `random`；也可固定 `exa`、`tavily`、`tinyfish`、`firecrawl`、`parallel`。
- **`OPENCODE_WEBSEARCH_RESILIENT=1`**（`config.resilientKeylessFailover`）：默认关（严格对齐 OpenCode）；开启后免钥模式下遇 Cloudflare `403`、上游 `5xx`、网络抖动也进 60 s 冷却并切流。
- **提额 Key**：上表的 `*_API_KEY`，配了就自动带上。

## 测试

```bash
npm test     # 6/6：五后端线协议 + 冷却轮转 + ctx.web seam 集成
```

## 发布与收录

组合包元数据（`package.json`，均已就位）：

| 字段 | 值 | 说明 |
|---|---|---|
| `dsh.manifestVersion` | `1` | manifest 格式标识，与包版本无关 |
| `dsh.bundle.patch` | `./cordis.patch.yml` | 安装时应用的配置层；也可写成有序文件数组 |
| `engines.dsh` | `>=0.2.2-0 <0.3.0` | 安装与启动都过 `evaluatePluginCompatibility`（内部用 `semver.satisfies(..., { includePrerelease: true })`，故 `0.2.2-rc.x` 匹配）；不满足即拒绝；声明后 dsh 系 `peerDependencies` 不再参与判定 |
| `engines.node` | `>=20.3.0` | Node 下限 |
| `keywords` | `dsh` `dsh-plugin` `dsh-bundle` `deepseek-harness` `cordis` … | npm 与社区目录检索 |
| `icon` | `icon.svg`（**相对路径**） | GUI 图标。只接受包内相对文件，`.svg`/`.png`/`.jpg`/`.jpeg`/`.webp`，上限 256 KiB；写成 data URL 会被当绝对/URI 路径直接报错 |

```bash
npm test && npm pack --dry-run   # 14 文件 / 15.8 kB（test/ 不进包）
npm publish --access public      # 之后可直接 dsh plugin --profile web add dsh-web-search-opencode
git tag -a v1.0.1 -m v1.0.1 && git push origin v1.0.1
```

仓库侧：topics `dsh-plugin` `dsh-bundle` `deepseek-harness` `cordis` `opencode` `web-search` `websearch`；tag 推送会触发 [`.github/workflows/publish.yml`](.github/workflows/publish.yml)（需 secret `NPM_TOKEN`，未配置则跳过发布）。要进插件市场榜单，需向索引仓库提交条目：`{name, title, description{en,zh}, homepage, repository, metadata{category, keywords}, versions[{version, source{type}}]}`；也可在 **设置 → 插件市场 → 索引 URL** 挂自建索引自测。
