/**
 * 1:1 port of OpenCode `packages/core/src/plugin/websearch/tinyfish.ts`.
 *
 * Endpoint: POST https://agent.tinyfish.ai/mcp (`search`)
 * - Keyless mode: sends `X-TinyFish-Access-Mode: keyless` directly with no MCP `initialize` handshake.
 * - Keyed mode (`TINYFISH_API_KEY`): sends `X-API-Key`, performs `initialize` + `notifications/initialized`,
 *   and attaches the returned `Mcp-Session-Id` header.
 */

import { callMcpTool, DEFAULT_USER_AGENT, isRecord, postJsonChecked } from '../mcp.js';

export const endpoint = 'https://agent.tinyfish.ai/mcp';

/**
 * Perform stateful MCP session handshake required only for keyed TinyFish requests.
 * Mirrors `initialize` in OpenCode `tinyfish.ts`.
 *
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {Record<string, string>} headers
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} options
 */
async function initializeSession(fetchImpl, headers, options) {
  const initResp = await postJsonChecked(
    fetchImpl,
    endpoint,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'opencode', version: '1.0' },
      },
    },
    {
      headers,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      label: 'TinyFish initialize',
    },
  );

  const session = initResp.headers['mcp-session-id'];
  if (!session) {
    throw new Error('TinyFish MCP initialize did not return an Mcp-Session-Id header');
  }

  await postJsonChecked(
    fetchImpl,
    endpoint,
    {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    },
    {
      headers: { ...headers, 'Mcp-Session-Id': session },
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      label: 'TinyFish initialized notification',
    },
  );

  return session;
}

export const WebSearchTinyFish = {
  id: 'tinyfish',
  name: 'TinyFish',
  env: 'TINYFISH_API_KEY',
  /**
   * @param {{ query: string, numResults?: number }} input
   * @param {string | undefined} apiKey
   * @param {{ fetchImpl?: typeof globalThis.fetch, signal?: AbortSignal, timeoutMs?: number, userAgent?: string }} [runtime]
   */
  async execute(input, apiKey, runtime = {}) {
    const fetchImpl = runtime.fetchImpl ?? globalThis.fetch;
    const headers = {
      'User-Agent': runtime.userAgent ?? DEFAULT_USER_AGENT,
      ...(apiKey ? { 'X-API-Key': apiKey } : { 'X-TinyFish-Access-Mode': 'keyless' }),
    };

    const session = apiKey
      ? await initializeSession(fetchImpl, headers, { signal: runtime.signal, timeoutMs: runtime.timeoutMs })
      : undefined;

    const result = await callMcpTool(
      fetchImpl,
      endpoint,
      'search',
      { query: input.query },
      {
        headers: {
          ...headers,
          ...(session === undefined ? {} : { 'Mcp-Session-Id': session }),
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

    const items = Array.isArray(parsed?.results) ? parsed.results : [];
    return items.flatMap((item) => {
      if (!isRecord(item) || typeof item.url !== 'string' || !item.url || typeof item.title !== 'string') {
        return [];
      }
      return [
        {
          url: item.url,
          title: item.title,
          ...(typeof item.snippet === 'string' && item.snippet ? { content: item.snippet } : {}),
          time: {},
        },
      ];
    });
  },
};
