/**
 * file-edit.js — Surgical string-replacement edits to files.
 *
 * Performs exact string matching and replacement within files,
 * similar to Claude Code's Edit tool. Supports replace_all for
 * bulk replacements across the file.
 */

import { defineTool } from './types.js';
import { readFile, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { resolve } from 'path';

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

function replacementFormatter(content, newString) {
  if (!newString.includes('\n')) return () => newString;

  // Visit line endings once, even for replace_all. Preserve those in the
  // replaced span in order; extra lines use the last one. Without one in the
  // span, use the containing line's ending, then the previous line's, then LF.
  const endings = content.matchAll(/\r?\n/g);
  let next = endings.next().value;
  let previous;
  const advance = () => {
    previous = next[0];
    next = endings.next().value;
  };
  return (start, end) => {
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

export default defineTool({
  name: 'FileEdit',
  description: {
    en: `Use FileEdit for a focused change in an existing UTF-8 file. Apply broad edits to an existing large file section-by-section; use ApplyPatch when several related changes need validation together.

Use one recent FileRead of the relevant lines. Copy the smallest unique old_string verbatim, without FileRead line numbers or prefixes. Keep whitespace and indentation exact. Add adjacent lines only if needed for uniqueness.

Set replace_all: true only when every matching occurrence should change. LF and CRLF are equivalent only if there is no exact match; replacements preserve the file's line endings. Use FileWrite only to create a file or fully rewrite a short file.`,
    zh: `已有 UTF-8 文本文件的局部修改优先用 FileEdit。修改已有大文件时按区块分批处理；多处改动需要一并校验时用 ApplyPatch。

用一次近期的 FileRead 读取相关行，原样复制最短且唯一的 old_string，不要带上 FileRead 的行号或前缀。空白和缩进必须精确；仅在需要消除歧义时带上相邻行。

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
      old_string: {
        type: 'string',
        minLength: 1,
        description: {
          en: 'Exact current text from FileRead, without display prefixes; include enough context for one match',
          zh: '从 FileRead 原样复制的当前文本（不含显示前缀）；保留足够上下文使匹配唯一',
        },
      },
      new_string: {
        type: 'string',
        description: {
          en: 'The replacement text',
          zh: '替换后的文本',
        },
      },
      replace_all: {
        type: 'boolean',
        description: {
          en: 'Replace all occurrences (default: false — fails if not unique)',
          zh: '替换所有出现（默认 false — 不唯一时失败）',
        },
      },
    },
    required: ['file_path', 'old_string', 'new_string'],
  },
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  isDestructive: () => false,
  async execute(input, ctx) {
    const { file_path, old_string, new_string, replace_all = false } = input;
    if (typeof file_path !== 'string' || !file_path) return JSON.stringify({ errorEffect: 'none', error: 'file_path is required' });
    // Guard even callers that bypass schema validation, before any filesystem IO.
    // An empty needle never advances the synchronous occurrence-counting loop.
    if (typeof old_string !== 'string' || old_string.length === 0) return JSON.stringify({ errorEffect: 'none', error: 'old_string must be non-empty text' });
    if (typeof new_string !== 'string') return JSON.stringify({ errorEffect: 'none', error: 'new_string must be text' });
    const target = JSON.stringify(file_path.length > 160 ? `${file_path.slice(0, 160)}…` : file_path);
    if (old_string === new_string) return JSON.stringify({
      errorEffect: 'none', error: `old_string and new_string are identical for ${target}. Supply the intended change or omit the edit.`,
    });

    const cwd = ctx?.cwd || process.cwd();
    const absPath = resolve(cwd, file_path);

    if (!existsSync(absPath)) {
      return JSON.stringify({ errorEffect: 'none', error: `File not found: ${absPath}` });
    }

    try {
      const content = await readFile(absPath, 'utf-8');
      const { ranges, ambiguousAt } = findEditRanges(content, old_string, replace_all);
      if (ambiguousAt) {
        return JSON.stringify({
          errorEffect: 'none',
          error: `old_string is not unique in ${target}; first matches start at ${describeMatchStarts(content, ambiguousAt)}.`,
          hint: 'Use FileRead at the intended match and include more exact context. Set replace_all: true only if every non-overlapping match should change.',
        });
      }

      if (!ranges) {
        return JSON.stringify({
          errorEffect: 'none',
          error: `old_string not found in ${target}.`,
          hint: 'Use FileRead on the relevant lines and copy the exact current text, including indentation but not display prefixes.',
        });
      }

      const formatReplacement = replacementFormatter(content, new_string);
      const pieces = [];
      let count = 0;
      let cursor = 0;
      for (const { start, end } of ranges) {
        count++;
        pieces.push(content.slice(cursor, start), formatReplacement(start, end));
        cursor = end;
      }

      pieces.push(content.slice(cursor));
      const newContent = pieces.join('');
      if (newContent === content) {
        return JSON.stringify({
          errorEffect: 'none',
          error: `Replacement would not change ${target} after preserving its line endings. Supply a text change or omit the edit.`,
        });
      }
      await writeFile(absPath, newContent, 'utf-8');

      return JSON.stringify({
        success: true,
        path: absPath,
        replacements: replace_all ? count : 1,
        message: `Replaced ${replace_all ? count : 1} occurrence(s) in ${absPath}`,
      });
    } catch (err) {
      return JSON.stringify({ errorEffect: 'unknown', error: `Failed to edit file: ${err.message}` });
    }
  },
});
