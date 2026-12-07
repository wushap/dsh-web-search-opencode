/**
 * 1:1 port of OpenCode `packages/core/src/websearch.ts` (`@opencode/WebSearch`).
 *
 * Preserves OpenCode's exact scheduling & failover semantics:
 * - Supports `"random"` selection (default) or pinning a specific provider id
 *   (`"exa" | "firecrawl" | "parallel" | "tavily" | "tinyfish"`).
 * - Sticky provider affinity per `sessionID` (or shared default slot when `sessionID` is omitted).
 * - Process-wide `cooldowns` map:
 *   - `WebSearchMcpToolError` (`isError: true`) -> 15 min cooldown (`QUOTA_COOLDOWN`)
 *   - HTTP `429` -> `Retry-After` header (seconds or HTTP-date), default 60s
 *   - HTTP `402` or `432` -> 15 min cooldown (`QUOTA_COOLDOWN`)
 *   - Pinned providers never silently fail over.
 *   - Optional `resilientKeylessFailover` (off by default for strict 1:1 parity, or enabled via
 *     config/env) additionally rotates on keyless network/TLS/5xx/403 blocks (e.g. Cloudflare TLS fingerprint blocks).
 */

import { HttpStatusError, WebSearchMcpToolError } from './mcp.js';
import { WebSearchPlugins } from './providers/index.js';

export const QUOTA_COOLDOWN_MS = 15 * 60_000;
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;

export class WebSearchRequestError extends Error {
  /**
   * @param {string} providerID
   * @param {unknown} cause
   */
  constructor(providerID, cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`[${providerID}] ${reason}`, { cause });
    this.name = 'WebSearch.Request';
    this.providerID = providerID;
  }
}

/**
 * Parse `Retry-After` header value into cooldown duration in milliseconds.
 * Exact port of `cooldownMillis` in OpenCode `websearch.ts`.
 *
 * @param {string | undefined} value
 * @param {number} now
 */
export function cooldownMillis(value, now) {
  if (!value?.trim()) return DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : DEFAULT_RATE_LIMIT_COOLDOWN_MS;
}

/**
 * Determine cooldown timestamp (`until`) when a `random` query fails.
 * Exact port of `failoverUntil` in OpenCode `websearch.ts`, plus optional
 * `resilientKeyless` extension when explicitly opted in.
 *
 * @param {unknown} cause
 * @param {number} now
 * @param {boolean} [resilientKeyless]
 * @returns {number | undefined}
 */
export function failoverUntil(cause, now, resilientKeyless = false) {
  if (cause instanceof WebSearchMcpToolError) return now + QUOTA_COOLDOWN_MS;
  if (cause instanceof HttpStatusError) {
    const status = cause.status;
    if (status === 429) return now + cooldownMillis(cause.headers['retry-after'], now);
    if (status === 402 || status === 432) return now + QUOTA_COOLDOWN_MS;
    if (resilientKeyless && (status === 403 || status >= 500)) {
      return now + DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    }
    return undefined;
  }
  if (resilientKeyless && cause instanceof Error && cause.code !== 'WEB_ABORTED') {
    return now + DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  }
  return undefined;
}

export class OpenCodeWebSearchService {
  /**
   * @param {{
   *   providers?: typeof WebSearchPlugins,
   *   selection?: string,
   *   resolveCredential?: (providerId: string, envName: string) => Promise<string | undefined> | string | undefined,
   *   clock?: () => number,
   *   random?: () => number,
   *   fetchImpl?: typeof globalThis.fetch,
   *   timeoutMs?: number,
   *   userAgent?: string,
   *   resilientKeylessFailover?: boolean,
   * }} [options]
   */
  constructor(options = {}) {
    /** @type {Map<string, (typeof WebSearchPlugins)[number]>} */
    this.providers = new Map();
    for (const p of options.providers ?? WebSearchPlugins) {
      this.providers.set(p.id, p);
    }
    this.selection = options.selection ?? 'random';
    this.resolveCredential =
      options.resolveCredential ??
      ((_id, envName) => {
        const val = process.env[envName]?.trim();
        return val ? val : undefined;
      });
    this.clock = options.clock ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs = options.timeoutMs;
    this.userAgent = options.userAgent;
    this.resilientKeylessFailover = options.resilientKeylessFailover ?? false;

    /** @type {Map<string, { until: number, error: WebSearchRequestError }>} */
    this.cooldowns = new Map();
    /** @type {Map<string | undefined, { provider?: string }>} */
    this.preferred = new Map();
  }

