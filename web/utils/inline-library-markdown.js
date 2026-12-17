import { libraryMarkdownPath, MAX_LIBRARY_TEXT } from './inline-library.js';

export const MAX_LIBRARY_FILE = 512 * 1024;

/** ATX and Setext headings outside frontmatter, block quotes and fenced code. */
export function scanLibraryMarkdown(content) {
  if (typeof content !== 'string' || content.length > MAX_LIBRARY_FILE) return null;
  const sections = [];
  const stack = [];
  let fence = null;
  let frontmatter = false;
  let comment = false;
  let previous = null;
  let offset = 0;
  for (const raw of content.match(/[^\n]*\n|[^\n]+$/g) || []) {
    const start = offset;
    offset += raw.length;
    const line = raw.replace(/\r?\n$/, '').replace(start === 0 ? /^\uFEFF/ : /$^/, '');
    if (start === 0 && /^---\s*$/.test(line)) { frontmatter = true; continue; }
    if (frontmatter) {
      if (/^(?:---|\.\.\.)\s*$/.test(line)) frontmatter = false;
      continue;
    }
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (fenceMatch?.[1][0] === fence[0] && fenceMatch[1].length >= fence.length && !fenceMatch[2].trim()) fence = null;
      continue;
    }
    if (comment || /^ {0,3}<!--/.test(line)) {
      comment = !line.includes('-->');
      previous = null;
      continue;
    }
    if (fenceMatch) { fence = fenceMatch[1]; previous = null; continue; }
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/.exec(line);
    const underline = previous && /^ {0,3}(=+|-+)\s*$/.exec(line);
    if (!heading && !underline) {
      previous = /^ {0,3}[^\s>#<`~*+\-]/.test(line) && line.trim().length <= 160 ? { start, line } : null;
      continue;
    }
    const title = (heading ? heading[2].replace(/(?:^|[ \t])#+[ \t]*$/, '') : previous.line).trim();
    const headStart = heading ? start : previous.start;
    const level = heading ? heading[1].length : underline[1][0] === '=' ? 1 : 2;
    if (sections.length) sections.at(-1).directEnd ??= headStart;
    while (stack.at(-1)?.level >= level) stack.pop().end = headStart;
    const anchor = JSON.stringify([...stack.map(section => section.title), title]);
    const section = { title, level, anchor, bodyStart: offset, directEnd: null, end: null };
    sections.push(section);
    stack.push(section);
    previous = null;
  }
  const counts = new Map();
  for (const section of sections) {
    section.end ??= content.length;
    section.directEnd ??= section.end;
    counts.set(section.anchor, (counts.get(section.anchor) || 0) + 1);
  }
  return { sections: sections.filter(section => section.title && counts.get(section.anchor) === 1), safeEnd: !fence && !frontmatter && !comment };
}

export function librarySourceExcerpt(content, anchor = '') {
  const scan = scanLibraryMarkdown(content);
  if (!scan) return null;
  if (!anchor) return content.trim();
  const section = scan.sections.find(section => section.anchor === anchor);
  return section ? content.slice(section.bodyStart, section.end).trim() : null;
}

/** Builds a plain-text Markdown addition without touching existing bytes. The caller owns confirmation and CAS. */
export function stageLibraryMarkdownWrite(file, source, note) {
  if (!libraryMarkdownPath(source?.path) || !/^[0-9a-f]{64}$/i.test(file?.contentHash || '')) return null;
  const scan = scanLibraryMarkdown(file.content);
  const text = typeof note === 'string' ? note.trim() : '';
  if (!scan || !text || text.length > MAX_LIBRARY_TEXT || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text)) return null;
  const section = source.anchor ? scan.sections.find(section => section.anchor === source.anchor) : null;
  if (source.anchor && !section) return null;
  const offset = section?.directEnd ?? file.content.length;
  if (offset === file.content.length && !scan.safeEnd) return null;
  const eol = file.content.match(/\r?\n/)?.[0] || '\n';
  const inserted = text.split(/\r\n?|\n/).map(line => `> ${line.replace(/[\\`*_{}\[\]()<>#+\-.!|~&]/g, '\\$&')}`).join(eol);
  const original = file.content.slice(section?.bodyStart || 0, offset);
  if (original.split(/(?:\r?\n){2,}/).some(paragraph => paragraph.trim() === inserted.trim())) return null;
  const content = file.content.slice(0, offset) + eol + eol + inserted + eol + eol + file.content.slice(offset);
  if (content.length > MAX_LIBRARY_FILE) return null;
  return {
    inserted,
    payload: {
      type: 'write_file', filePath: source.path, content, requireTextTarget: true,
      expectedContentHash: file.contentHash,
      ...(Number.isFinite(file.mtimeMs) ? { expectedMtimeMs: file.mtimeMs } : {}),
      ...(Number.isFinite(file.size) ? { expectedSize: file.size } : {}),
    },
  };
}
