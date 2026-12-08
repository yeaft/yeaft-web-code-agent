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

// Return null for ambiguity. Only map ranges after ruling out overlaps in
// single-edit mode; replace_all selects non-overlapping ranges left to right.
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
  if (first.done) return [];
  if (!replaceAll && !matches.next().done) return null;

  return (function* () {
    const offsetOf = normalize ? originalOffsetMapper(content) : offset => offset;
    for (let match = first; !match.done; match = matches.next()) {
      const { start, end } = match.value;
      yield { start: offsetOf(start), end: offsetOf(end) };
    }
  })();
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
    en: `Make surgical text replacements in an existing UTF-8 text file.

Replaces matching occurrences of old_string with new_string.
The old_string must be unique in the file unless replace_all is true.

Guidelines:
- Read the relevant section of the file first so old_string matches current content accurately
- Match whitespace and indentation exactly. Only if there is no exact match, LF and CRLF are treated as equivalent.
- Replacements preserve the file's line endings, regardless of the OS.
- The edit fails if old_string is not found or is not unique; use replace_all: true to replace all occurrences
- For broad or multi-section edits to an existing large file, apply focused section-by-section FileEdit calls (or split out new modules with FileWrite and wire them in via FileEdit) instead of rewriting the whole file with FileWrite
- Use FileWrite only for creating new files or rewriting a short file in full`,
    zh: `在已有 UTF-8 文本文件中做精确替换。

用 new_string 替换匹配 old_string 的内容。old_string 在文件中必须唯一，除非设置 replace_all 为 true。

使用指南：
- 先读取文件相关区段，确保 old_string 与当前内容精确一致
- 空白和缩进必须精确匹配；仅在没有精确匹配时，忽略 LF 与 CRLF 的差异
- 替换时沿用文件原有的换行风格，不随操作系统改变
- 若 old_string 找不到或不唯一，编辑失败；设置 replace_all: true 可替换全部匹配
- 修改已有大文件的多处逻辑时，应按区块分批使用 FileEdit（或用 FileWrite 拆出新模块再用 FileEdit 接入），不要用 FileWrite 整文件重写
- 仅在创建新文件或整份重写简短文件时使用 FileWrite`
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
          en: 'The exact text to find and replace',
          zh: '要查找并替换的精确文本',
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
    if (!file_path) return JSON.stringify({ errorEffect: 'none', error: 'file_path is required' });
    // Guard even callers that bypass schema validation, before any filesystem IO.
    // An empty needle never advances the synchronous occurrence-counting loop.
    if (typeof old_string !== 'string' || old_string.length === 0) return JSON.stringify({ errorEffect: 'none', error: 'old_string must be non-empty text' });
    if (typeof new_string !== 'string') return JSON.stringify({ errorEffect: 'none', error: 'new_string must be text' });
    if (old_string === new_string) return JSON.stringify({ errorEffect: 'none', error: 'old_string and new_string are identical' });

    const cwd = ctx?.cwd || process.cwd();
    const absPath = resolve(cwd, file_path);

    if (!existsSync(absPath)) {
      return JSON.stringify({ errorEffect: 'none', error: `File not found: ${absPath}` });
    }

    try {
      const content = await readFile(absPath, 'utf-8');
      const ranges = findEditRanges(content, old_string, replace_all);
      if (ranges === null) {
        return JSON.stringify({
          errorEffect: 'none',
          error: 'old_string found more than once — not unique. Use replace_all: true to replace all non-overlapping matches, or provide more context.',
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

      if (count === 0) {
        // Provide context for debugging
        const preview = old_string.length > 100
          ? old_string.slice(0, 100) + '...'
          : old_string;
        return JSON.stringify({
          errorEffect: 'none',
          error: `old_string not found in file`,
          hint: `The exact text "${preview}" was not found in ${absPath}. Check whitespace and indentation.`,
        });
      }

      pieces.push(content.slice(cursor));
      const newContent = pieces.join('');
      if (newContent === content) {
        return JSON.stringify({ errorEffect: 'none', error: 'Replacement would not change the file after preserving its line endings' });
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
