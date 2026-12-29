/**
 * file-edit.js — Surgical string-replacement edits to files.
 *
 * Performs exact string matching and replacement within files,
 * with optional batched changes against one original snapshot.
 */

import { matchesSnapshot, readSnapshotBytes } from './file-snapshot.js';
import { defineTool } from './types.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { lstat, open, realpath, statfs } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isUtf8 } from 'node:buffer';

// Limit expansion before materializing the plan: many matching edits can
// otherwise multiply even a small input into an unbounded allocation.
const MAX_EDITS = 128;
const MAX_MATCHES = 100_000;
const MAX_INSERTED = 32 * 1024 * 1024;
const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const MAX_SCAN = 64 * 1024 * 1024;
const PREFLIGHT_TIMEOUT_MS = 90_000;
const STAT = { bigint: true };
const OVERLAYFS = 0x794c7630;
const SAFE_OPEN = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const VERSION_PATTERN = /^[0-9a-fA-F]{16}$/;
const DRAFT_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_DRAFTS = 4;
const MAX_DRAFT_BYTES = 256 * 1024;
const fail = (error, hint, errorEffect = 'none', extra) => JSON.stringify({ errorEffect, error, ...(hint && { hint }), ...extra });

function saveDraft(turnTools, getSource, edits) {
  // An owned buffer avoids retaining slices of larger tool arguments.
  const serialized = Buffer.from(JSON.stringify(edits), 'utf8');
  if (serialized.length > MAX_DRAFT_BYTES) return undefined;
  const source = getSource();
  const drafts = turnTools.editDrafts ??= new Map();
  if (drafts.size >= MAX_DRAFTS) drafts.delete(drafts.keys().next().value);
  const id = randomUUID();
  drafts.set(id, { ...source, edits: serialized });
  return id;
}

// Expand only for retry identity and execution. Keep the provider call and
// its audit input intact; validation and one-shot consumption happen below.
function correctedEdits(draft, edits) {
  const replacements = JSON.parse(draft.edits.toString('utf8'));
  const indexes = new Set();
  for (const edit of edits) {
    const index = edit?.index;
    if (!Number.isInteger(index) || index < 0 || index >= replacements.length || indexes.has(index)) return null;
    indexes.add(index);
    replacements[index] = edit;
  }
  return replacements;
}

export function fileEditMutationInput(input, turnTools) {
  if (!Array.isArray(input?.edits) || input.edits.length > MAX_EDITS) return input;
  const draft = turnTools?.editDrafts?.get(input.draft_id);
  if (input.draft_id !== undefined && !draft) return input;
  const edits = draft ? correctedEdits(draft, input.edits) : input.edits;
  if (!edits || !edits.every(edit => edit && typeof edit === 'object')) return input;
  const version = typeof input.expected_version === 'string' ? input.expected_version.toLowerCase() : undefined;
  return { file_path: input.file_path, expected_version: version, edits: edits.map(({ old_string, new_string, replace_all }) =>
    ({ old_string, new_string, replace_all: replace_all === true })) };
}

function* findOccurrences(content, text, { replaceAll, keepCrlfWhole = true, scan }) {
  const splitsCrlf = index => content[index - 1] === '\r' && content[index] === '\n';
  let offset = 0;
  while (true) {
    // Charge each needle probe, even if its match would split a CRLF and be skipped.
    scan(text.length);
    const start = content.indexOf(text, offset);
    if (start === -1) return;
    const end = start + text.length;
    if (keepCrlfWhole && (splitsCrlf(start) || splitsCrlf(end))) {
      offset = start + 1;
      continue;
    }
    yield { start, end };
    offset = replaceAll ? end : start + 1;
  }
}

function originalOffsetMapper(content) {
  // Boundaries arrive in order. Count skipped CRs strictly before each offset.
  const crlfs = content.matchAll(/\r\n/g);
  let next = crlfs.next().value;
  let skipped = 0;
  return offset => {
    while (next && next.index - skipped < offset) {
      skipped++;
      next = crlfs.next().value;
    }
    return offset + skipped;
  };
}

