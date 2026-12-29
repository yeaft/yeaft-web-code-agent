import { createHash, randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { boundedText, fail, safeId } from './constants.js';
import { bindingRevOf, normalizeDocFilePath } from './store.js';
import { validateBindingRevision } from './doc-version-store.js';
import { applyAnthropicThinking } from '../llm/anthropic.js';
import { loadSessionConfig, resolveSessionConfig } from '../sessions/session-config.js';
import { resolveMaxOutputTokens } from '../models.js';
import {
  buildInlineEditPrompts, buildReadingQaPrompts, buildReviewPrompts, buildWritingPrompts,
  inferCategoryFromKind, normalizeCategory, QUICK_EDIT_PRESETS,
  READING_QA_PRESETS, resolveReviewLenses, WRITING_MODES,
} from './categories.js';
import {
  buildDefaultReadingQaTools, capturePinnedWorkspaceBinding,
  QA_TOOL_RESULT_MAX_BYTES, sanitizeQaToolInput,
} from './qa-tools.js';
import { parseDecisionJsonObject } from '../decision/prompts/shared.js';

export const MAX_CONCURRENT_JOBS = 12;
export const CREATION_GRANT_REVOKED = 'creation_grant_revoked';
const MAX_LENS_CONCURRENCY = 4;
const MODEL_TIMEOUT_MS = 60_000;
const READING_QA_TIMEOUT_MS = 45_000;
const READING_QA_TOOL_TIMEOUT_MS = 15_000;
const READING_QA_MAX_TOOL_ROUNDS = 2;
const READING_QA_MAX_TOOLS_PER_ROUND = 4;
const READING_QA_MAX_DOC_EXCERPT_CHARS = 16_000;
const READING_QA_MAX_HISTORY_TURNS = 8;
const READING_QA_MAX_HISTORY_ITEM_BYTES = 8 * 1024;
const REVIEW_TIMEOUT_MS = 90_000;
const MAX_DOCUMENT_CHARS = 48_000;
const MAX_SELECTION_BYTES = 32 * 1024;
const MAX_WRITING_COMMENTS = 100;
const MAX_WRITING_REFERENCES = 8;
const MAX_WRITING_REFERENCE_TEXT_BYTES = 32 * 1024;
const WRITING_BINDING_CONFLICT = 'Creation workspace binding changed; refresh before retrying';
const MAX_DOCUMENT_BYTES = 256 * 1024;
const MAX_OUTPUT_TOKENS = 8192;
const CANCELLED_CLIENT_TTL_MS = 5 * 60_000;
const MAX_CANCELLED_CLIENTS = 1024;
const SEVERITIES = ['blocker', 'suggestion', 'praise'];

export async function defaultAdapterFactory({ yeaftDir, modelSessionId }) {
  const [{ loadConfig }, { createLLMAdapter }] = await Promise.all([import('../config.js'), import('../llm/adapter.js')]);
  const base = loadConfig({ dir: yeaftDir });
  const config = modelSessionId
    ? resolveSessionConfig(base, loadSessionConfig(yeaftDir, modelSessionId, base))
    : base;
  const adapter = await createLLMAdapter(config);
  const catalog = config.availableModels ?? [];
  const limit = value => Number.isFinite(value) && value > 0 ? value : Infinity;
  const maxOutputFor = model => {
    if (modelSessionId) {
      const policy = adapter.getModelPolicy?.(model);
      const explicit = config.explicitMaxOutputTokens;
      const modelLimit = resolveMaxOutputTokens(policy?.id ?? model, { modelInfo: policy, maxOutputTokens: explicit });
      return Math.min(limit(explicit), modelLimit);
    }
    const entry = catalog.find(entry => entry.ref === model) ?? catalog.find(entry => entry.id === model);
    return Math.min(limit(config.maxOutputTokens), limit(entry?.maxOutput));
  };
  return {
    adapter,
    model: config.model,
    sessionEffort: modelSessionId ? config.modelEffort : undefined,
    fastModel: config.fastModel || config.model,
    config,
    maxOutputFor,
  };
}

function writingText(value, limit, name, options) {
  const text = boundedText(value, limit, name, options);
  if (!text.isWellFormed()) fail('INVALID_REQUEST', `Invalid ${name}`);
  return text;
}

function writingOptions(input, { creationId, expectedWorkspaceBindingRevision }) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.mode !== 'string'
    || !Object.hasOwn(WRITING_MODES, input.mode)) fail('INVALID_REQUEST', 'Invalid writing mode');

  const revision = input.expectedBindingRevision;
  if (creationId) {
    validateBindingRevision(revision, 'writing.expectedBindingRevision');
    if (revision !== expectedWorkspaceBindingRevision) {
      fail('CONFLICT', WRITING_BINDING_CONFLICT);
    }
  } else if (revision !== undefined && revision !== '') {
    fail('INVALID_REQUEST', 'Writing binding revision requires a Creation');
  }

  const items = input.references === undefined ? [] : input.references;
  if (!Array.isArray(items) || items.length > MAX_WRITING_REFERENCES) fail('INVALID_REQUEST', 'Invalid writing references');
  let referenceTextBytes = 0;
  const references = [...items].map(ref => {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) fail('INVALID_REQUEST', 'Invalid writing reference');
    const id = writingText(ref.id, 256, 'writing reference id', { required: true });
    const label = writingText(ref.label, 512, 'writing reference label');
    const text = writingText(ref.text, 8 * 1024, 'writing reference text', { required: true });
    const source = writingText(ref.source, 1024, 'writing reference source');
    referenceTextBytes += Buffer.byteLength(text);
    if (referenceTextBytes > MAX_WRITING_REFERENCE_TEXT_BYTES) fail('INVALID_REQUEST', 'Writing reference text exceeds its combined size limit');
    return { id, label, text, source };
  });
  const field = (key, limit) => writingText(input[key] === undefined ? '' : input[key], limit, `writing.${key}`);
  if (input.mode === 'commentReview') return { mode: input.mode, references, guidance: field('guidance', 4 * 1024) };
  return { mode: input.mode, before: field('before', 8 * 1024), after: field('after', 8 * 1024), references,
    guidance: field('guidance', 4 * 1024), related: field('related', 8 * 1024),
    previous: field('previous', 32 * 1024), feedback: field('feedback', 4 * 1024) };
}

