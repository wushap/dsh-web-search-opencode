/**
 * 1:1 port of OpenCode `packages/core/src/plugin/websearch/mcp.ts`.
 *
 * Handles Streamable HTTP JSON-RPC 2.0 `tools/call` requests with:
 * - 256 KiB bounded streaming body collection
 * - 25s request timeout merged with caller AbortSignal
 * - Direct JSON and SSE (`data: ...`) frame extraction (skipping notifications & pings)
 * - MCP `result.isError` detection (`WebSearchMcpToolError`) for quota/rate-limit rotation
 */

export const MAX_RESPONSE_BYTES = 256 * 1024;
export const DEFAULT_TIMEOUT_MS = 25_000;
export const DEFAULT_USER_AGENT = 'opencode/2.2.7';

/**
 * HTTP status error carrying response status and headers (`retry-after`) so
 * `failoverUntil()` in `service.js` mirrors OpenCode's `HttpClientError` checks.
 */
export class HttpStatusError extends Error {
  /**
   * @param {number} status
   * @param {Record<string, string>} headers
   * @param {string} url
   * @param {string} [bodyPreview]
   */
  constructor(status, headers, url, bodyPreview = '') {
    const suffix = bodyPreview ? `: ${bodyPreview.slice(0, 200)}` : '';
    super(`Web search request to ${url} failed (HTTP ${status})${suffix}`);
    this.name = 'HttpStatusError';
    this.status = status;
    this.headers = headers;
  }
}

/**
 * MCP servers report tool failures (such as exhausted keyless quota) as HTTP 200
 * with `result.isError === true`. Mirrors `WebSearchMcp.ToolError` in OpenCode.
 */
export class WebSearchMcpToolError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'WebSearchMcp.ToolError';
    this._tag = 'WebSearchMcp.ToolError';
  }
}

/** @param {unknown} value */
export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Compose caller cancellation signal with OpenCode's 25s per-request timeout.
 * Distinguishes caller cancellation (`WEB_ABORTED`) from timeout.
 *
 * @param {AbortSignal | undefined} callerSignal
 * @param {number} timeoutMs
 * @param {string} label
 */
export function createScopedSignal(callerSignal, timeoutMs, label) {
  if (callerSignal?.aborted) {
    const err = new Error('web search aborted');
    err.code = 'WEB_ABORTED';
    throw err;
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

  const mapAbortError = (cause) => {
    if (callerSignal?.aborted) {
      const err = new Error('web search aborted', { cause });
      err.code = 'WEB_ABORTED';
      return err;
    }
    if (timeoutSignal.aborted) {
      return new Error(`${label} request timed out`, { cause });
    }
    return cause instanceof Error ? cause : new Error(String(cause));
  };

  return { signal, mapAbortError };
}

/**
 * Read response body up to `maxBytes`, aborting immediately if exceeded.
 * Mirrors `collectBoundedResponseBody` in OpenCode.
 *
 * @param {Response} response
 * @param {number} maxBytes
 * @param {string} label
 * @returns {Promise<string>}
 */
export async function readBoundedBody(response, maxBytes, label) {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`${label} response exceeded ${maxBytes} bytes`);
    }
    return text;
  }

  const reader = response.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`${label} response exceeded ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Normalize Fetch `Headers` into a lowercase-keyed plain object.
 * @param {Headers} headers
 * @returns {Record<string, string>}
 */
export function headersToObject(headers) {
  /** @type {Record<string, string>} */
  const out = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

/**
 * Execute a JSON POST request with bounded response reading and status filtering.
 *
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string} url
 * @param {unknown} body
 * @param {{
 *   headers?: Record<string, string>,
 *   accept?: string,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 *   label: string,
 * }} options
 */
export async function postJsonChecked(fetchImpl, url, body, options) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  const { signal, mapAbortError } = createScopedSignal(options.signal, timeoutMs, options.label);

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: options.accept ?? 'application/json, text/event-stream',
        ...options.headers,
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (cause) {
    throw mapAbortError(cause);
  }

  const responseHeaders = headersToObject(response.headers);
  let text;
  try {
    text = await readBoundedBody(response, maxBytes, options.label);
  } catch (cause) {
    throw mapAbortError(cause);
  }

  if (!response.ok) {
    throw new HttpStatusError(response.status, responseHeaders, url, text);
  }

  return { text, headers: responseHeaders };
}

/**
 * Extract the JSON-RPC response matching a `tools/call` request from either a
 * plain JSON body or an SSE stream (`data: {...}`).
 *
 * Exact port of `extractResult` in OpenCode `mcp.ts`:
 * skips server notifications (no `id`) and server-to-client requests (has `method`).
 *
 * @param {string} body
 * @returns {{ result: unknown } | { error: Error } | undefined}
 */
export function extractResult(body) {
  const parse = (payload) => {
    const trimmed = payload.trim();
    if (!trimmed.startsWith('{')) return undefined;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
    if (!isRecord(message) || !('id' in message) || 'method' in message) return undefined;
    if (isRecord(message.error)) {
      return {
        error: new Error(typeof message.error.message === 'string' ? message.error.message : 'MCP request failed'),
      };
    }
    if (!('result' in message)) return undefined;
    return { result: message.result };
  };

  const trimmed = body.trim();
  const direct = trimmed ? parse(trimmed) : undefined;
  if (direct) return direct;

  for (const line of body.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const data = parse(line.substring(6));
    if (data) return data;
  }
  return undefined;
}

/**
 * Invoke an MCP tool via JSON-RPC 2.0 `tools/call`.
 * Mirrors `WebSearchMcp.call` in OpenCode `mcp.ts`.
 *
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string} url
 * @param {string} tool
 * @param {Record<string, unknown>} args
 * @param {{
 *   headers?: Record<string, string>,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<Record<string, unknown> | undefined>}
 */
export async function callMcpTool(fetchImpl, url, tool, args, options = {}) {
  const { text } = await postJsonChecked(
    fetchImpl,
    url,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: tool, arguments: args },
    },
    {
      headers: options.headers,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      label: tool,
    },
  );

  const extracted = extractResult(text);
  if (!extracted) return undefined;
  if ('error' in extracted) throw extracted.error;

  const result = extracted.result;
  if (!isRecord(result)) return undefined;

  if (result.isError === true) {
    const items = Array.isArray(result.content) ? result.content : [];
    const message =
      items
        .flatMap((item) => (isRecord(item) && typeof item.text === 'string' && item.text ? [item.text] : []))
        .join('\n') || `${tool} returned an error`;
    throw new WebSearchMcpToolError(message);
  }

  return result;
}
