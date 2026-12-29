import { defineTool } from './types.js';

export const TOOL_DISCOVERY_MAX_RESULTS = 24;
export const TOOL_DISCOVERY_MAX_NAME_CHARS = 256;
export const TOOL_DISCOVERY_MAX_DESCRIPTION_CHARS = 320;
export const TOOL_DISCOVERY_MAX_OUTPUT_BYTES = 12 * 1024;

const TOKEN_RE = /[\p{L}\p{N}]+/gu;
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'do', 'for', 'from',
  'how', 'i', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'the', 'this',
  'to', 'us', 'we', 'what', 'when', 'where', 'which', 'who', 'why', 'with', 'you',
]);

function lowerTokens(value) {
  const text = String(value || '');
  if (!text) return [];
  const expanded = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ');
  return (expanded.match(TOKEN_RE) || []).map(token => token.toLocaleLowerCase());
}

function tokens(value) {
  return lowerTokens(value).filter(token => token.length > 1 && !STOP_WORDS.has(token));
}

function truncate(value, maxChars) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function toolSearchText(tool) {
  return [
    tool.name,
    tool.description,
    ...Object.keys(tool.parameters?.properties || {}),
  ].map(value => String(value || '')).join(' ');
}

function scoreTool(tool, queryTokens) {
  if (queryTokens.length === 0) return 0;
  const name = String(tool.name || '').toLocaleLowerCase();
  const text = toolSearchText(tool).toLocaleLowerCase();
  const haystackTokens = new Set(tokens(text));
  let score = 0;
  for (const token of queryTokens) {
    if (name.includes(token)) score += 8;
    else if (haystackTokens.has(token)) score += 4;
    else if (token.length >= 5 && text.includes(token)) score += 1;
  }
  return score;
}

function normalizeCursor(value) {
  if (value == null || value === '') return 0;
  const cursor = Number(value);
  return Number.isInteger(cursor) && cursor >= 0 ? cursor : null;
}

function validCandidate(tool) {
  return typeof tool?.name === 'string'
    && tool.name.length > 0
    && tool.name.length <= TOOL_DISCOVERY_MAX_NAME_CHARS;
}

function byteLength(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * Return one deterministic page from the complete hidden tool directory.
 * Scoring may split pages but never removes capabilities. In a built-in-only
 * directory, defer unrelated entries rather than activating filler schemas.
 * Preserve normal fuzzy pages for MCP where names may be opaque.
 */
export function discoverToolCapabilities({
  query,
  candidates = [],
  cursor = 0,
  maxResults,
  preview = false,
} = {}) {
  const exact = typeof query === 'string' ? query.trim().toLowerCase() : '';
  const queryTokens = [...new Set(tokens(query))];
  let omittedInvalid = 0;
  const scored = [];
  for (const tool of Array.isArray(candidates) ? candidates : []) {
    if (!validCandidate(tool)) {
      omittedInvalid += 1;
      continue;
    }
    scored.push({
      tool,
      score: exact && tool.name.toLowerCase() === exact ? Infinity : scoreTool(tool, queryTokens),
    });
  }
  scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));

  const normalizedCursor = normalizeCursor(cursor);
  if (normalizedCursor == null || normalizedCursor > scored.length) {
    return {
      tools: [],
      next_cursor: null,
      total: scored.length,
      omitted_invalid: omittedInvalid,
      restart_required: true,
      message: 'The hidden tool directory changed or the cursor is invalid. Restart discovery without a cursor.',
    };
  }
  const start = normalizedCursor;
  const exactTarget = start === 0 && scored[0]?.score === Infinity && scored[1]?.score !== Infinity;
  const defaultMax = exactTarget ? 1 : TOOL_DISCOVERY_MAX_RESULTS;
  const boundedMax = Math.max(1, Math.min(Number(maxResults) || defaultMax, TOOL_DISCOVERY_MAX_RESULTS));
  const splitUnmatched = scored[start]?.score > 0 && !exactTarget
    && !scored.some(({ tool }) => tool.name.startsWith('mcp__'));
  // Reserve the encoded query echo plus the fixed activation/message envelope
  // before committing the cursor or making any capability active.
  const pageBytes = TOOL_DISCOVERY_MAX_OUTPUT_BYTES - 512 - (preview ? 0 : byteLength({ query }));
  const tools = [];
  let index = start;
  while (index < scored.length && tools.length < boundedMax) {
    if (splitUnmatched && scored[index].score === 0) break;
    const tool = scored[index].tool;
    const item = {
      name: tool.name,
      ...(preview ? { parameters: Object.keys(tool.parameters?.properties || {}).slice(0, 8).map(k => truncate(k, 40)) } : {}),
      description: truncate(tool.description, TOOL_DISCOVERY_MAX_DESCRIPTION_CHARS),
    };
    const hasMoreAfterItem = index + 1 < scored.length;
    const tentative = {
      tools: [...tools, item],
      next_cursor: hasMoreAfterItem ? index + 1 : null,
      total: scored.length,
      omitted_invalid: omittedInvalid,
    };
    if (byteLength(tentative) > pageBytes) break;
    tools.push(item);
    index += 1;
  }

  const nextCursor = index < scored.length && tools.length > 0 ? index : null;
  const result = {
    tools,
    next_cursor: nextCursor,
    total: scored.length,
    omitted_invalid: omittedInvalid,
  };
  if (byteLength(result) > TOOL_DISCOVERY_MAX_OUTPUT_BYTES) {
    return { tools: [], next_cursor: null, total: 0, omitted_invalid: omittedInvalid };
  }
  return result;
}