// Report only the first two matches on ambiguity. replace_all selects
// non-overlapping ranges left to right.
function findEditRanges(content, oldString, replaceAll, normalizedContent, scan) {
  scan(content.length);
  let matches = findOccurrences(content, oldString, { replaceAll, scan });
  let first = matches.next();
  const normalize = first.done && oldString.includes('\n')
    && (content.includes('\r\n') || oldString.includes('\r\n'));
  if (normalize) {
    const normalized = normalizedContent();
    // The fallback scans the normalized text and can traverse the original for offsets.
    scan(normalized.length + content.length);
    matches = findOccurrences(normalized, oldString.replace(/\r\n/g, '\n'), {
      replaceAll, keepCrlfWhole: false, scan,
    });
    first = matches.next();
  }
  if (first.done) return {};

  const offsetOf = normalize ? originalOffsetMapper(content) : offset => offset;
  if (!replaceAll) {
    const second = matches.next();
    if (!second.done) return { ambiguousAt: [offsetOf(first.value.start), offsetOf(second.value.start)] };
  }
  const ranges = (function* () {
    for (let match = first; !match.done; match = matches.next()) {
      const { start, end } = match.value;
      yield { start: offsetOf(start), end: offsetOf(end) };
    }
  })();
  return { ranges };
}

function describeMatchStarts(content, offsets) {
  let line = 1;
  let lineStart = 0;
  let newline = content.indexOf('\n');
  return offsets.map(offset => {
    while (newline !== -1 && newline < offset) {
      line++;
      lineStart = newline + 1;
      newline = content.indexOf('\n', lineStart);
    }
    return `line ${line}, column ${offset - lineStart + 1}`;
  }).join(' and ');
}

function replacementFormatter(content) {
  // Visit line endings once, in original position order. Preserve those in the
  // replaced span in order; extra lines use the last one. Without one in the
  // span, use the containing line's ending, then the previous line's, then LF.
  const endings = content.matchAll(/\r?\n/g);
  let next = endings.next().value;
  let previous;
  const advance = () => {
    previous = next[0];
    next = endings.next().value;
  };
  return (start, end, newString) => {
    if (!newString.includes('\n')) return newString;
    while (next && next.index < start) advance();
    let ending = next?.[0] ?? previous ?? '\n';
    return newString.replace(/\r?\n/g, () => {
      if (next && next.index < end) {
        ending = next[0];
        advance();
      }
      return ending;
    });
  };
}

function planEdits(content, edits, batch, target, check) {
  const plan = [];
  let inserted = 0;
  let remainingScan = MAX_SCAN;
  const scan = length => {
    check();
    remainingScan -= length;
    if (remainingScan < 0) throw new Error('Total edit search budget exceeded. Narrow the batch or the source text.');
  };
  let normalized;
  const normalizedContent = () => normalized ??= content.replace(/\r\n/g, '\n');
  const label = index => batch ? `edits[${index}]: ` : '';
  for (const [index, { old_string, new_string, replace_all = false }] of edits.entries()) {
    const { ranges, ambiguousAt } = findEditRanges(content, old_string, replace_all, normalizedContent, scan);
    if (ambiguousAt) return { matchFailure: [
      `${label(index)}old_string is not unique in ${target}; first matches start at ${describeMatchStarts(content, ambiguousAt)}.`,
      'Include more exact context from the source evidence you already have. Use FileRead only if that context is missing. Set replace_all: true only if every non-overlapping match should change.',
      [index],
    ] };
    if (!ranges) return { matchFailure: [
      `${label(index)}old_string not found in ${target}.`,
      'Check the exact text and indentation without display prefixes. Read the relevant lines only if your source evidence is stale or incomplete.',
      [index],
    ] };
    for (const range of ranges) {
      inserted += new_string.length;
      if (plan.length >= MAX_MATCHES || inserted > MAX_INSERTED) {
        return { failure: fail('Too many replacements or too much replacement text. Narrow the edit.') };
      }
      plan.push({ ...range, index, new_string });
    }
  }

  if (edits.length > 1) plan.sort((a, b) => a.start - b.start || a.index - b.index);
  for (let i = 1; i < plan.length; i++) {
    const previous = plan[i - 1];
    const current = plan[i];
    if (previous.end > current.start) return { matchFailure: [
      `edits[${previous.index}] and edits[${current.index}] overlap in ${target} at ${describeMatchStarts(content, [current.start])}.`,
      'Combine overlapping changes into one edit or use disjoint old_string ranges from the original file.',
      [previous.index, current.index],
    ] };
  }

  const formatReplacement = replacementFormatter(content);
  const changed = new Set();
  const pieces = [];
  let cursor = 0;
  for (const { start, end, index, new_string } of plan) {
    const text = formatReplacement(start, end, new_string);
    if (text !== content.slice(start, end)) changed.add(index);
    pieces.push(content.slice(cursor, start), text);
    cursor = end;
  }
  pieces.push(content.slice(cursor));
  const unchanged = edits.findIndex((_, index) => !changed.has(index));
  if (unchanged !== -1) return { failure: fail(
    `${label(unchanged)}Replacement would not change ${target} after preserving its line endings. Supply a text change or omit the edit.`,
  ) };
  const newContent = pieces.join('');
  if (newContent === content) return { failure: fail(`The edits together would not change ${target}.`) };
  return { newContent, replacements: plan.length };
}