function commentReviewSegments(selectedText, comments) {
  if (!Array.isArray(comments) || !comments.length || comments.length > MAX_WRITING_COMMENTS) {
    fail('INVALID_REQUEST', 'Invalid writing.comments');
  }
  const segments = [];
  const ids = new Set();
  let cursor = 0;
  for (const comment of comments) {
    if (!comment || typeof comment !== 'object' || Array.isArray(comment)) fail('INVALID_REQUEST', 'Invalid writing comment');
    const { id, start, end, instruction } = comment;
    if (typeof id !== 'string' || !/^C[1-9][0-9]{0,126}$/.test(id) || ids.has(id)) {
      fail('INVALID_REQUEST', 'Invalid or duplicate writing comment ID');
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < cursor || end <= start || end > selectedText.length) {
      fail('INVALID_REQUEST', 'Invalid or overlapping writing comment range');
    }
    // Offsets are UTF-16; rejecting lone surrogates also rejects split pairs.
    const text = writingText(selectedText.slice(start, end), MAX_SELECTION_BYTES, 'writing comment excerpt');
    const opinion = writingText(instruction, 4 * 1024, 'writing comment instruction', { required: true });
    if (cursor < start) segments.push({ text: selectedText.slice(cursor, start) });
    segments.push({ text, comment: { id, instruction: opinion } });
    ids.add(id);
    cursor = end;
  }
  if (cursor < selectedText.length) segments.push({ text: selectedText.slice(cursor) });
  return { segments, ids };
}

function parseCommentReview(text, expectedIds) {
  const invalid = () => fail('INVALID_MODEL_RESPONSE', 'Invalid comment review response: expected one safe replacement per comment');
  let value;
  try { value = JSON.parse(text); } catch { invalid(); }
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'edits') || Object.keys(value).length !== 1
    || !Array.isArray(value.edits) || value.edits.length !== expectedIds.size) invalid();
  const edits = new Map();
  for (const edit of value.edits) {
    if (!edit || typeof edit !== 'object' || !Object.hasOwn(edit, 'id') || !Object.hasOwn(edit, 'text')
      || Object.keys(edit).length !== 2 || !expectedIds.has(edit.id) || edits.has(edit.id)
      || typeof edit.text !== 'string' || !edit.text.trim() || !edit.text.isWellFormed()
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(edit.text)
      || Buffer.byteLength(edit.text) > MAX_SELECTION_BYTES) invalid();
    edits.set(edit.id, edit.text);
  }
  return JSON.stringify({ edits: Array.from(expectedIds, id => ({ id, text: edits.get(id) })) });
}

const optionalText = (value, limit, name, options) => value == null ? undefined : boundedText(value, limit, name, options);
const optionalLine = (value, name) => {
  if (value == null) return undefined;
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) fail('INVALID_REQUEST', `Invalid ${name}`);
  return value;
};

function commonOptions(payload, store) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('INVALID_REQUEST', 'Invalid creation AI payload');
  const rawCreationId = payload.creationId === '' ? undefined : payload.creationId;
  const creationId = rawCreationId == null ? undefined : safeId(rawCreationId);
  const creation = creationId === undefined ? undefined : store.getCreation(creationId);
  if (creationId !== undefined && !creation) fail('NOT_FOUND', 'Creation not found');
  const category = normalizeCategory(payload.category == null || payload.category === ''
    ? creation?.category ?? inferCategoryFromKind(creation?.kind) : payload.category);
  const rawFilePath = payload.filePath === '' ? undefined : payload.filePath;
  let filePath;
  if (rawFilePath != null) {
    if (creationId !== undefined) {
      filePath = normalizeDocFilePath(rawFilePath);
    } else {
      boundedText(rawFilePath, 1024, 'document file path', { required: true });
      if (!rawFilePath.isWellFormed() || /\p{Cc}/u.test(rawFilePath)) fail('INVALID_REQUEST', 'Invalid document file path');
      const normalized = rawFilePath.trim().replaceAll('\\', '/');
      if (normalized.split('/').some(segment => segment === '.' || segment === '..')) {
        fail('INVALID_REQUEST', 'Invalid document file path');
      }
      filePath = normalized;
    }
  }
  const fileName = optionalText(payload.fileName === '' ? undefined : payload.fileName, 1024, 'file name') ?? filePath?.split(/[\\/]/).at(-1);
  const lineStart = optionalLine(payload.lineStart, 'start line');
  const lineEnd = optionalLine(payload.lineEnd, 'end line');
  if (lineEnd !== undefined && lineEnd < (lineStart ?? 1)) fail('INVALID_REQUEST', 'Invalid line range');
  const locale = optionalText(payload.locale === '' ? undefined : payload.locale, 32, 'locale', { required: true });
  if (locale !== undefined && !['zh-CN', 'en'].includes(locale)) fail('INVALID_REQUEST', 'Invalid locale');
  return { creationId, expectedIncarnation: creation?.incarnation ?? creation?.createdAt, expectedRootDir: creation?.rootDir ?? null,
    expectedWorkspaceBindingRevision: creation && bindingRevOf(creation), category, filePath, fileName, lineStart, lineEnd, locale,
    model: optionalText(payload.model === '' ? undefined : payload.model, 512, 'model', { required: true }),
    effort: optionalText(payload.effort === '' ? undefined : payload.effort, 32, 'effort', { required: true }) };
}

const splitLines = text => text.split(/\r\n|\n|\r/);
const safePrefix = (text, max) => text.length <= max ? text : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
const safeSuffix = (text, max) => text.length <= max ? text : text.slice(-max).replace(/^[\uDC00-\uDFFF]/, '');

function lineNumberAt(starts, offset) {
  let lo = 0, hi = starts.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid;
  }
  return lo;
}

function lineOffsets(text) {
  return [0, ...Array.from(text.matchAll(/\r\n|\n|\r/g), match => match.index + match[0].length)];
}

function inlineContext(content, selection, startLine, { strictLine = false } = {}) {
  if (!content) return {};
  const starts = lineOffsets(content);
  const start = starts[startLine - 1];
  const end = starts[startLine] ?? content.length;
  const atLine = start === undefined ? -1 : content.indexOf(selection, start);
  const at = atLine >= 0 && atLine < end ? atLine : (strictLine ? -1 : content.indexOf(selection));
  if (at < 0 && (strictLine || start === undefined)) return {};
  return {
    beforeContext: safeSuffix(content.slice(0, at < 0 ? start : at), 2000),
    afterContext: safePrefix(content.slice(at < 0 ? end : at + selection.length), 2000),
  };
}

function unwrapEdit(text, selection) {
  if (selection.includes('```')) return text;
  const match = /^```[^`\r\n]*\r?\n(?:([\s\S]*?)\r?\n)?```$/.exec(text.trim());
  const body = match?.[1] ?? '';
  return match && !body.includes('```') ? body : text;
}

