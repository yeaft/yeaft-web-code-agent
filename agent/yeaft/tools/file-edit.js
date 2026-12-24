/**
 * file-edit.js — Surgical string-replacement edits to files.
 *
 * Performs exact string matching and replacement within files,
 * with optional batched changes against one original snapshot.
 */

import { matchesSnapshot } from './file-snapshot.js';
import { defineTool } from './types.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, realpathSync, renameSync } from 'node:fs';
import { lstat, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isUtf8 } from 'node:buffer';

// Limit expansion before materializing the plan: many matching edits can
// otherwise multiply even a small input into an unbounded allocation.
const MAX_EDITS = 128;
const MAX_MATCHES = 100_000;
const MAX_INSERTED = 32 * 1024 * 1024;
const STAT = { bigint: true };
const VERSION_PATTERN = /^[0-9a-fA-F]{16}$/;
const fail = (error, hint) => JSON.stringify({ errorEffect: 'none', error, ...(hint && { hint }) });

function* findOccurrences(content, text, { replaceAll, keepCrlfWhole = true }) {
  const splitsCrlf = index => content[index - 1] === '\r' && content[index] === '\n';
  let offset = 0;
  while (true) {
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
function findEditRanges(content, oldString, replaceAll) {
  let matches = findOccurrences(content, oldString, { replaceAll });
  let first = matches.next();
  const normalize = first.done && oldString.includes('\n')
    && (content.includes('\r\n') || oldString.includes('\r\n'));
  if (normalize) {
    matches = findOccurrences(content.replace(/\r\n/g, '\n'), oldString.replace(/\r\n/g, '\n'), {
      replaceAll, keepCrlfWhole: false,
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

function planEdits(content, edits, batch, target) {
  const plan = [];
  let inserted = 0;
  const label = index => batch ? `edits[${index}]: ` : '';
  for (const [index, { old_string, new_string, replace_all = false }] of edits.entries()) {
    const { ranges, ambiguousAt } = findEditRanges(content, old_string, replace_all);
    if (ambiguousAt) return { failure: fail(
      `${label(index)}old_string is not unique in ${target}; first matches start at ${describeMatchStarts(content, ambiguousAt)}.`,
      'Include more exact context from the source evidence you already have. Use FileRead only if that context is missing. Set replace_all: true only if every non-overlapping match should change.',
    ) };
    if (!ranges) return { failure: fail(
      `${label(index)}old_string not found in ${target}.`,
      'Check the exact text and indentation without display prefixes. Read the relevant lines only if your source evidence is stale or incomplete.',
    ) };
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
    if (previous.end > current.start) return { failure: fail(
      `edits[${previous.index}] and edits[${current.index}] overlap in ${target} at ${describeMatchStarts(content, [current.start])}.`,
      'Combine overlapping changes into one edit or use disjoint old_string ranges from the original file.',
    ) };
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

async function readSnapshot(path) {
  const entry = await lstat(path, STAT);
  if (entry.isSymbolicLink()) throw new Error('Cannot edit a symbolic link; specify the intended regular file directly.');
  if (!entry.isFile()) throw new Error('FileEdit requires a regular file.');
  if (entry.nlink > 1n) throw new Error('Cannot atomically edit a file with multiple hard links.');
  if (!(entry.mode & 0o222n)) throw new Error('Cannot edit a read-only file.');
  if (entry.mode & 0o6000n) throw new Error('Cannot atomically edit a setuid or setgid file.');
  // Opening without truncation checks the original file's effective write
  // permission; rename alone only checks the directory on POSIX.
  const file = await open(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await file.stat(STAT);
    // On Windows an endpoint filter can change only ctime on first data open.
    // Compare ctime strictly once we have the opened snapshot as the baseline.
    if (!sameSnapshot(entry, opened, process.platform === 'win32')) throw changedOnDisk();
    const bytes = await file.readFile();
    const after = await file.stat(STAT);
    if (!sameSnapshot(opened, after) && !(process.platform === 'win32'
      && sameSnapshot(opened, after, true) && await matchesSnapshot(file, bytes))) throw changedOnDisk();
    if (!isUtf8(bytes)) throw new Error('FileEdit requires valid UTF-8 text.');
    return { bytes, entry: after };
  } finally {
    await file.close();
  }
}

async function commitEdit({ path, requestedParent, parent, directory, entry, content, signal }) {
  const temporary = join(parent, `.yeaft-edit-${randomUUID()}.tmp`);
  signal?.throwIfAborted();
  const file = await open(temporary, 'wx', 0o600);
  let staged;
  let committed = false;
  try {
    try {
      staged = await file.stat(STAT);
      await file.writeFile(content, 'utf8');
      if (process.platform !== 'win32' && (staged.uid !== entry.uid || staged.gid !== entry.gid)) {
        await file.chown(Number(entry.uid), Number(entry.gid));
      }
      await file.chmod(Number(entry.mode & 0o1777n));
      await file.sync();
      staged = await file.stat(STAT);
    } finally {
      await file.close();
    }

    // No await between the final checks and rename: concurrent FileEdit calls
    // in this process cannot both publish a snapshot of the same original.
    // Portable fs has no conditional rename for uncoordinated external writers.
    signal?.throwIfAborted();
    const current = name => lstatSync(name, { ...STAT, throwIfNoEntry: false });
    if (realpathSync.native(requestedParent) !== parent || !sameNode(directory, current(parent))
      || !sameSnapshot(staged, current(temporary)) || !sameSnapshot(entry, current(path))) throw changedOnDisk();
    renameSync(temporary, path);
    committed = true;
  } finally {
    if (!committed) {
      // Don't unlink another entry if a writer replaced our staging path.
      const current = await lstat(temporary, STAT).catch(() => null);
      if (sameNode(staged, current)) await unlink(temporary).catch(() => {});
    }
  }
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
    en: `Edit an existing regular UTF-8 file. Use edits for several related replacements in one file, or the top-level old_string/new_string fields for one replacement; do not mix the forms. All edits match the original snapshot and must not overlap. If any edit fails, none are written. Use ApplyPatch for changes that span files.

Reuse current, exact source already in context. Use FileRead on the relevant lines only if that evidence is missing, stale, or incomplete. Copy the smallest unique old_string verbatim without display prefixes, preserving whitespace and indentation. If you have the observed version of that source, pass it as expected_version to reject changes to the file since then.

Set replace_all: true only when every matching occurrence should change. LF and CRLF are equivalent only if there is no exact match; replacements preserve the file's line endings. Use FileWrite only to create a file or fully rewrite a short file.`,
    zh: `编辑已有的 UTF-8 普通文件。同一文件的多处关联替换用 edits，单处替换也可用顶层 old_string/new_string；两种形式不能混用。所有改动都在原始快照中匹配且不得重叠，任一处失败均不写入。跨文件修改使用 ApplyPatch。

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
        items: { type: 'object', properties: editProperties, required: ['old_string', 'new_string'] },
        description: {
          en: 'Related edits matched against the same original snapshot; omit all top-level replacement fields',
          zh: '基于同一原始快照的关联编辑；使用时省略所有顶层替换字段',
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
    },
    required: ['file_path'],
  },
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  isDestructive: () => false,
  async execute(input, ctx) {
    const { file_path, edits, expected_version } = input;
    if (typeof file_path !== 'string' || !file_path) return fail('file_path is required');
    if (expected_version !== undefined && (typeof expected_version !== 'string' || expected_version.length !== 16 || !VERSION_PATTERN.test(expected_version))) {
      return fail('expected_version must be a 16-digit hexadecimal observed version');
    }
    const batch = edits !== undefined;
    if (batch && Object.keys(editProperties).some(key => input[key] !== undefined)) {
      return fail('Supply either edits or top-level old_string/new_string/replace_all, not both.');
    }
    if (batch && (!Array.isArray(edits) || edits.length === 0)) return fail('edits must be a non-empty array');
    if (batch && edits.length > MAX_EDITS) return fail(`At most ${MAX_EDITS} edits are allowed`);
    const replacements = batch ? edits : [input];
    const target = JSON.stringify(file_path.length > 160 ? `${file_path.slice(0, 160)}…` : file_path);
    for (const [index, edit] of replacements.entries()) {
      const label = batch ? `edits[${index}]: ` : '';
      if (!edit || typeof edit !== 'object' || Array.isArray(edit)) return fail(`${label}expected a replacement object`);
      const { old_string, new_string, replace_all } = edit;
      // Direct callers may bypass schema validation. Empty needles cannot advance the search.
      if (typeof old_string !== 'string' || !old_string.length || !old_string.isWellFormed()) return fail(`${label}old_string must be non-empty text`);
      if (typeof new_string !== 'string' || !new_string.isWellFormed()) return fail(`${label}new_string must be text`);
      if (replace_all !== undefined && typeof replace_all !== 'boolean') return fail(`${label}replace_all must be a boolean`);
      if (old_string === new_string) return fail(`${label}old_string and new_string are identical for ${target}. Supply the intended change or omit the edit.`);
    }

    const absPath = resolve(ctx?.cwd || process.cwd(), file_path);
    try {
      const requestedParent = dirname(absPath);
      const parent = await realpath(requestedParent);
      const directory = await lstat(parent, STAT);
      if (!directory.isDirectory()) throw changedOnDisk();
      const path = join(parent, basename(absPath));
      const { bytes, entry } = await readSnapshot(path);
      // FileRead reports the first 16 hex digits of SHA-256 over UTF-8 text.
      // For valid UTF-8 the original bytes (including any BOM) are identical.
      if (expected_version !== undefined && createHash('sha256').update(bytes).digest('hex').slice(0, 16) !== expected_version.toLowerCase()) {
        return fail(`Observed version of ${target} changed.`, 'Check the current source and rebuild the edit against that snapshot.');
      }
      const plan = planEdits(bytes.toString('utf8'), replacements, batch, target);
      if (plan.failure) return plan.failure;
      await commitEdit({ path, requestedParent, parent, directory, entry, content: plan.newContent, signal: ctx?.signal });
      return JSON.stringify({
        success: true,
        path: absPath,
        replacements: plan.replacements,
        message: `Replaced ${plan.replacements} occurrence(s) in ${absPath}`,
      });
    } catch (err) {
      return fail(err.code === 'ENOENT' ? `File not found: ${absPath}` : `Failed to edit file: ${err.message}`);
    }
  },
});
