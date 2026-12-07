import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { apply, DshOpenCodeWebSearchProvider, PROVIDER_ID } from '../src/index.js';
import { WebSearchMcpToolError } from '../src/mcp.js';
import { OpenCodeWebSearchService, QUOTA_COOLDOWN_MS } from '../src/service.js';

/**
 * Build a mock `fetch` recording every request.
 * @param {(url: string, init: RequestInit, callIndex: number) => Promise<Response> | Response} handler
 */
function makeMockFetch(handler) {
  /** @type {Array<{ url: string, method: string, headers: Record<string, string>, body: any }>} */
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const rawHeaders = init.headers ?? {};
    /** @type {Record<string, string>} */
    const headers = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      headers[k.toLowerCase()] = String(v);
    }
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ url: String(url), method: init.method ?? 'GET', headers, body });
    return await handler(String(url), init, calls.length - 1);
  };
  return { fetchImpl, calls };
}

describe('OpenCode 1:1 provider wire protocols', () => {
  it('Exa: keyless by default and appends ?exaApiKey when EXA_API_KEY is present, skipping leading SSE notifications', async () => {
    const sseBody = [
      `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'searching' } })}\n\n`,
      `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' })}\n\n`,
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [
            {
              type: 'text',
              text: 'Title: Effect\nURL: https://effect.website\nPublished: 2026-07-25T00:00:00.000Z\nAuthor: N/A\nHighlights:\nEffect documentation',
            },
          ],
        },
      })}\n\n`,
    ].join('');

    const { fetchImpl, calls } = makeMockFetch(() => new Response(sseBody, { status: 200 }));
    let exaKey;
    const svc = new OpenCodeWebSearchService({
      selection: 'exa',
      fetchImpl,
      resolveCredential: () => exaKey,
    });

    const keylessOut = await svc.query({ query: 'effect typescript' });
    assert.equal(keylessOut.providerID, 'exa');
    assert.equal(calls[0].url, 'https://mcp.exa.ai/mcp');
    assert.deepEqual(calls[0].body, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'web_search_exa', arguments: { query: 'effect typescript', numResults: 8 } },
    });
    assert.deepEqual(keylessOut.results, [
      {
        url: 'https://effect.website',
        title: 'Effect',
        content: 'Effect documentation',
        time: { published: Date.parse('2026-07-25T00:00:00.000Z') },
      },
    ]);

    exaKey = 'exa secret';
    await svc.query({ query: 'effect typescript' });
    assert.equal(calls[1].url, 'https://mcp.exa.ai/mcp?exaApiKey=exa+secret');
  });

  it('Tavily: sends X-Client-Name: opencode2 + X-Tavily-Access-Mode: keyless without key, and Bearer with key', async () => {
    const { fetchImpl, calls } = makeMockFetch(() =>
      new Response(
        JSON.stringify({
          results: [{ url: 'https://effect.website', title: 'Effect', content: 'Effect docs' }],
        }),
        { status: 200 },
      ),
    );
    let tavilyKey;
    const svc = new OpenCodeWebSearchService({
      selection: 'tavily',
      fetchImpl,
      resolveCredential: () => tavilyKey,
    });

    await svc.query({ query: 'effect typescript' });
    assert.equal(calls[0].url, 'https://api.tavily.com/search');
    assert.equal(calls[0].headers['x-client-name'], 'opencode2');
    assert.equal(calls[0].headers['x-tavily-access-mode'], 'keyless');
    assert.equal(calls[0].headers.authorization, undefined);
    assert.deepEqual(calls[0].body, {
      query: 'effect typescript',
      search_depth: 'basic',
      chunks_per_source: 3,
      max_results: 8,
    });

    tavilyKey = 'tvly-secret';
    await svc.query({ query: 'effect typescript' });
    assert.equal(calls[1].headers.authorization, 'Bearer tvly-secret');
    assert.equal(calls[1].headers['x-tavily-access-mode'], undefined);
  });

  it('TinyFish: keyless skips initialize; keyed performs initialize + notifications/initialized + Mcp-Session-Id', async () => {
    const { fetchImpl, calls } = makeMockFetch((_url, _init, idx) => {
      if (idx === 1) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
          status: 200,
          headers: { 'Mcp-Session-Id': 'ses_tinyfish' },
        });
      }
      if (idx === 2) {
        return new Response('', { status: 200 });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  results: [{ url: 'https://effect.website', title: 'Effect', snippet: 'Effect snippet' }],
                }),
              },
            ],
          },
        }),
        { status: 200 },
      );
    });

    let tinyKey;
    const svc = new OpenCodeWebSearchService({
      selection: 'tinyfish',
      fetchImpl,
      resolveCredential: () => tinyKey,
    });

    const out1 = await svc.query({ query: 'effect' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers['x-tinyfish-access-mode'], 'keyless');
    assert.equal(out1.results[0].content, 'Effect snippet');

    tinyKey = 'tf-secret';
    await svc.query({ query: 'effect' });
    assert.equal(calls.length, 4);
    assert.equal(calls[1].body.method, 'initialize');
    assert.equal(calls[2].body.method, 'notifications/initialized');
    assert.equal(calls[3].headers['x-api-key'], 'tf-secret');
    assert.equal(calls[3].headers['mcp-session-id'], 'ses_tinyfish');
    assert.equal(calls[3].headers['x-tinyfish-access-mode'], undefined);
  });

  it('Firecrawl & Parallel: decode keyless MCP responses properly', async () => {
    const { fetchImpl } = makeMockFetch((url) => {
      if (url.includes('firecrawl')) {
        return new Response(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    data: { web: [{ url: 'https://firecrawl.dev', title: 'Firecrawl', description: 'Web data' }] },
                  }),
                },
              ],
            },
          })}\n\n`,
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  results: [
                    {
                      url: 'https://parallel.ai',
                      title: 'Parallel',
                      publish_date: '2026-08-01T00:00:00Z',
                      excerpts: ['Excerpt A', 'Excerpt B'],
                    },
                  ],
                }),
              },
            ],
          },
        }),
        { status: 200 },
      );
    });

    const svc = new OpenCodeWebSearchService({ fetchImpl, resolveCredential: () => undefined });
    const fc = await svc.query({ query: 'fc', providerID: 'firecrawl' });
    assert.equal(fc.results[0].url, 'https://firecrawl.dev');
    assert.equal(fc.results[0].content, 'Web data');

    const pl = await svc.query({ query: 'pl', providerID: 'parallel' });
    assert.equal(pl.results[0].url, 'https://parallel.ai');
    assert.equal(pl.results[0].content, 'Excerpt A\n\nExcerpt B');
  });
});

