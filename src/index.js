/**
 * DeepSeek Harness (`ctx.web`) adapter for OpenCode's keyless WebSearch service.
 *
 * Registers `opencode-websearch` into `ctx.web.registerSearchProvider(...)` with:
 * - Zero `@deepseek-ai/*` runtime imports or peerDependencies (passes all DSH version compatibility gates)
 * - Bilingual UI picker metadata (`title` + `description`) for DSH Settings -> Web Search & Fetch
 * - Clean mapping of OpenCode `{ url, title, content, time.published }` to DSH `WebSearchSource`
 *   (`snippet` for compact UI cards, `summary` for full model-facing context, ISO `publishedAt`)
 * - Seamless optional API key resolution (`EXA_API_KEY`, `FIRECRAWL_API_KEY`, `PARALLEL_API_KEY`,
 *   `TAVILY_API_KEY`, `TINYFISH_API_KEY`) from `process.env`
 */

import { OpenCodeWebSearchService } from './service.js';

export const PROVIDER_ID = 'opencode-websearch';
export const SNIPPET_PREVIEW_MAX_CHARS = 240;

export { OpenCodeWebSearchService } from './service.js';
export { WebSearchPlugins } from './providers/index.js';
export { HttpStatusError, WebSearchMcpToolError } from './mcp.js';

/**
 * Create a DSH-compatible `WebError` (`error.code = 'WEB_PROVIDER_ERROR'`).
 * @param {string} message
 * @param {unknown} [cause]
 */
export function webProviderError(message, cause) {
  const error = new Error(message, cause !== undefined ? { cause } : undefined);
  error.code = 'WEB_PROVIDER_ERROR';
  return error;
}

/**
 * Build a concise display `snippet` from longer `content` without splitting UTF-16 surrogate pairs.
 * @param {string} text
 * @param {number} maxChars
 */
function makeSnippet(text, maxChars = SNIPPET_PREVIEW_MAX_CHARS) {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  const codePoints = Array.from(collapsed);
  if (codePoints.length <= maxChars) return collapsed;
  return `${codePoints.slice(0, maxChars).join('')}…`;
}

/**
 * Project one OpenCode `WebSearch.Result` into DSH's `WebSearchSource`.
 * @param {{ url: string, title?: string, content?: string, time?: { published?: number } }} item
 */
export function toDshWebSearchSource(item) {
  const url = typeof item?.url === 'string' ? item.url.trim() : '';
  if (!url) return undefined;

  /** @type {{ url: string, title?: string, snippet?: string, summary?: string, publishedAt?: string }} */
  const source = { url };

  if (typeof item.title === 'string' && item.title.trim()) {
    source.title = item.title.trim();
  }

  if (typeof item.content === 'string' && item.content.trim()) {
    const trimmed = item.content.trim();
    source.summary = trimmed;
    source.snippet = makeSnippet(trimmed);
  }

  const published = item.time?.published;
  if (typeof published === 'number' && Number.isFinite(published)) {
    source.publishedAt = new Date(published).toISOString();
  }

  return source;
}

/**
 * DSH `WebSearchProvider` implementation backed by `OpenCodeWebSearchService`.
 */
export class DshOpenCodeWebSearchProvider {
  /**
   * @param {{
   *   service?: OpenCodeWebSearchService,
   *   getSelection?: () => string,
   *   log?: (msg: string) => void,
   * }} [options]
   */
  constructor(options = {}) {
    this.id = PROVIDER_ID;
    this.title = 'OpenCode Web Search (Keyless)';
    this.description = {
      en: 'Keyless web search ported 1:1 from OpenCode (Exa, Firecrawl, Parallel, Tavily, TinyFish) with automatic rate-limit and quota failover. Optional provider API keys in environment variables upgrade limits seamlessly.',
      zh: '原样移植自 OpenCode 的免 Key 联网搜索服务（内置 Exa、Firecrawl、Parallel、Tavily、TinyFish），支持 429 限流与配额耗尽自动冷却轮换；无需注册即可免费使用，也可按需通过环境变量配置对应 API Key 提升额度。',
    };
    this.service = options.service ?? new OpenCodeWebSearchService();
    this.getSelection = options.getSelection;
    this.log = options.log;
  }