const sameNode = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const sameSnapshot = (a, b, ignoreCtime = false) => b?.isFile() && sameNode(a, b) && a.size === b.size
  && a.mtimeNs === b.mtimeNs && (ignoreCtime || a.ctimeNs === b.ctimeNs)
  && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid && a.nlink === b.nlink;
const changedOnDisk = () => new Error('File or its parent changed during the edit. Check current source before retrying.');
const digestOf = bytes => createHash('sha256').update(bytes).digest('hex');

function sameParent(requestedParent, parent, directory) {
  return realpathSync.native(requestedParent) === parent
    && sameNode(directory, lstatSync(parent, { ...STAT, throwIfNoEntry: false }));
}

function checkEntry(entry) {
  if (entry.isSymbolicLink()) throw new Error('Cannot edit a symbolic link; specify the intended regular file directly.');
  if (!entry.isFile()) throw new Error('FileEdit requires a regular file.');
  if (entry.nlink > 1n) throw new Error('Cannot edit a file with multiple hard links.');
  if (!(entry.mode & 0o222n)) throw new Error('Cannot edit a read-only file.');
  if (entry.mode & 0o6000n) throw new Error('Cannot edit a setuid or setgid file.');
  if (entry.size > MAX_SOURCE_BYTES) throw new Error('FileEdit supports source files up to 16 MiB.');
}

async function readSnapshot(file, entry, check) {
  const opened = await file.stat(STAT);
  // Some Windows endpoint filters change only ctime on first data open.
  if (!sameSnapshot(entry, opened, process.platform === 'win32')) throw changedOnDisk();
  const bytes = await readSnapshotBytes(file, Number(opened.size), check);
  const after = await file.stat(STAT);
  if (!bytes || (!sameSnapshot(opened, after) && !(process.platform === 'win32'
    && sameSnapshot(opened, after, true) && await matchesSnapshot(file, bytes, check)))) throw changedOnDisk();
  if (!isUtf8(bytes)) throw new Error('FileEdit requires valid UTF-8 text.');
  return { bytes, entry: after };
}

// Serialize only final validation and mutation, keyed by the opened identity
// (path spellings, case aliases and junctions need not be identical).
const commits = new Map();
async function serializeCommit(entry, signal, commit) {
  signal.throwIfAborted();
  const key = `${entry.dev}:${entry.ino}`;
  const previous = commits.get(key);
  const done = Promise.withResolvers();
  const tail = previous ? previous.then(() => done.promise) : done.promise;
  commits.set(key, tail);
  let cancel;
  try {
    if (previous) {
      const stopped = new Promise((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
      });
      await Promise.race([previous, stopped]);
    }
    signal.throwIfAborted();
    return await commit();
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
    done.resolve();
    // An aborted waiter must not remove the still-running predecessor's fence.
    void tail.then(() => { if (commits.get(key) === tail) commits.delete(key); });
  }
}

async function writeBytes(file, bytes, previousLength) {
  // Never truncate first: preserve as much of the old content as possible on error.
  for (let offset = 0; offset < bytes.length;) {
    const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, offset);
    if (!bytesWritten) throw new Error('File write made no progress.');
    offset += bytesWritten;
  }
  if (bytes.length !== previousLength) await file.truncate(bytes.length);
  await file.sync();
}

