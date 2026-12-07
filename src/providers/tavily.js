/**
 * 1:1 port of OpenCode `packages/core/src/plugin/websearch/tavily.ts`.
 *
 * Endpoint: POST https://api.tavily.com/search
 * Sends `X-Client-Name: opencode2` + `X-Tavily-Access-Mode: keyless` when `TAVILY_API_KEY` is absent,
 * or `Authorization: Bearer <key>` when configured.
 */

import { DEFAULT_USER_AGENT, isRecord, postJsonChecked } from '../mcp.js';

export const endpoint = 'https://api.tavily.com/search';

export const WebSearchTavily = {
  id: 'tavily',
  name: 'Tavily',
  env: 'TAVILY_API_KEY',
  /**
   * @param {{ query: string, numResults?: number }} input
   * @param {string | undefined} apiKey
   * @param {{ fetchImpl?: typeof globalThis.fetch, signal?: AbortSignal, timeoutMs?: number, userAgent?: string }} [runtime]
   */
  async execute(input, apiKey, runtime = {}) {
    const fetchImpl = runtime.fetchImpl ?? globalThis.fetch;
    const { text } = await postJsonChecked(
      fetchImpl,
      endpoint,
      {
        query: input.query,
        search_depth: 'basic',
        chunks_per_source: 3,
        max_results: input.numResults ?? 8,
      },
      {
        accept: 'application/json',
        headers: {
          'User-Agent': runtime.userAgent ?? DEFAULT_USER_AGENT,
          'X-Client-Name': 'opencode2',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : { 'X-Tavily-Access-Mode': 'keyless' }),
        },
        signal: runtime.signal,
        timeoutMs: runtime.timeoutMs,
        label: 'Tavily web search',
      },
    );

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new Error('Tavily returned invalid JSON', { cause });
    }

    if (!isRecord(parsed) || !Array.isArray(parsed.results)) {
      throw new Error('Tavily response missing results array');
    }

    return parsed.results.flatMap((item) => {
      if (!isRecord(item) || typeof item.url !== 'string' || !item.url || typeof item.title !== 'string') {
        return [];
      }
      return [
        {
          url: item.url,
          title: item.title,
          ...(typeof item.content === 'string' && item.content ? { content: item.content } : {}),
          time: {},
        },
      ];
    });
  },
};