// Keep exact terminators. Trim equal edges before LCS; bound the matrix even
// for newline-heavy snapshots, using a local replacement for oversized middles.
function diffText(original, revised) {
  const hunks = [];
  const add = (type, text) => {
    if (!text) return;
    if (hunks.at(-1)?.type === type) hunks.at(-1).text += text;
    else hunks.push({ type, text });
  };
  const walk = (a, b, replace) => {
    let start = 0, endA = a.length, endB = b.length;
    while (start < endA && start < endB && a[start] === b[start]) start++;
    add('equal', a.slice(0, start).join(''));
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
    const width = endB - start + 1;
    const cells = (endA - start + 1) * width;
    if (endA === start || endB === start || cells > 500_000) {
      replace(a.slice(start, endA).join(''), b.slice(start, endB).join(''));
    } else {
      const lcs = new Uint32Array(cells);
      for (let i = endA - 1; i >= start; i--) for (let j = endB - 1; j >= start; j--) {
        const k = (i - start) * width + j - start;
        lcs[k] = a[i] === b[j] ? 1 + lcs[k + width + 1] : Math.max(lcs[k + width], lcs[k + 1]);
      }
      let i = start, j = start, del = '', ins = '';
      while (i < endA || j < endB) {
        const k = (i - start) * width + j - start;
        if (i < endA && j < endB && a[i] === b[j]) {
          replace(del, ins);
          del = ins = '';
          add('equal', a[i++]); j++;
        } else if (i < endA && (j === endB || lcs[k + width] >= lcs[k + 1])) del += a[i++];
        else ins += b[j++];
      }
      replace(del, ins);
    }
    add('equal', a.slice(endA).join(''));
  };
  const lines = value => value.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  walk(lines(original), lines(revised), (a, b) => {
    // Refine changed line blocks to code points so that short inline edits are legible.
    walk(Array.from(a), Array.from(b), (del, ins) => { add('del', del); add('add', ins); });
  });
  return hunks;
}

function createReviewSnapshot(text, start, maxChars) {
  const excerpt = safePrefix(text, maxChars);
  const lines = splitLines(excerpt);
  const numbered = lines.map((line, index) => `${start + index}: ${line}`).join('\n');
  return { text: excerpt, starts: lineOffsets(excerpt), start, end: start + lines.length - 1,
    truncated: excerpt !== text,
    // Hash the full submitted text to distinguish revisions even beyond the reviewable excerpt.
    contentHash: createHash('sha256').update(text).digest('hex'),
    numberedText: excerpt === text ? numbered : `${numbered}\n[Document truncated; remaining text is not in this snapshot.]` };
}

// Budget by serialized size, since the combined review contains annotations both
// in lens order and in severity order and must fit the store's 512 KiB limit.
const jsonSize = value => Buffer.byteLength(JSON.stringify(value));
function compactText(value, max) {
  if (typeof value !== 'string') return '';
  let lo = 0, hi = Math.min(value.length, max);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonSize(value.slice(0, mid)) <= max) lo = mid;
    else hi = mid - 1;
  }
  return safePrefix(value, lo);
}

function quoteLines(quote, reportedStart, snapshot) {
  const { text, starts, start } = snapshot;
  let offset = text.indexOf(quote);
  if (offset < 0) return null;
  const preferred = Number.isSafeInteger(reportedStart) && reportedStart >= start && reportedStart <= snapshot.end
    ? starts[reportedStart - start] : undefined;
  if (preferred !== undefined) {
    // Disambiguate repeated quotes by distance from the reported line.
    const next = text.indexOf(quote, preferred);
    const previous = text.lastIndexOf(quote, preferred);
    const distance = at => Math.abs(start + lineNumberAt(starts, at) - reportedStart);
    if (next >= 0 && (previous < 0 || distance(next) < distance(previous))) offset = next;
    else if (previous >= 0) offset = previous;
  }
  return { lineStart: start + lineNumberAt(starts, offset),
    lineEnd: start + lineNumberAt(starts, offset + quote.length - 1) };
}

function parseLensResponse(raw, { jobId, lens, snapshot }) {
  const parsed = parseDecisionJsonObject(raw);
  if (typeof parsed?.summary !== 'string' || !Array.isArray(parsed.annotations)) {
    fail('INVALID_MODEL_RESPONSE', 'Reviewer did not return valid review JSON');
  }
  const annotations = parsed.annotations.slice(0, 12).flatMap((annotation, idx) => {
    const quote = annotation?.quote;
    if (typeof quote !== 'string' || !quote.trim() || jsonSize(quote) > 1024) return [];
    // Numbered prompt lines use LF; map a multipart quotation back to the
    // exact CRLF/CR source when the provider uses the prompt's separators.
    const exactQuote = [quote, quote.replaceAll('\n', '\r\n'), quote.replaceAll('\n', '\r')]
      .find(candidate => jsonSize(candidate) <= 1024 && snapshot.text.includes(candidate));
    if (!exactQuote) return [];
    const replacement = annotation.suggestedReplacement;
    return [{ id: `${jobId}:${lens.id}:${idx}`, lensId: lens.id,
      severity: SEVERITIES.includes(annotation.severity) ? annotation.severity : 'suggestion',
      title: compactText(annotation.title, 192), comment: compactText(annotation.comment, 768),
      quote: exactQuote, ...quoteLines(exactQuote, annotation.lineStart, snapshot),
      suggestedReplacement: typeof replacement === 'string' && jsonSize(replacement) <= 1024 ? replacement : '', status: 'open' }];
  });
  return { summary: compactText(parsed.summary, 1024), annotations };
}

// A provider that ignores abort must not keep a job, the bridge, or shutdown alive.
export async function abortable(signal, run) {
  signal.throwIfAborted();
  let abort;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      }),
      Promise.resolve().then(() => { signal.throwIfAborted(); return run(); }),
    ]);
  } finally { signal.removeEventListener('abort', abort); }
}

function boundedEffort(adapter, model, effort, maxTokens, sessionOutputLimit) {
  if (!effort || (sessionOutputLimit == null && maxTokens < 1024)) return {};
  const policy = adapter.getModelPolicy?.(model);
  if (policy?.protocol === 'anthropic') {
    // The router applies this same model policy during dispatch. Legacy direct
    // Anthropic adapters default to adaptive thinking, which doesn't widen max_tokens.
    const body = { max_tokens: maxTokens };
    applyAnthropicThinking(body, policy.id, effort, policy);
    if (body.max_tokens > maxTokens) {
      if (sessionOutputLimit == null) return {};
      // Manual thinking shares max_tokens with visible output. Keep the
      // preferred 8K target unless honoring the Session requires more, and
      // never override the configured model/Agent ceiling.
      if (body.max_tokens > sessionOutputLimit) {
        fail('session_effort_budget', 'The Session reasoning effort exceeds the model output limit for this edit.');
      }
      return { maxTokens: body.max_tokens, effort, effortSource: 'user' };
    }
  }
  return { effort, effortSource: 'user' };
}