async function commitEdit({ file, openForCommit, path, requestedParent, parent, directory, entry, bytes, content, check, start }) {
  const current = name => lstatSync(name, { ...STAT, throwIfNoEntry: false });
  const parentUnchanged = () => sameParent(requestedParent, parent, directory);
  check();
  if (openForCommit) {
    // OverlayFS can copy up a lower-layer file on O_RDWR, advancing ctime
    // without changing its identity or bytes. Allow that drift only across
    // the writable open, against a snapshot taken on a read-only descriptor.
    if (!parentUnchanged() || !sameSnapshot(entry, current(path))) throw changedOnDisk();
    file = await openForCommit();
  }
  const before = await file.stat(STAT);
  if (!sameSnapshot(entry, before, Boolean(openForCommit)) || !await matchesSnapshot(file, bytes, check)) throw changedOnDisk();
  const after = await file.stat(STAT);
  if (!sameSnapshot(before, after, process.platform === 'win32')
    || !parentUnchanged() || !sameSnapshot(after, current(path))) throw changedOnDisk();

  // No await from the last path check through write admission. External writers
  // remain uncoordinated, but cannot redirect writes to a replacement inode.
  start();
  try {
    await writeBytes(file, content, bytes.length);
  } catch (error) {
    try {
      await writeBytes(file, bytes); // Normalize size, even if the failed write extended it only partly.
    } catch (restoreError) {
      throw new Error(`${error.message}. Restoring the original bytes also failed: ${restoreError.message}`, { cause: error });
    }
    throw new Error(`${error.message}. Restored original bytes, but metadata or other effects may have changed.`, { cause: error });
  }
}

// A registry timeout races the entire tool without cancelling it. Use a local
// deadline only until the first mutation is admitted. Once admitted, report the
// actual result (including recovery), not a timeout with a pending write.
function withPreflightDeadline(signal, edit) {
  const timeout = new AbortController();
  const stop = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  const deadline = performance.now() + PREFLIGHT_TIMEOUT_MS;
  const expired = new Error('FileEdit preflight timed out; no write was attempted.');
  let timer;
  const timedOut = new Promise(resolve => {
    timer = setTimeout(() => {
      timeout.abort(expired);
      resolve(fail(expired.message));
    }, PREFLIGHT_TIMEOUT_MS);
  });
  const check = () => {
    stop.throwIfAborted();
    // The timer may not yet have run if planning or a final synchronous check blocked it.
    if (performance.now() >= deadline) throw expired;
  };
  return Promise.race([timedOut, edit(stop, check, () => {
    check();
    clearTimeout(timer);
  })]).finally(() => clearTimeout(timer));
}

async function editSnapshot({ file, openForCommit, path, absPath, requestedParent, parent, directory, snapshot, replacements,
  batch, target, expectedVersion, draft, stop, check, start }) {
  const { bytes, entry } = snapshot;
  check();
  // FileRead reports the first 16 hex digits of SHA-256 over UTF-8 text.
  // For valid UTF-8 the original bytes (including any BOM) are identical.
  let digest;
  if (draft && (draft.path !== path || !sameNode(draft.directory, directory)
    || !sameSnapshot(draft.entry, entry) || (digest = digestOf(bytes)) !== draft.digest)) {
    return { output: fail(`Draft source for ${target} changed.`, 'Check the current source and submit a full edit batch.') };
  }
  if (expectedVersion !== undefined && (digest ??= digestOf(bytes)).slice(0, 16) !== expectedVersion.toLowerCase()) {
    return { output: fail(`Observed version of ${target} changed.`, 'Check the current source and rebuild the edit against that snapshot.') };
  }
  const plan = planEdits(bytes.toString('utf8'), replacements, batch, target, check);
  if (plan.matchFailure) return { matchFailure: plan.matchFailure, getDigest: () => digest ??= digestOf(bytes) };
  if (plan.failure) return { output: plan.failure };
  const content = Buffer.from(plan.newContent, 'utf8');
  check();
  await serializeCommit(snapshot.entry, stop, () => commitEdit({
    file, openForCommit, path, requestedParent, parent, directory, entry: snapshot.entry, bytes, content, check, start,
  }));
  return { output: JSON.stringify({
    success: true,
    path: absPath,
    replacements: plan.replacements,
    message: `Replaced ${plan.replacements} occurrence(s) in ${absPath}`,
  }) };
}