describe('OpenCode random affinity & cooldown rotation + DSH ctx.web seam integration', () => {
  it('sticks to session provider and rotates with cooldown on HTTP 429, HTTP 432, and MCP isError', async () => {
    let now = 1_000_000;
    let step = 0;

    const { fetchImpl } = makeMockFetch((url) => {
      step += 1;
      if (url.includes('exa')) {
        // Step 1: MCP rate limit reported via 200 + isError: true
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { isError: true, content: [{ type: 'text', text: "You've hit the free MCP rate limit." }] },
          }),
          { status: 200 },
        );
      }
      if (url.includes('firecrawl')) {
        // Step 2: HTTP 429 with Retry-After: 120
        return new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '120' } });
      }
      if (url.includes('parallel')) {
        // Step 3: HTTP 432 quota exhausted
        return new Response('Plan limit reached', { status: 432 });
      }
      if (url.includes('tavily')) {
        return new Response(
          JSON.stringify({
            results: [{ url: 'https://dsh.example/ok', title: 'DSH OK', content: 'Recovered via Tavily keyless' }],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const svc = new OpenCodeWebSearchService({
      selection: 'random',
      fetchImpl,
      clock: () => now,
      random: () => 0, // deterministic order: exa -> firecrawl -> parallel -> tavily
      resolveCredential: () => undefined,
    });

    const res1 = await svc.query({ query: 'failover test' }, { sessionID: 'ses_1' });
    assert.equal(res1.providerID, 'tavily');
    assert.equal(step, 4);
    assert.equal(svc.cooldowns.get('exa')?.until, now + QUOTA_COOLDOWN_MS);
    assert.equal(svc.cooldowns.get('firecrawl')?.until, now + 120_000);
    assert.equal(svc.cooldowns.get('parallel')?.until, now + QUOTA_COOLDOWN_MS);
    assert.ok(svc.cooldowns.get('exa')?.error.cause instanceof WebSearchMcpToolError);

    // Subsequent query in same session reuses sticky 'tavily' immediately without re-probing cooled-down backends
    const res2 = await svc.query({ query: 'second query' }, { sessionID: 'ses_1' });
    assert.equal(res2.providerID, 'tavily');
    assert.equal(step, 5);
  });

  it('registers into DSH ctx.web, formats WebSearchSource fields, truncates to maxResults, and preserves WEB_ABORTED', async () => {
    /** @type {any[]} */
    const registered = [];
    const mockCtx = {
      web: {
        registerSearchProvider(p) {
          registered.push(p);
          return () => {};
        },
      },
    };

    apply(mockCtx, { provider: 'tavily' });
    assert.equal(registered.length, 1);
    assert.equal(registered[0].id, PROVIDER_ID);
    assert.equal(registered[0].available(), true);

    const { fetchImpl } = makeMockFetch(() =>
      new Response(
        JSON.stringify({
          results: [
            { url: 'https://a.test', title: 'A', content: 'Alpha summary content' },
            { url: 'https://b.test', title: 'B', content: 'Beta summary content' },
          ],
        }),
        { status: 200 },
      ),
    );

    const dshProvider = new DshOpenCodeWebSearchProvider({
      service: new OpenCodeWebSearchService({
        selection: 'tavily',
        fetchImpl,
        resolveCredential: () => undefined,
      }),
    });

    const out = await dshProvider.search({ query: 'test dsh', maxResults: 1 });
    assert.equal(out.truncated, true);
    assert.deepEqual(out.sources, [
      {
        url: 'https://a.test',
        title: 'A',
        snippet: 'Alpha summary content',
        summary: 'Alpha summary content',
      },
    ]);

    const abortController = new AbortController();
    abortController.abort();
    await assert.rejects(
      () => dshProvider.search({ query: 'cancelled' }, abortController.signal),
      (err) => err.code === 'WEB_ABORTED',
    );
  });
});