export async function modelText({ adapter, model, maxOutputFor }, options, prompts, signal, onDelta) {
  model = options.model ?? model;
  const resolvedMaxOutput = maxOutputFor?.(model);
  const maxTokens = resolvedMaxOutput > 0 ? Math.min(MAX_OUTPUT_TOKENS, resolvedMaxOutput) : MAX_OUTPUT_TOKENS;
  const params = { model, system: prompts.system, messages: [{ role: 'user', content: prompts.user }],
    tools: [], maxTokens, signal,
    ...boundedEffort(adapter, model, options.effort, maxTokens,
      options.inheritSessionEffort ? resolvedMaxOutput ?? Infinity : undefined),
  };
  let output = '', bytes = 0;
  const append = delta => {
    signal.throwIfAborted();
    if (typeof delta !== 'string' || !delta) return;
    bytes += Buffer.byteLength(delta);
    if (bytes > 128 * 1024) fail('INVALID_MODEL_RESPONSE', 'Model response exceeded its size limit');
    output += delta;
    onDelta?.(delta);
  };
  const checkStop = reason => {
    if (reason && !['end_turn', 'stop_sequence', 'stop'].includes(reason)) fail('INVALID_MODEL_RESPONSE', 'Model response did not finish normally');
  };
  const stream = await abortable(signal, () => adapter.captureStream?.(params) || adapter.stream?.(params));
  if (!stream) {
    const response = await abortable(signal, () => adapter.call(params));
    checkStop(response?.stopReason);
    const text = typeof response === 'string' ? response : response?.text;
    if (typeof text !== 'string') fail('INVALID_MODEL_RESPONSE', 'Model did not return text');
    append(text);
    return output;
  }
  const iterator = stream[Symbol.asyncIterator]?.() ?? stream[Symbol.iterator]?.();
  let done = false;
  try {
    while (!done) {
      const next = await abortable(signal, () => iterator.next());
      done = next.done;
      if (done) break;
      const event = next.value;
      if (typeof event === 'string') append(event);
      else if (event?.type === 'text_delta') append(event.text ?? event.delta);
      else if (event?.type === 'error') throw new Error('Provider stream failed');
      else if (event?.type === 'tool_call') fail('INVALID_MODEL_RESPONSE', 'Assistant cannot call tools');
      else if (event?.type === 'stop') checkStop(event.stopReason);
    }
    signal.throwIfAborted();
    return output;
  } finally {
    if (!done) {
      try { Promise.resolve(iterator?.return?.()).catch(() => {}); } catch { /* do not wait on provider cleanup */ }
    }
  }
}

const modelError = (error, signal) => signal.aborted
  ? (signal.reason?.name === 'TimeoutError' ? 'Model request timed out' : 'Job cancelled')
  : error?.code === 'INVALID_MODEL_RESPONSE' ? error.message : 'Model request failed';

function truncateToolOutput(text, maxBytes = QA_TOOL_RESULT_MAX_BYTES) {
  const raw = typeof text === 'string' ? text : JSON.stringify(text ?? '');
  if (Buffer.byteLength(raw) <= maxBytes) return raw;
  const sliced = compactText(raw, Math.max(256, maxBytes - 64));
  return `${sliced}\n[Truncated for fast reading Q&A]`;
}

