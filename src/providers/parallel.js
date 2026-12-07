/**
 * 1:1 port of OpenCode `packages/core/src/plugin/websearch/parallel.ts`.
 *
 * Endpoint: POST https://search.parallel.ai/mcp (`web_search`)
 * Keyless by default; sets `Authorization: Bearer <key>` when `PARALLEL_API_KEY` is configured.
 * Supports both `structuredContent.results` (OpenCode schema) and JSON-encoded `content[].text`
 * returned by Parallel's live keyless MCP endpoint.
 */

import { callMcpTool, DEFAULT_USER_AGENT, isRecord } from '../mcp.js';

export const endpoint = 'https://search.parallel.ai/mcp';

/** @param {unknown[]} rawResults */
function mapParallelItems(rawResults) {
  return rawResults.flatMap((item) => {
    if (!isRecord(item) || typeof item.url !== 'string' || !item.url) return [];
    const published =
      typeof item.publish_date === 'string' && item.publish_date ? Date.parse(item.publish_date) : undefined;
    const excerpts = Array.isArray(item.excerpts)
      ? item.excerpts.filter((e) => typeof e === 'string' && e.length > 0)
      : [];
    return [
      {
        url: item.url,
        ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
        ...(excerpts.length > 0 ? { content: excerpts.join('\n\n') } : {}),
        time: { ...(published !== undefined && Number.isFinite(published) ? { published } : {}) },
      },
    ];
  });
}

export const WebSearchParallel = {
  id: 'parallel',
  name: 'Parallel',
  env: 'PARALLEL_API_KEY',
  /**
   * @param {{ query: string, numResults?: number }} input
   * @param {string | undefined} apiKey
   * @param {{ fetchImpl?: typeof globalThis.fetch, signal?: AbortSignal, timeoutMs?: number, userAgent?: string }} [runtime]
   */
  async execute(input, apiKey, runtime = {}) {
    const fetchImpl = runtime.fetchImpl ?? globalThis.fetch;
    const result = await callMcpTool(
      fetchImpl,
      endpoint,
      'web_search',
      {
        objective: input.query,
        search_queries: [input.query],
      },
      {
        headers: {
          'User-Agent': runtime.userAgent ?? DEFAULT_USER_AGENT,
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        signal: runtime.signal,
        timeoutMs: runtime.timeoutMs,
      },
    );

    if (isRecord(result?.structuredContent) && Array.isArray(result.structuredContent.results)) {
      return mapParallelItems(result.structuredContent.results);
    }

    const contentList = Array.isArray(result?.content) ? result.content : [];
    const firstText = contentList.find((item) => isRecord(item) && typeof item.text === 'string');
    if (!firstText || typeof firstText.text !== 'string') return [];

    try {
      const parsed = JSON.parse(firstText.text);
      if (isRecord(parsed) && Array.isArray(parsed.results)) {
        return mapParallelItems(parsed.results);
      }
    } catch {
      /* ignore non-JSON fallback */
    }
    return [];
  },
};