const editProperties = {
  old_string: {
    type: 'string',
    minLength: 1,
    description: {
      en: 'Exact original text without display prefixes; include enough context for one match',
      zh: '原始文本（不含显示前缀）；保留足够上下文使匹配唯一',
    },
  },
  new_string: {
    type: 'string',
    description: { en: 'Replacement text; empty to remove the match', zh: '替换后的文本；空字符串删除匹配内容' },
  },
  replace_all: {
    type: 'boolean',
    description: {
      en: 'Replace all non-overlapping occurrences (default: false — fails if not unique)',
      zh: '替换所有不重叠的匹配（默认 false — 不唯一时失败）',
    },
  },
};

export default defineTool({
  name: 'FileEdit',
  description: {
    en: `Edit an existing regular UTF-8 file (up to 16 MiB). Use edits for several related replacements in one file, or the top-level old_string/new_string fields for one replacement; do not mix the forms. All edits match the original snapshot and must not overlap. All replacements are validated before writing to the original file. Write failures may have side effects; the write is not crash-atomic. Use ApplyPatch for changes that span files.

Reuse current, exact source already in context. Use FileRead on the relevant lines only if that evidence is missing, stale, or incomplete. Copy the smallest unique old_string verbatim without display prefixes, preserving whitespace and indentation. If you have the observed version of that source, pass it as expected_version to reject changes to the file since then.

Set replace_all: true only when every matching occurrence should change. LF and CRLF are equivalent only if there is no exact match; replacements preserve the file's line endings. Use FileWrite only to create a file or fully rewrite a short file.`,
    zh: `编辑已有的 UTF-8 普通文件（最多 16 MiB）。同一文件的多处关联替换用 edits，单处替换也可用顶层 old_string/new_string；两种形式不能混用。所有改动都在原始快照中匹配且不得重叠，全部通过校验后才写入原文件。写入失败可能有副作用；写入不保证崩溃原子性。跨文件修改使用 ApplyPatch。

复用上下文中已有的最新准确源码；仅在证据缺失、过时或不完整时用 FileRead 读取相关行。原样复制最短且唯一的 old_string，保留空白和缩进，不要带显示前缀。若已有该源码的 observed version，将它作为 expected_version，防止覆盖此后改动。

只有确实要改动所有匹配项时才设置 replace_all: true。仅在没有精确匹配时将 LF 和 CRLF 视为等价；替换时保留原文件的换行风格。仅在新建文件或完整重写简短文件时使用 FileWrite。`
  },
  parameters: {
    type: 'object',
    properties: {
      file_path: {
        type: 'string',
        description: {
          en: 'Path to the file to edit (absolute or relative to cwd)',
          zh: '要编辑的文件路径（绝对路径或相对于工作目录）',
        },
      },
      ...editProperties,
      edits: {
        type: 'array',
        minItems: 1, maxItems: MAX_EDITS,
        items: {
          type: 'object', required: ['old_string', 'new_string'],
          properties: {
            ...editProperties,
            index: {
              type: 'integer', minimum: 0, maximum: MAX_EDITS - 1,
              description: { en: 'With draft_id only: zero-based original edit index', zh: '仅用于 draft_id：原 edits 中从 0 开始的索引' },
            },
          },
        },
        description: {
          en: 'Related edits against the same original snapshot. With draft_id, send only changed entries, each with a distinct index and complete replacement fields; other entries are reused. Omit top-level old_string/new_string; top-level replace_all may only be false.',
          zh: '基于同一原始快照的关联编辑。使用 draft_id 时，仅发送修改项，每项提供不同的 index 和完整的替换字段；其余项复用。省略顶层 old_string/new_string；顶层 replace_all 若提供，必须为 false。',
        },
      },
      expected_version: {
        type: 'string',
        pattern: VERSION_PATTERN.source,
        description: {
          en: 'Optional whole-file observed version from FileRead (16 hex digits); fail without writing if it differs',
          zh: '可选：FileRead 返回的整文件 observed version（16 位十六进制）；不一致则不写入',
        },
      },
      draft_id: {
        type: 'string',
        description: {
          en: 'Only after a batch failure returns draft_id: retry on the same file in this turn with indexed corrections in edits. Submit a full batch instead to add/remove/reorder entries or if the draft is stale.',
          zh: '仅在批量失败返回 draft_id 后使用：在本轮对同一文件重试，并在 edits 中按索引提供修正。增删、重排编辑项或草稿失效时，请提交完整批次。',
        },
      },
    },
    required: ['file_path'],
  },
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  isDestructive: () => false,
  timeoutMs: 0, // The preflight deadline must not race writes already in flight.
  async execute(input, ctx) {
    const { file_path, edits, expected_version, draft_id } = input;
    if (typeof file_path !== 'string' || !file_path) return fail('file_path is required');
    if (expected_version !== undefined && (typeof expected_version !== 'string' || expected_version.length !== 16 || !VERSION_PATTERN.test(expected_version))) {
      return fail('expected_version must be a 16-digit hexadecimal observed version');
    }
    const batch = edits !== undefined;
    if (batch && (input.old_string !== undefined || input.new_string !== undefined
      || (input.replace_all !== undefined && input.replace_all !== false))) {
      return fail('Supply either edits or top-level old_string/new_string, not both. With edits, top-level replace_all must be omitted or false.');
    }
    if (batch && (!Array.isArray(edits) || edits.length === 0)) return fail('edits must be a non-empty array');
    if (batch && edits.length > MAX_EDITS) return fail(`At most ${MAX_EDITS} edits are allowed`);
    if (draft_id !== undefined && (!batch || typeof draft_id !== 'string' || draft_id.length !== 36 || !DRAFT_ID_PATTERN.test(draft_id))) {
      return fail('draft_id requires a valid draft ID and indexed corrections in edits');
    }
    const target = JSON.stringify(file_path.length > 160 ? `${file_path.slice(0, 160)}…` : file_path);
    const turnTools = ctx?.turnTools;
    const drafts = turnTools?.editDrafts;
    const draft = draft_id === undefined ? undefined : drafts?.get(draft_id);
    if (draft_id !== undefined && !draft) return fail('Edit draft is unavailable.', 'Check the current source and submit a full edit batch.');

    let replacements = batch ? edits : [input];
    if (draft) {
      // No awaits between lookup and consumption: two calls cannot claim one draft.
      replacements = correctedEdits(draft, edits);
      if (!replacements) return fail('Each draft correction requires a distinct index of an original edit.');
    }
    let inputLength = 0;
    for (const [index, edit] of replacements.entries()) {
      const label = batch ? `edits[${index}]: ` : '';
      if (!edit || typeof edit !== 'object' || Array.isArray(edit)) return fail(`${label}expected a replacement object`);
      if (batch && !draft && edit.index !== undefined) return fail(`${label}index requires draft_id`);
      const { old_string, new_string, replace_all } = edit;
      // Direct callers may bypass schema validation. Empty needles cannot advance the search.
      if (typeof old_string !== 'string' || !old_string.length) return fail(`${label}old_string must be non-empty text`);
      if (typeof new_string !== 'string') return fail(`${label}new_string must be text`);
      inputLength += old_string.length + new_string.length;
      if (inputLength > MAX_SCAN) return fail('Too much input text. Narrow the edit.');
      if (!old_string.isWellFormed()) return fail(`${label}old_string must be non-empty text`);
      if (!new_string.isWellFormed()) return fail(`${label}new_string must be text`);
      if (replace_all !== undefined && typeof replace_all !== 'boolean') return fail(`${label}replace_all must be a boolean`);
      if (old_string === new_string) return fail(`${label}old_string and new_string are identical for ${target}. Supply the intended change or omit the edit.`);
    }

    const absPath = resolve(ctx?.cwd || process.cwd(), file_path);
    if (draft && draft.absPath !== absPath) return fail('Edit draft belongs to another file.', 'Use the original file_path or submit a full edit batch.');
    if (draft) drafts.delete(draft_id);
    // Serialize only bounded, validated replacement fields.
    const canSaveDraft = batch && turnTools && inputLength <= MAX_DRAFT_BYTES;
    if (canSaveDraft) {
      replacements = replacements.map(({ old_string, new_string, replace_all }) => ({ old_string, new_string, replace_all }));
    }
    return withPreflightDeadline(ctx?.signal, async (stop, check, admit) => {
      let file;
      let writable;
      let attempted = false;
      let result;
      let failure;
      let getDraftSource;
      let fenceKeys;
      const checkFence = () => {
        if (fenceKeys?.some(key => turnTools.uncertainFiles?.has(key))) {
          throw new Error('Pending or uncertain write to this file. Inspect its state and do not retry in this turn.');
        }
      };
      try {
        check();
        const requestedParent = dirname(absPath);
        const parent = await realpath(requestedParent);
        const directory = await lstat(parent, STAT);
        if (!directory.isDirectory()) throw changedOnDisk();
        const path = join(parent, basename(absPath));
        const entry = await lstat(path, STAT);
        checkEntry(entry);
        // Unlike a completed mutation key, an uncertain write must not become
        // repeatable by omitting the version, splitting/reordering edits or
        // changing path spelling. Fence the file itself through handle close.
        if (turnTools) {
          fenceKeys = [digestOf(path), digestOf(`${entry.dev}:${entry.ino}`)];
          checkFence();
        }
        const overlay = process.platform === 'linux' && (await statfs(path)).type === OVERLAYFS;
        check();
        file = await open(path, (overlay ? constants.O_RDONLY : constants.O_RDWR) | SAFE_OPEN);
        check();
        const snapshot = await readSnapshot(file, entry, check);
        // Keep the original descriptor open so its inode can't be recycled
        // between the read snapshot and the writable open.
        const openForCommit = overlay ? async () => {
          writable = await open(path, constants.O_RDWR | SAFE_OPEN);
          return writable;
        } : undefined;
        result = await editSnapshot({ file, openForCommit, path, absPath, requestedParent, parent, directory, snapshot,
          replacements, batch, target, expectedVersion: expected_version, draft, stop, check, start: () => {
            checkFence();
            admit();
            attempted = true;
            if (turnTools) {
              const fences = turnTools.uncertainFiles ??= new Set();
              for (const key of fenceKeys) fences.add(key);
            }
          },
        });
        if (result.matchFailure && canSaveDraft) getDraftSource = () => {
          check();
          const digest = result.getDigest();
          if (!sameParent(requestedParent, parent, directory)
            || !sameSnapshot(snapshot.entry, lstatSync(path, { ...STAT, throwIfNoEntry: false }))) throw changedOnDisk();
          check();
          return { absPath, path, directory, entry: snapshot.entry, digest };
        };
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      }
      for (const handle of [writable, file]) {
        if (!handle) continue;
        try {
          await handle.close();
        } catch (error) {
          failure = new Error(`${failure ? `${failure.message}. ` : ''}Could not close the file: ${error.message}`);
        }
      }
      // Only a confirmed clean close releases this reservation. Otherwise
      // the next independent user query gets a new set after verification.
      if (turnTools && attempted && !failure) {
        for (const key of fenceKeys) turnTools.uncertainFiles.delete(key);
      }
      if (!failure && result.matchFailure) {
        const [error, hint, edit_indices] = result.matchFailure;
        try {
          const nextDraftId = getDraftSource && saveDraft(turnTools, getDraftSource, replacements);
          if (nextDraftId) return fail(error,
            `${hint} No changes were written. To retry this batch this turn, send the same file_path, draft_id, and only the corrected edits with their zero-based index and complete replacement fields. Review all retained edits before applying. To add, remove, or reorder edits, submit a full batch instead.`,
            'none', { draft_id: nextDraftId, edit_indices });
          return fail(error, hint);
        } catch (error) {
          failure = error;
        }
      }
      if (failure) return fail(
        !attempted && failure.code === 'ENOENT' ? `File not found: ${absPath}` : `Failed to edit file: ${failure.message ?? failure}`,
        attempted ? 'Inspect the current file before retrying.' : undefined,
        attempted ? 'unknown' : 'none',
      );
      return result.output;
    });
  },
});