async function runReadingQaModel(configured, options, prompts, history, toolBundle, { jobId, ownerId, yeaftDir, signal, emit }) {
  const { adapter, maxOutputFor } = configured;
  const model = options.model ?? configured.fastModel ?? configured.model;
  const resolvedMaxOutput = maxOutputFor?.(model);
  const maxTokens = resolvedMaxOutput > 0 ? Math.min(4096, resolvedMaxOutput) : 4096;
  const toolDefs = toolBundle?.defs ?? [];
  const toolByName = new Map(toolDefs.map(def => [def.name, def]));
  const schemaTools = toolDefs.map(({ name, description, parameters }) => ({ name, description, parameters }));
  const requestIdentity = {
    instanceScope: typeof yeaftDir === 'string' && yeaftDir ? yeaftDir : 'creations-qa',
    ownerScope: typeof ownerId === 'string' && ownerId ? ownerId : 'local',
    sessionId: `qa:${jobId}`,
    vpId: 'reading-qa',
    threadId: 'main',
  };

  const messages = [];
  for (const turn of history) {
    messages.push({ role: turn.role, content: turn.content });
  }
  messages.push({ role: 'user', content: prompts.user });

  let answer = '';
  let totalBytes = 0;
  const toolsUsed = [];

  for (let round = 0; round <= READING_QA_MAX_TOOL_ROUNDS; round++) {
    signal.throwIfAborted();
    const allowTools = round < READING_QA_MAX_TOOL_ROUNDS && schemaTools.length > 0;
    if (round === READING_QA_MAX_TOOL_ROUNDS && schemaTools.length > 0) {
      messages.push({
        role: 'user',
        content: 'Tool budget reached. Provide your final answer directly based on the gathered information without calling any more tools.',
      });
    }
    // Keep `tools: schemaTools` stable across continuation rounds to preserve signed provider prefixes.
    const params = {
      model,
      system: prompts.system,
      messages,
      tools: schemaTools,
      maxTokens,
      signal,
      requestIdentity,
      ...boundedEffort(adapter, model, options.effort, maxTokens),
    };

    let roundText = '';
    let stopReason = null;
    let providerState = null;
    const thinkingBlocks = [];
    const rawToolCalls = [];
    const appendDelta = delta => {
      signal.throwIfAborted();
      if (typeof delta !== 'string' || !delta) return;
      totalBytes += Buffer.byteLength(delta);
      if (totalBytes > 128 * 1024) fail('INVALID_MODEL_RESPONSE', 'Model response exceeded its size limit');
      if (!roundText && answer) {
        answer += '\n\n';
        emit('reading_qa_delta', { delta: '\n\n' });
      }
      roundText += delta;
      answer += delta;
      emit('reading_qa_delta', { delta });
    };

    const stream = await abortable(signal, () => adapter.captureStream?.(params) || adapter.stream?.(params));
    if (!stream) {
      const response = await abortable(signal, () => adapter.call(params));
      stopReason = response?.stopReason ?? null;
      if (response?.providerState) providerState = response.providerState;
      if (Array.isArray(response?.thinkingBlocks)) thinkingBlocks.push(...response.thinkingBlocks);
      const text = typeof response === 'string' ? response : response?.text;
      if (typeof text === 'string' && text) appendDelta(text);
      if (Array.isArray(response?.toolCalls)) {
        for (const tc of response.toolCalls) {
          rawToolCalls.push({
            id: typeof tc?.id === 'string' && tc.id ? tc.id : `qa_tc_${round}_${rawToolCalls.length}`,
            name: String(tc?.name || ''),
            rawInput: tc?.input ?? {},
          });
        }
      }
    } else {
      const iterator = stream[Symbol.asyncIterator]?.() ?? stream[Symbol.iterator]?.();
      let done = false;
      try {
        while (!done) {
          const next = await abortable(signal, () => iterator.next());
          done = next.done;
          if (done) break;
          const event = next.value;
          if (typeof event === 'string') appendDelta(event);
          else if (event?.type === 'text_delta') appendDelta(event.text ?? event.delta);
          else if (event?.type === 'provider_state' && event.providerState) providerState = event.providerState;
          else if (event?.type === 'thinking_block' && event.block) thinkingBlocks.push(event.block);
          else if (event?.type === 'tool_call') {
            rawToolCalls.push({
              id: typeof event.id === 'string' && event.id ? event.id : `qa_tc_${round}_${rawToolCalls.length}`,
              name: String(event.name || ''),
              rawInput: event.input ?? {},
            });
          } else if (event?.type === 'stop') {
            stopReason = event.stopReason ?? null;
          } else if (event?.type === 'error') {
            throw new Error('Provider stream failed');
          }
        }
      } finally {
        if (!done) {
          try { Promise.resolve(iterator?.return?.()).catch(() => {}); } catch { /* ignore cleanup */ }
        }
      }
    }

    signal.throwIfAborted();
    if (!allowTools || rawToolCalls.length === 0) {
      // Reject any terminal round that still requests tool execution, even if it emitted narration text.
      if (rawToolCalls.length > 0) {
        fail('INVALID_MODEL_RESPONSE', 'Model attempted tool call after tool budget was exhausted');
      }
      if (stopReason === 'tool_use') {
        fail('INVALID_MODEL_RESPONSE', 'Model stopped for tool use without returning a final answer');
      }
      if (stopReason && !['end_turn', 'stop_sequence', 'stop', 'max_tokens', 'length'].includes(stopReason)) {
        fail('INVALID_MODEL_RESPONSE', 'Model response did not finish normally');
      }
      if (!roundText.trim()) {
        fail('INVALID_MODEL_RESPONSE', 'Model finished without returning a final answer');
      }
      return { answer, toolsUsed };
    }

    // Preserve the complete signed tool-call batch for provider replay, while capping
    // actual execution at READING_QA_MAX_TOOLS_PER_ROUND and returning bounded error
    // results for any overflow calls so provider projections remain byte-exact.
    const validatedCalls = rawToolCalls.map((tc, index) => {
      const replay = { id: tc.id, name: tc.name, input: tc.rawInput };
      if (index >= READING_QA_MAX_TOOLS_PER_ROUND) {
        return {
          replay, execInput: null, def: null, summary: '',
          validationError: `Tool call skipped: per-round limit (${READING_QA_MAX_TOOLS_PER_ROUND}) exceeded`,
        };
      }
      const def = toolByName.get(tc.name);
      if (!def) {
        return {
          replay, execInput: null, def: null, summary: '',
          validationError: `Unknown tool: ${tc.name}`,
        };
      }
      try {
        const { sanitized, summary } = sanitizeQaToolInput(tc.name, tc.rawInput);
        return { replay, execInput: sanitized, def, summary, validationError: null };
      } catch (err) {
        return {
          replay, execInput: null, def, summary: '',
          validationError: err?.message || 'Invalid tool arguments',
        };
      }
    });

    messages.push({
      role: 'assistant',
      content: roundText,
      toolCalls: validatedCalls.map(v => v.replay),
      ...(thinkingBlocks.length ? { thinkingBlocks } : {}),
      ...(providerState ? { providerState } : {}),
    });

    const results = await Promise.all(validatedCalls.map(async ({ replay, execInput, def, summary, validationError }) => {
      if (validationError || !def) {
        return {
          toolCallId: replay.id,
          content: truncateToolOutput(JSON.stringify({ error: validationError || 'Unknown tool' })),
          isError: true,
        };
      }
      toolsUsed.push({ name: replay.name, summary });
      emit('reading_qa_tool', { toolName: replay.name, summary });
      const toolSignal = AbortSignal.any([signal, AbortSignal.timeout(READING_QA_TOOL_TIMEOUT_MS)]);
      try {
        const raw = await abortable(toolSignal, () => def.execute(execInput, toolSignal));
        return { toolCallId: replay.id, content: truncateToolOutput(raw), isError: false };
      } catch (err) {
        if (signal.aborted) throw err;
        const msg = toolSignal.aborted ? 'Tool call timed out' : (err?.message || 'Tool execution failed');
        return {
          toolCallId: replay.id,
          content: truncateToolOutput(JSON.stringify({ error: safePrefix(String(msg), 240) })),
          isError: true,
        };
      }
    }));

    for (const r of results) {
      messages.push({ role: 'tool', toolCallId: r.toolCallId, content: r.content, isError: r.isError });
    }
  }

  return { answer, toolsUsed };
}