/** Use only the host/policy-filtered canonical catalog. Never inline MCP names or descriptions. */
export function discoveryHint(hiddenBuiltins, hasMcp, language) {
  const names = hiddenBuiltins.join(', ');
  if (!names) return '';
  return language?.startsWith('zh')
    ? `\n初始按需内置工具：${names}。${hasMcp ? '另有 MCP 工具可搜索。' : '无其他隐藏工具。'}`
    : `\nInitially deferred built-ins: ${names}. ${hasMcp ? 'MCP tools also searchable.' : 'No other hidden tools.'}`;
}

export default defineTool({
  name: 'DiscoverTools',
  description: {
    en: `Discover registered tools whose full schemas are not currently active.

Missing capabilities only. Use preview=true to inspect without activating; omit it and query one exact name to activate next loop. Ranking never excludes tools: follow next_cursor if needed; on restart_required restart without a cursor.`,
    zh: `发现已注册但当前未激活完整 schema 的工具。

仅在缺少能力时使用。只了解能力时用 preview=true，不激活；确定使用时省略它并查询准确名称，下一轮即可用。排序不排除任何工具；需要时用 next_cursor 翻页，遇 restart_required 丢弃游标重新开始。`,
  },
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: {
          en: 'User goal or capability used to rank the complete hidden directory',
          zh: '用于排序完整隐藏目录的用户目标或能力',
        },
      },
      preview: { type: 'boolean', description: { en: 'List only; no activation', zh: '仅预览，不激活' } },
      cursor: {
        type: 'number',
        description: {
          en: 'Pagination cursor returned by a previous discovery page',
          zh: '上一页发现结果返回的分页游标',
        },
      },
      max_results: {
        type: 'number',
        description: {
          en: 'Page size (default 1 for an exact name on the first page, otherwise 24; max 24)',
          zh: '每页最多 24 项；首屏精确命中名称时默认 1 项，否则默认 24 项',
        },
      },
    },
    required: ['query'],
  },
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  async execute(input, ctx = {}) {
    const query = typeof input?.query === 'string' ? input.query.trim() : '';
    if (!query) return JSON.stringify({ error: 'query is required' });
    if (typeof ctx?.discoverTools !== 'function') {
      return JSON.stringify({ error: 'Tool discovery is unavailable in this runtime.' });
    }
    if (query.length > 512 || (input.preview != null && typeof input.preview !== 'boolean')) {
      return JSON.stringify({ error: 'Use a query of at most 512 characters and an optional boolean preview.' });
    }
    const result = await ctx.discoverTools({
      preview: input.preview,
      query,
      cursor: input?.cursor,
      maxResults: input?.max_results,
    });
    const output = JSON.stringify(result);
    if (Buffer.byteLength(output, 'utf8') > TOOL_DISCOVERY_MAX_OUTPUT_BYTES) {
      throw new Error('Tool discovery violated its bounded result budget');
    }
    return output;
  },
});
