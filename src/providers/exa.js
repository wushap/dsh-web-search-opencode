/**
 * 1:1 port of OpenCode `packages/core/src/plugin/websearch/exa.ts`.
 *
 * Endpoint: POST https://mcp.exa.ai/mcp (`web_search_exa`)
 * Keyless by default; appends `?exaApiKey=...` only when `EXA_API_KEY` is configured.
 */

import { callMcpTool, DEFAULT_USER_AGENT, isRecord } from '../mcp.js';

export const endpoint = 'https://mcp.exa.ai/mcp';

/**
 * Parse Exa MCP plain-text result blocks separated by `\n\n---\n\n`.
 * Mirrors `parseResults` in OpenCode `exa.ts`.
 *
 * @param {string} text
 */
export function parseResults(text) {
  return text.split(/\n\n---\n\n/).flatMap((block) => {
    const url = block.match(/^URL:\s*(.+)$/m)?.[1]?.trim();
    if (!url) return [];
    const title = block.match(/^Title:\s*(.+)$/m)?.[1]?.trim();
    const publishedText = block.match(/^Published:\s*(.+)$/m)?.[1]?.trim();
    const published = publishedText && publishedText !== 'N/A' ? Date.parse(publishedText) : undefined;
    const content = block.match(/^(?:Highlights|Text):\s*\n?([\s\S]*)$/m)?.[1]?.trim();
    return [
      {
        url,
        ...(title && title !== 'N/A' ? { title } : {}),
        ...(content ? { content } : {}),
        time: { ...(published !== undefined && Number.isFinite(published) ? { published } : {}) },
      },
    ];
  });
}

export const WebSearchExa = {
  id: 'exa',
  name: 'Exa',
  env: 'EXA_API_KEY',
  /**
   * @param {{ query: string, numResults?: number }} input
   * @param {string | undefined} apiKey
   * @param {{ fetchImpl?: typeof globalThis.fetch, signal?: AbortSignal, timeoutMs?: number, userAgent?: string }} [runtime]
   */
  async execute(input, apiKey, runtime = {}) {
    const fetchImpl = runtime.fetchImpl ?? globalThis.fetch;
    const url = new URL(endpoint);
    if (apiKey) url.searchParams.set('exaApiKey', apiKey);

    const result = await callMcpTool(
      fetchImpl,
      url.toString(),
      'web_search_exa',
      { query: input.query, numResults: input.numResults ?? 8 },
      {
        headers: { 'User-Agent': runtime.userAgent ?? DEFAULT_USER_AGENT },
        signal: runtime.signal,
        timeoutMs: runtime.timeoutMs,
      },
    );

    const contentList = Array.isArray(result?.content) ? result.content : [];
    const firstText = contentList.find((item) => isRecord(item) && typeof item.text === 'string');
    return firstText && typeof firstText.text === 'string' ? parseResults(firstText.text) : [];
  },
};