export function createCreationAiAssistant({
  yeaftDir,
  store,
  emitEvent = () => {},
  adapterFactory = defaultAdapterFactory,
  qaToolsFactory = buildDefaultReadingQaTools,
} = {}) {
  const activeJobs = new Map();
  const cancelledClients = new Map();
  const latestMockReviewAttempt = new Map();
  let closing;
  const publish = event => {
    try { Promise.resolve(emitEvent(event)).catch(() => {}); } catch { /* transport is best effort */ }
  };
  function assertCanStart({ targetClientId, originSocket, isOriginActive, isGrantActive }, requiredSlots = 1) {
    const cancelledAt = originSocket ? undefined : cancelledClients.get(targetClientId);
    if (cancelledAt !== undefined && Date.now() - cancelledAt < CANCELLED_CLIENT_TTL_MS) {
      fail('STALE', 'Client connection was cancelled');
    }
    if (typeof isGrantActive === 'function' && !isGrantActive()) fail('STALE', 'Creation access grant was revoked');
    if (typeof isOriginActive === 'function' && !isOriginActive()) fail('STALE', 'Agent connection changed');
    if (closing) fail('INVALID_STATE', 'Creation AI assistant is closed');
    if (activeJobs.size + requiredSlots > MAX_CONCURRENT_JOBS) fail('BUSY', 'Too many active creation AI jobs');
  }
  function launch(options, { targetClientId, originSocket, isOriginActive, isGrantActive, grantId }, work, onSettled, { jobId: customJobId, durable = false } = {}) {
    const jobId = customJobId ? safeId(customJobId) : randomUUID();
    const controller = new AbortController();
    const isDurable = Boolean(durable);
    const emit = (type, fields) => {
      if (controller.signal.reason?.code === CREATION_GRANT_REVOKED || (typeof isGrantActive === 'function' && !isGrantActive())) return;
      if (!isDurable && typeof isOriginActive === 'function' && !isOriginActive()) return;
      publish({ type, jobId, creationId: options.creationId, filePath: options.filePath,
        ...fields, ...(targetClientId ? { _targetClientId: targetClientId } : {}) });
    };
    // Defer provider work until after the bridge can acknowledge the job ID.
    const promise = setImmediate().then(() => work({ jobId, signal: controller.signal, emit }))
      .finally(() => {
        try { onSettled?.(); }
        finally { activeJobs.delete(jobId); }
      });
    activeJobs.set(jobId, {
      controller,
      targetClientId,
      originSocket,
      isOriginActive,
      grantId: typeof grantId === 'string' && grantId ? grantId : null,
      creationId: options.creationId,
      durable: isDurable,
      promise,
    });
    return jobId;
  }
  function cancelMatchingJobs(matches, abortReason) {
    let cancelledCount = 0;
    for (const job of activeJobs.values()) {
      if (matches(job) && !job.controller.signal.aborted) {
        job.controller.abort(abortReason);
        cancelledCount++;
      }
    }
    return { cancelledCount };
  }
  return {
    startInlineEdit(payload, meta = {}) {
      assertCanStart(meta);
      const options = commonOptions(payload, store);
      const { modelSessionId } = meta;
      // Only the relay can authorize a config source. Match Session config's
      // legacy simple-ID policy, with a fixed bound at the relay and Agent.
      if (modelSessionId != null && (typeof modelSessionId !== 'string'
        || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(modelSessionId))) {
        fail('INVALID_REQUEST', 'Invalid model Session');
      }
      const writing = payload.writing === undefined ? undefined : writingOptions(payload.writing, options);
      const commentReview = writing?.mode === 'commentReview';
      const selectionOptions = { required: writing?.mode !== 'insert' };
      const selectedText = writing
        ? writingText(payload.selectedText, commentReview ? MAX_DOCUMENT_BYTES : MAX_SELECTION_BYTES, 'selected text', selectionOptions)
        : boundedText(payload.selectedText, MAX_SELECTION_BYTES, 'selected text', selectionOptions);
      if (writing?.mode === 'insert' && selectedText !== '') fail('INVALID_REQUEST', 'Insert requires an empty selection');
      const review = commentReview ? commentReviewSegments(selectedText, payload.writing.comments) : undefined;
      // Writing uses only client-curated context. Do not consult fullContent, files or saved references.
      const fullContent = writing ? undefined : optionalText(payload.fullContent, MAX_DOCUMENT_BYTES, 'full content');
      const instruction = optionalText(payload.instruction, 4 * 1024, 'editing instruction');
      if (writing && instruction !== undefined && !instruction.isWellFormed()) fail('INVALID_REQUEST', 'Invalid editing instruction');
      const preset = payload.preset;
      if (preset != null && (typeof preset !== 'string' || !Object.hasOwn(QUICK_EDIT_PRESETS, preset))) {
        fail('INVALID_REQUEST', 'Invalid quick edit preset');
      }
      if (!writing && preset == null && !instruction?.trim()) fail('INVALID_REQUEST', 'An edit preset or instruction is required');
      const prompts = writing ? buildWritingPrompts({ ...options, preset, instruction, selectedText, writing, segments: review?.segments })
        : buildInlineEditPrompts({ ...options, preset, instruction, selectedText,
          ...inlineContext(fullContent, selectedText, options.lineStart ?? 1) });
      const canApply = !writing || WRITING_MODES[writing.mode].canApply;
      const assertWritingBinding = () => {
        if (!writing || !options.creationId) return;
        let current;
        try { current = store.getCreation(options.creationId); }
        catch (error) { if (error?.code !== 'NOT_FOUND') throw error; }
        if (!current || bindingRevOf(current) !== options.expectedWorkspaceBindingRevision
          || (current.incarnation ?? current.createdAt) !== options.expectedIncarnation) {
          fail('CONFLICT', WRITING_BINDING_CONFLICT);
        }
      };
      const jobId = launch(options, meta, async ({ signal, emit }) => {
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]);
        let result;
        try {
          requestSignal.throwIfAborted();
          assertWritingBinding();
          const adapter = await abortable(requestSignal, () => adapterFactory({ yeaftDir, ...(modelSessionId ? { modelSessionId } : {}) }));
          const modelOptions = modelSessionId
            ? { model: adapter.model, effort: adapter.sessionEffort, inheritSessionEffort: true }
            : options;
          assertWritingBinding();
          const text = await modelText(adapter, modelOptions, prompts, requestSignal, delta => {
            assertWritingBinding();
            // Structured replacements are all-or-nothing; do not publish partial or unvalidated JSON.
            if (!review) emit('inline_edit_delta', { delta, ...(writing ? { mode: writing.mode } : {}) });
          });
          requestSignal.throwIfAborted();
          assertWritingBinding();
          if (writing && (!text.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text))) {
            fail('INVALID_RESPONSE', 'Invalid text in writing response');
          }
          const revisedText = review ? parseCommentReview(text, review.ids) : canApply ? unwrapEdit(text, selectedText) : text;
          result = { status: 'completed', originalText: selectedText, revisedText,
            diffHunks: canApply ? diffText(selectedText, revisedText) : [] };
        } catch (error) {
          const bindingConflict = writing && error?.code === 'CONFLICT' && error.message === WRITING_BINDING_CONFLICT;
          result = { status: signal.aborted ? 'cancelled' : 'failed', originalText: selectedText,
            revisedText: '', diffHunks: [], ...(error?.code === 'session_effort_budget' ? { errorCode: error.code, error: error.message }
              : bindingConflict && !requestSignal.aborted ? { errorCode: 'conflict', error: WRITING_BINDING_CONFLICT }
                : { error: modelError(error, requestSignal) }) };
        }
        if (writing) Object.assign(result, { mode: writing.mode, canApply: canApply && result.status === 'completed' });
        emit('inline_edit_complete', result);
        return result;
      });
      return { jobId, status: 'running' };
    },
    startReadingQa(payload, meta = {}) {
      assertCanStart(meta);
      const options = commonOptions(payload, store);
      const scope = payload.scope ?? 'selection';
      if (!['selection', 'document'].includes(scope)) fail('INVALID_REQUEST', 'Invalid reading Q&A scope');
      const selectedText = scope === 'selection'
        ? boundedText(payload.selectedText, MAX_SELECTION_BYTES, 'selected text', { required: true })
        : optionalText(payload.selectedText, MAX_SELECTION_BYTES, 'selected text');
      const fullContent = optionalText(payload.fullContent, MAX_DOCUMENT_BYTES, 'full content');
      const question = optionalText(payload.question, 4 * 1024, 'question');
      const preset = payload.preset;
      if (preset != null && (typeof preset !== 'string' || !Object.hasOwn(READING_QA_PRESETS, preset))) {
        fail('INVALID_REQUEST', 'Invalid reading Q&A preset');
      }
      if (preset == null && !question?.trim()) {
        fail('INVALID_REQUEST', 'A reading Q&A preset or question is required');
      }
      let history = [];
      if (payload.history != null) {
        if (!Array.isArray(payload.history) || payload.history.length > READING_QA_MAX_HISTORY_TURNS) {
          fail('INVALID_REQUEST', 'Invalid reading Q&A history');
        }
        history = payload.history.map(item => {
          if (!item || typeof item !== 'object' || !['user', 'assistant'].includes(item.role)) {
            fail('INVALID_REQUEST', 'Invalid reading Q&A history entry');
          }
          return {
            role: item.role,
            content: boundedText(item.content, READING_QA_MAX_HISTORY_ITEM_BYTES, 'history content', { required: true }),
          };
        });
      }
      const contentLineOffset = optionalLine(payload.contentLineOffset, 'content line offset') ?? 1;
      const rawBinding = options.creationId
        ? (store?.resolveWorkspaceBinding?.(options.creationId) ?? null)
        : null;
      // Pin and capture the verified root dev/ino synchronously at job acceptance time,
      // before any deferred async adapter setup runs.
      const workspaceBinding = rawBinding ? capturePinnedWorkspaceBinding(rawBinding) : null;
      // Only extract surrounding inline context when the selection has a verified source line
      // inside the supplied excerpt window; omit context rather than falling back to a wrong occurrence.
      const relativeLineStart = options.lineStart != null ? (options.lineStart - contentLineOffset + 1) : null;
      const ctxSlice = selectedText && relativeLineStart != null && relativeLineStart >= 1
        ? inlineContext(fullContent, selectedText, relativeLineStart, { strictLine: true })
        : {};
      const documentExcerpt = fullContent
        ? (selectedText ? undefined : safePrefix(fullContent, READING_QA_MAX_DOC_EXCERPT_CHARS))
        : undefined;
      let jobId;
      try {
        jobId = launch(options, meta, async ({ jobId: activeJobId, signal, emit }) => {
          const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(READING_QA_TIMEOUT_MS)]);
          let result;
          try {
            const configured = await abortable(requestSignal, () => adapterFactory({ yeaftDir }));
            const toolBundle = await abortable(requestSignal, () => qaToolsFactory({
              workspaceBinding,
              config: configured.config,
              locale: options.locale,
            }));
            const prompts = buildReadingQaPrompts({
              ...options,
              preset,
              question,
              selectedText,
              ...ctxSlice,
              documentExcerpt,
              hasWebTools: Boolean(toolBundle?.hasWebTools),
              hasLocalTools: Boolean(toolBundle?.hasLocalTools),
            });
            const { answer, toolsUsed } = await runReadingQaModel(
              configured, options, prompts, history, toolBundle,
              { jobId: activeJobId, ownerId: meta.ownerId, yeaftDir, signal: requestSignal, emit },
            );
            requestSignal.throwIfAborted();
            result = { status: 'completed', answer, toolsUsed };
          } catch (error) {
            result = {
              status: signal.aborted ? 'cancelled' : 'failed',
              answer: '',
              toolsUsed: [],
              error: modelError(error, requestSignal),
            };
          }
          emit('reading_qa_complete', result);
          return result;
        }, () => {
          workspaceBinding?.close?.();
        });
      } catch (err) {
        workspaceBinding?.close?.();
        throw err;
      }
      return { jobId, status: 'running' };
    },
    startReview(payload, meta = {}) {
      assertCanStart(meta);
      const options = commonOptions(payload, store);
      const { creationId, expectedIncarnation, expectedRootDir, expectedWorkspaceBindingRevision, filePath, category, locale } = options;
      const { isOriginActive } = meta;
      const scope = payload.scope ?? 'document';
      if (!['document', 'selection'].includes(scope)) fail('INVALID_REQUEST', 'Invalid review scope');
      const content = scope === 'document' ? boundedText(payload.content, MAX_DOCUMENT_BYTES, 'document content', { required: true })
        : optionalText(payload.content, MAX_DOCUMENT_BYTES, 'document content');
      const selection = scope === 'selection' ? boundedText(payload.selectedText, MAX_SELECTION_BYTES, 'selected text', { required: true })
        : optionalText(payload.selectedText, MAX_SELECTION_BYTES, 'selected text');
      const customPrompt = optionalText(payload.customPrompt, 2 * 1024, 'custom review prompt');
      const lenses = resolveReviewLenses(category, payload.lensIds, customPrompt, locale);
      const snapshot = scope === 'selection' ? createReviewSnapshot(selection, options.lineStart ?? 1, selection.length)
        : createReviewSnapshot(content, 1, MAX_DOCUMENT_CHARS);
      const durable = creationId && filePath && scope === 'document';
      // Keep line numbers, quotes and the durable hash on the clean manuscript.
      // Author input is an explicitly opted-in, bounded projection, not another lens.
      let authorReview;
      if (payload.authorReview !== undefined) {
        const input = payload.authorReview;
        if (!durable || !input || typeof input !== 'object' || !Array.isArray(input.comments)) fail('INVALID_REQUEST', 'Invalid author review');
        if (snapshot.truncated) fail('LIMIT_EXCEEDED', 'Annotated review requires a complete snapshot (48,000 characters).');
        const { guidance, references } = writingOptions({ ...input, mode: 'commentReview' }, options);
        const brief = writingText(input.brief, 4096, 'chapter brief');
        const comments = [];
        if (input.comments.length) {
          const { segments } = commentReviewSegments(content, input.comments);
          let start = 0;
          for (const { text, comment } of segments) {
            if (comment) comments.push({ ...comment, text, start, end: start + text.length });
            start += text.length;
          }
        } else if (!brief.trim()) fail('INVALID_REQUEST', 'Missing author review');
        authorReview = { brief, comments, guidance, references };
      }
      const expectedCreation = { expectedIncarnation, expectedRootDir, expectedWorkspaceBindingRevision };
      const attemptToken = durable ? store.beginDocReviewAttempt?.(creationId, filePath, expectedCreation)?.attemptToken : undefined;
      let didCommit = false;
      // Minimal mock stores may not implement the SQLite attempt allocator.
      const mockKey = durable && !store.beginDocReviewAttempt ? `${creationId}\0${filePath}` : undefined;
      const mockAttempt = mockKey && Symbol();
      if (mockKey) latestMockReviewAttempt.set(mockKey, mockAttempt);
      const jobId = launch(options, meta, async ({ jobId, signal, emit }) => {
        const overallSignal = AbortSignal.any([signal, AbortSignal.timeout(REVIEW_TIMEOUT_MS)]);
        let adapter;
        const runLens = async lens => {
          const lensSignal = AbortSignal.any([overallSignal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]);
          const identity = { lensId: lens.id, lensLabel: lens.label };
          let result;
          try {
            // Share the adapter, not any messages or provider response state.
            const configured = await abortable(lensSignal, () => {
              adapter ??= abortable(overallSignal, () => adapterFactory({ yeaftDir }));
              return adapter;
            });
            const prompts = buildReviewPrompts({ ...options, lens, scope, authorReview, numberedText: snapshot.numberedText,
              lineStart: snapshot.start, lineEnd: snapshot.end });
            const text = await modelText(configured, options, prompts, lensSignal);
            lensSignal.throwIfAborted();
            result = { ...identity, status: 'completed', ...parseLensResponse(text, { jobId, lens, snapshot }) };
          } catch (error) {
            result = { ...identity, status: 'failed', summary: '', annotations: [], error: modelError(error, lensSignal) };
          }
          emit('review_lens_complete', result);
          return result;
        };
        // A free worker immediately takes the next lens; one slow lens cannot
        // hold queued lenses behind it. Keep results in the requested order.
        const lensResults = new Array(lenses.length);
        let next = 0;
        await Promise.allSettled(Array.from({ length: Math.min(MAX_LENS_CONCURRENCY, lenses.length) }, async () => {
          while (next < lenses.length) {
            const index = next++;
            lensResults[index] = await runLens(lenses[index]);
          }
        }));
        const succeeded = lensResults.filter(result => result.status === 'completed');
        const status = signal.aborted ? 'cancelled' : !succeeded.length ? 'failed' : succeeded.length < lenses.length ? 'partial' : 'completed';
        const overallSummary = succeeded.filter(result => result.summary).map(result => `${result.lensLabel}: ${result.summary}`).join('\n\n');
        const annotations = succeeded.flatMap(result => result.annotations).sort((a, b) =>
          SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.lineStart - b.lineStart);
        const failureError = status === 'failed'
          ? (overallSignal.aborted ? 'Model request timed out' : (lensResults.find(result => result.error)?.error || 'Review failed'))
          : undefined;
        const review = { jobId, creationId, filePath, scope, category, contentHash: snapshot.contentHash, status, overallSummary, lensResults, annotations,
          truncated: snapshot.truncated, reviewedLines: { start: snapshot.start, end: snapshot.end },
          ...(failureError ? { error: failureError } : {}) };
        if (durable && ['completed', 'partial'].includes(status)) {
          try {
            const persist = () => {
              if (signal.aborted || (typeof isOriginActive === 'function' && !isOriginActive())) return null;
              if (mockKey && latestMockReviewAttempt.get(mockKey) !== mockAttempt) {
                fail('STALE', 'Document review was superseded by a newer review');
              }
              const saved = store.saveDocReview(creationId, filePath, review, { ...expectedCreation, attemptToken });
              const current = store.getDocState(creationId, filePath);
              const state = !current || current.status === 'draft' ? store.setDocState(creationId, filePath, 'review') : null;
              return { saved, state };
            };
            const committed = store.transaction ? store.transaction(persist) : persist();
            if (!committed) review.status = 'cancelled';
            else {
              didCommit = true;
              publish({ type: 'doc_review_updated', creationId, filePath, review: committed.saved });
              if (committed.state) publish({ type: 'doc_state_updated', creationId, ...committed.state });
            }
          } catch (error) {
            if (error?.code === 'STALE' || error?.code === 'NOT_FOUND') review.superseded = true;
            else {
              review.status = 'failed';
              review.error = 'Could not save document review';
            }
          }
        }
        emit('review_complete', review);
        return review;
      }, () => {
        if (mockKey && latestMockReviewAttempt.get(mockKey) === mockAttempt) latestMockReviewAttempt.delete(mockKey);
        if (!didCommit && attemptToken != null) {
          try { store.clearDocReviewAttempt?.(creationId, filePath, attemptToken); }
          catch { /* The creation or store may already be gone; remaining attempts expire. */ }
        }
      });
      return { jobId, status: 'running', scope, category, lenses: lenses.map(({ id, label }) => ({ id, label })) };
    },
    cancelJob(jobId, { targetClientId, allowDurable = true } = {}) {
      safeId(jobId);
      const job = activeJobs.get(jobId);
      if (job && (job.durable ? !allowDurable : job.targetClientId && job.targetClientId !== targetClientId)) fail('NOT_FOUND', 'AI job not found');
      const cancelled = !!job && !job.controller.signal.aborted;
      if (cancelled) job.controller.abort();
      return { jobId, cancelled };
    },
    cancelClientJobs(targetClientId, { originSocket, reason = 'revoked', grantId = null } = {}) {
      const includeDurable = reason !== 'disconnect';
      const hasGrant = typeof grantId === 'string' && grantId.length > 0;
      const hasClient = typeof targetClientId === 'string' && targetClientId.length > 0;
      if (!hasClient && !hasGrant) return { cancelledCount: 0 };
      const abortReason = includeDurable
        ? Object.assign(new Error('Creation access grant was revoked'), { code: CREATION_GRANT_REVOKED })
        : undefined;
      const matchesTarget = job => includeDurable && hasGrant
        ? job.grantId === grantId
        : hasClient && job.targetClientId === targetClientId;
      if (originSocket) {
        // Socket-scoped tombstones are owned by the bridge, not this runtime.
        // Note: on revocation (`includeDurable === true`), match across socket reconnects too.
        return cancelMatchingJobs(job => matchesTarget(job)
          && (includeDurable || (job.originSocket === originSocket && !job.durable)), abortReason);
      }
      if (hasClient && !(includeDurable && hasGrant)) {
        const now = Date.now();
        for (const [clientId, cancelledAt] of cancelledClients) {
          if (now - cancelledAt >= CANCELLED_CLIENT_TTL_MS) cancelledClients.delete(clientId);
        }
        cancelledClients.delete(targetClientId);
        if (cancelledClients.size >= MAX_CANCELLED_CLIENTS) cancelledClients.delete(cancelledClients.keys().next().value);
        cancelledClients.set(targetClientId, now);
      }
      return cancelMatchingJobs(job => matchesTarget(job) && (includeDurable || !job.durable), abortReason);
    },
    cancelSocketJobs(socket, { includeDurable = false } = {}) {
      return cancelMatchingJobs(job => job.originSocket === socket && (includeDurable || !job.durable));
    },
    cancelCreationJobs(creationId) {
      return cancelMatchingJobs(job => job.creationId === creationId);
    },
    assertCanStartSlots(meta = {}, requiredSlots = 1) {
      assertCanStart(meta, requiredSlots);
    },
    launchManagedJob(options, meta, work, onSettled, { jobId, durable = false } = {}) {
      return launch(options, meta, work, onSettled, { jobId, durable });
    },
    getAdapter(options) {
      return adapterFactory({ yeaftDir, ...options });
    },
    hasActiveWork: () => activeJobs.size > 0,
    waitForJob: jobId => activeJobs.get(jobId)?.promise,
    close() {
      if (!closing) {
        const jobs = [...activeJobs.values()];
        for (const job of jobs) job.controller.abort();
        closing = Promise.allSettled(jobs.map(job => job.promise)).then(() => {});
      }
      return closing;
    },
  };
}
