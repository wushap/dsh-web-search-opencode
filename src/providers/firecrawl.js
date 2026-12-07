/**
 * 1:1 port of OpenCode `packages/core/src/plugin/websearch/firecrawl.ts`.
 *
 * Endpoint: POST https://mcp.firecrawl.dev/v2/mcp (`firecrawl_search`)
 * Keyless by default; sets `Authorization: Bearer <key>` only when `FIRECRAWL_API_KEY` is configured.
 */

import { callMcpTool, DEFAULT_USER_AGENT, isRecord } from '../mcp.js';

export const endpoint = 'https://mcp.firecrawl.dev/v2/mcp';

export const WebSearchFirecrawl = {
  id: 'firecrawl',
  name: 'Firecrawl',
  env: 'FIRECRAWL_API_KEY',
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
      'firecrawl_search',
      { query: input.query, limit: input.numResults ?? 8 },
      {
        headers: {
          'User-Agent': runtime.userAgent ?? DEFAULT_USER_AGENT,
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        signal: runtime.signal,
        timeoutMs: runtime.timeoutMs,
      },
    );

    const contentList = Array.isArray(result?.content) ? result.content : [];
    const firstText = contentList.find((item) => isRecord(item) && typeof item.text === 'string');
    if (!firstText || typeof firstText.text !== 'string') return [];

    let parsed;
    try {
      parsed = JSON.parse(firstText.text);
    } catch {
      return [];
    }

    const webItems = Array.isArray(parsed?.data?.web) ? parsed.data.web : [];
    return webItems.flatMap((item) => {
      if (!isRecord(item) || typeof item.url !== 'string' || !item.url) return [];
      return [
        {
          url: item.url,
          ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
          ...(typeof item.description === 'string' && item.description ? { content: item.description } : {}),
          time: {},
        },
      ];
    });
  },
};
