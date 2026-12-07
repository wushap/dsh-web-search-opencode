/**
 * 1:1 port of OpenCode `packages/core/src/plugin/websearch/index.ts`.
 */

import { WebSearchExa } from './exa.js';
import { WebSearchFirecrawl } from './firecrawl.js';
import { WebSearchParallel } from './parallel.js';
import { WebSearchTavily } from './tavily.js';
import { WebSearchTinyFish } from './tinyfish.js';

export const WebSearchPlugins = [
  WebSearchExa,
  WebSearchFirecrawl,
  WebSearchParallel,
  WebSearchTavily,
  WebSearchTinyFish,
];

export {
  WebSearchExa,
  WebSearchFirecrawl,
  WebSearchParallel,
  WebSearchTavily,
  WebSearchTinyFish,
};