  /** Cheap synchronous check required by `ctx.web`; keyless backends are always locally usable. */
  available() {
    return true;
  }

  /**
   * Execute one search request from `ctx.web.search(request, signal)`.
   *
   * @param {{ query: string, maxResults?: number, llmProvider?: string }} request
   * @param {AbortSignal} [signal]
   */
  async search(request, signal) {
    const query = typeof request?.query === 'string' ? request.query.trim() : '';
    if (!query) {
      throw webProviderError('web_search requires a non-empty query');
    }

    const activeSelection = this.getSelection?.();
    if (activeSelection) {
      this.service.select(activeSelection);
    }

    const maxResults =
      typeof request.maxResults === 'number' && Number.isFinite(request.maxResults)
        ? Math.max(1, Math.floor(request.maxResults))
        : undefined;

    let response;
    try {
      response = await this.service.query(
        {
          query,
          numResults: maxResults ?? 8,
        },
        {
          // Scope sticky random affinity by model route when present, matching OpenCode's session affinity slot.
          sessionID: request.llmProvider,
          signal,
        },
      );
    } catch (cause) {
      if (cause?.code === 'WEB_ABORTED') throw cause;
      const message = cause instanceof Error ? cause.message : String(cause);
      throw webProviderError(`OpenCode web search failed: ${message}`, cause);
    }

    const mapped = response.results.flatMap((item) => {
      const src = toDshWebSearchSource(item);
      return src ? [src] : [];
    });

    const sources = maxResults === undefined ? mapped : mapped.slice(0, maxResults);
    this.log?.(`served "${query}" via ${response.providerID} (${sources.length} sources)`);

    return {
      sources,
      truncated: sources.length < mapped.length,
    };
  }
}

/** Cordis plugin name for DSH diagnostics. */
export const name = 'web-search-opencode';

/** Only depends on the `ctx.web` capability seam. */
export const inject = ['web'];

/**
 * Cordis plugin entry: registers `opencode-websearch` into `ctx.web`.
 *
 * Configuration knobs (via `cordis.patch.yml` `config` or environment variables):
 * - `provider` / `$OPENCODE_WEBSEARCH_PROVIDER`: `"random"` (default) | `"exa"` | `"firecrawl"` | `"parallel"` | `"tavily"` | `"tinyfish"`
 * - `resilientKeylessFailover` / `$OPENCODE_WEBSEARCH_RESILIENT`: `"1"` or `true` to also rotate on keyless 403/5xx/network errors
 *
 * @param {any} ctx
 * @param {{ provider?: string, timeoutMs?: number, resilientKeylessFailover?: boolean }} [config]
 */
export function apply(ctx, config = {}) {
  const envResilient = process.env.OPENCODE_WEBSEARCH_RESILIENT;
  const resilientKeylessFailover =
    config?.resilientKeylessFailover ?? (envResilient === '1' || envResilient === 'true');

  const resolveSelection = () =>
    config?.provider?.trim() || process.env.OPENCODE_WEBSEARCH_PROVIDER?.trim() || 'random';

  const service = new OpenCodeWebSearchService({
    selection: resolveSelection(),
    timeoutMs: config?.timeoutMs,
    resilientKeylessFailover,
  });

  const log = (message) => {
    try {
      ctx.logger?.info?.(`[${PROVIDER_ID}] ${message}`);
    } catch {
      /* never fail a search due to logging */
    }
  };

  ctx.web.registerSearchProvider(
    new DshOpenCodeWebSearchProvider({
      service,
      getSelection: resolveSelection,
      log,
    }),
  );
}