  /** @param {string} selection */
  select(selection) {
    this.selection = selection;
  }

  /** @param {string | undefined} sessionID */
  clearSession(sessionID) {
    this.preferred.delete(sessionID);
  }

  listProviders() {
    return Array.from(this.providers.values(), (p) => ({ id: p.id, name: p.name })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  /**
   * Pick or reuse a sticky random provider that is neither cooling down nor already attempted.
   * Exact port of `randomProvider` in OpenCode `websearch.ts`.
   *
   * @param {number} now
   * @param {{ provider?: string }} affinity
   * @param {Set<string>} [attempted]
   */
  pickRandomProvider(now, affinity, attempted) {
    for (const [id, cooldown] of this.cooldowns.entries()) {
      if (cooldown.until <= now || !this.providers.has(id)) {
        this.cooldowns.delete(id);
      }
    }
    const current = affinity.provider === undefined ? undefined : this.providers.get(affinity.provider);
    if (current && !this.cooldowns.has(current.id) && !attempted?.has(current.id)) {
      return current;
    }
    const available = Array.from(this.providers.values()).filter(
      (p) => !this.cooldowns.has(p.id) && !attempted?.has(p.id),
    );
    if (available.length === 0) return undefined;
    const chosen = available[Math.floor(this.random() * available.length)];
    if (chosen) affinity.provider = chosen.id;
    return chosen;
  }

  /**
   * Run a search query with OpenCode's exact selection & cooldown rotation loop.
   *
   * @param {{ query: string, providerID?: string, numResults?: number }} input
   * @param {{
   *   sessionID?: string,
   *   signal?: AbortSignal,
   *   onProvider?: (provider: { id: string, name: string }) => void,
   * }} [options]
   */
  async query(input, options = {}) {
    const choice = input.providerID ? undefined : this.selection;
    let provider;

    if (input.providerID) {
      provider = this.providers.get(input.providerID);
      if (!provider) {
        throw new Error(`WebSearch provider not found: ${input.providerID}`);
      }
    } else if (choice === 'random') {
      const active = this.preferred.get(undefined)?.provider;
      provider =
        (active === undefined ? undefined : this.providers.get(active)) ?? this.providers.values().next().value;
    } else if (choice) {
      provider = this.providers.get(choice);
      if (!provider) {
        throw new Error(`WebSearch provider not found: ${choice}`);
      }
    }

    if (!provider) {
      throw new Error('No WebSearch provider registered');
    }

    const affinity = this.preferred.get(options.sessionID) ?? { provider: undefined };
    if (choice === 'random') {
      this.preferred.set(options.sessionID, affinity);
      provider = this.pickRandomProvider(this.clock(), affinity) ?? provider;
    }

    /** @type {Set<string>} */
    const attempted = new Set();

    while (true) {
      options.onProvider?.({ id: provider.id, name: provider.name });
      let cooldown = choice === 'random' ? this.cooldowns.get(provider.id) : undefined;
      const startNow = this.clock();

      if (!cooldown || cooldown.until <= startNow) {
        attempted.add(provider.id);
        try {
          const apiKey = await this.resolveCredential(provider.id, provider.env);
          const results = await provider.execute(
            { query: input.query, numResults: input.numResults },
            apiKey,
            {
              fetchImpl: this.fetchImpl,
              signal: options.signal,
              timeoutMs: this.timeoutMs,
              userAgent: this.userAgent,
            },
          );
          return { providerID: provider.id, results };
        } catch (cause) {
          if (cause?.code === 'WEB_ABORTED') throw cause;
          const error = new WebSearchRequestError(provider.id, cause);
          const failNow = this.clock();
          const apiKeyUsed = await Promise.resolve(this.resolveCredential(provider.id, provider.env)).catch(
            () => undefined,
          );
          const allowResilient = this.resilientKeylessFailover && !apiKeyUsed;
          const until = choice === 'random' ? failoverUntil(cause, failNow, allowResilient) : undefined;
          if (until === undefined) throw error;
          cooldown = { until, error };
          this.cooldowns.set(provider.id, cooldown);
        }
      }

      provider = this.pickRandomProvider(this.clock(), affinity, attempted);
      if (!provider) {
        throw cooldown?.error ?? new Error('All WebSearch providers are cooling down');
      }
    }
  }
}
