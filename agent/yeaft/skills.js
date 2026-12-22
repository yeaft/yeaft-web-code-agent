/**
 * skills.js — Skill loading and management
 *
 * Skills can be:
 *   1. Single .md files:  skills/my-skill.md  (legacy, still supported)
 *   2. Directories:       skills/my-skill/SKILL.md  + references/ + templates/
 *
 * Directory-based skills support progressive disclosure:
 *   - list()  → metadata only (name, description, trigger, mode, category, platforms)
 *   - view()  → full SKILL.md content + linked files from references/ and templates/
 *
 * Categories are derived from nested directories:
 *   skills/coding/review/SKILL.md  → category = "coding/review"
 *
 * Frontmatter fields:
 *   name, description, trigger, mode, platforms, keywords
 *
 * - trigger: string (keyword list) OR /regex/ pattern
 * - keywords: array of match keywords (alternative to trigger)
 * - platforms: array of ["macos", "linux", "windows"]
 *
 * ─── Layered loading (Claude-Code-style) ─────────────────
 *
 * A `SkillManager` can scan multiple directories in priority order — later
 * directories OVERRIDE earlier ones for skills with the same `name`. This
 * mirrors Claude Code's plugin → user → project layering and lets a user
 * customise a bundled skill without touching the bundled file.
 *
 * The standard tier order set up by `createSkillManager` is:
 *
 *   tier 1 (bundled): all available external yeaft-skills roots plus the Agent
 *           package's own skills. External roots load first; Agent built-ins
 *           win bundled-name conflicts. Read-only — `save()` and `remove()`
 *           never target this tier.
 *   tier 2 (user):    <yeaftDir>/skills (e.g. ~/.yeaft/skills). User edits
 *           land here. `save()` writes here. `init.js` seeds it from tier 1
 *           on first boot so users start with the bundled Yeaft skills.
 *
 *   Note: user-level Claude/Codex skill roots (`~/.claude/skills`,
 *   `~/.codex/skills`) are intentionally NOT scanned as default Yeaft skills.
 *   They may contain unrelated plugins such as `trade` or
 *   `yeaft-skills-write`. Yeaft borrows only the explicit bundled
 *   `yeaft-skills` package plus project-local skill roots below.
 *
 *   tier 3 (project-claude): <workDir>/.claude/skills (if provided). Claude
 *           Code project assets, loaded so a Claude-Code-integrated project
 *           works out of the box. Higher than user (project-local beats
 *           user-global), lower than the yeaft-native project tier.
 *   tier 4 (project-codex): <workDir>/.agents/skills (if provided). Codex
 *           project assets, loaded with the same project-local precedence.
 *   tier 5 (project): <workDir>/.yeaft/skills (if provided). Highest
 *           priority — a project can pin a skill version without affecting
 *           the user's other projects, and overrides a borrowed
 *           `.claude/skills` / `.agents/skills` skill of the same name.
 *
 * Reference: yeaft-yeaft-design.md §8, yeaft-yeaft-core-systems.md
 */

import { existsSync, readFileSync, readdirSync, writeFileSync, unlinkSync, mkdirSync, statSync, lstatSync, realpathSync } from 'fs';
import { join, basename, sep, dirname, resolve, delimiter } from 'path';
import { createHash } from 'node:crypto';
import { platform, homedir } from 'os';
import { fileURLToPath } from 'url';
import { listWorkspaceDirectory, readWorkspaceFile } from './workspace-file.js';

// ─── Platform Matching ────────────────────────────────────

const MAX_PROJECT_SKILL_BYTES = 1024 * 1024;

const PLATFORM_MAP = {
  macos: 'darwin',
  linux: 'linux',
  windows: 'win32',
  darwin: 'darwin',
  win32: 'win32',
};

/**
 * Check if a skill matches the current platform.
 * @param {string[]} [platforms] — e.g. ['macos', 'linux']
 * @returns {boolean}
 */
export function matchesPlatform(platforms) {
  if (!platforms || platforms.length === 0) return true;
  const currentPlatform = platform();
  return platforms.some(p => PLATFORM_MAP[p.toLowerCase()] === currentPlatform);
}

// ─── Skill Parsing ─────────────────────────────────────────

/**
 * @typedef {Object} Skill
 * @property {string} name — unique skill name
 * @property {string} description — human-readable description
 * @property {string} trigger — when this skill should be invoked (keyword string or /regex/)
 * @property {string[]} [keywords] — explicit match keywords
 * @property {string} mode — 'chat' | 'work' | 'both'
 * @property {string[]} [platforms] — platform filter e.g. ['macos', 'linux']
 * @property {string} [category] — derived from directory path
 * @property {string} content — full skill instructions (markdown body)
 * @property {string} _source — 'file' | 'directory'
 * @property {string} _path — full path to skill file or directory
 * @property {string} [_tier] — 'bundled' | 'user' | 'project' — origin tier this skill was loaded from
 * @property {string[]} [_references] — filenames in references/ dir
 * @property {string[]} [_templates] — filenames in templates/ dir
 */

/**
 * Parse YAML-like frontmatter from a skill .md file.
 *
 * @param {string} raw — raw file content
 * @param {string} [filename] — source filename (for name fallback)
 * @returns {Skill|null}
 */
function skillFrontmatterStart(raw) {
  if (!raw) return -1;

  let cursor = raw.charCodeAt(0) === 0xFEFF ? 1 : 0;
  if (raw.startsWith('---', cursor)) return cursor;

  let sawComment = false;
  while (cursor < raw.length) {
    while (cursor < raw.length && /\s/.test(raw[cursor])) cursor++;
    if (!raw.startsWith('<!--', cursor)) break;
    const commentEnd = raw.indexOf('-->', cursor + 4);
    if (commentEnd === -1) return -1;
    sawComment = true;
    cursor = commentEnd + 3;
  }

  if (!sawComment) return -1;
  while (cursor < raw.length && /\s/.test(raw[cursor])) cursor++;
  return raw.startsWith('---', cursor) ? cursor : -1;
}

const YAML_BLOCK_SCALAR_RE = /^([|>])(?:([+-])(\d+)|(\d+)([+-])|([+-])|(\d+))?(?:\s+#.*)?$/;

function leadingIndentWidth(line) {
  const match = line.match(/^[ \t]+/);
  return match ? match[0].length : 0;
}

/**
 * Parse a YAML block scalar (`|`, `>`, `|-`, `>-`, `|+`, `>+`, etc.) starting
 * after `headerIndex` in `lines`. Scalar values are intentionally normalized
 * (trimmed) for frontmatter metadata fields. Returns the decoded string and
 * the index of the last line consumed by the block.
 *
 * @param {string[]} lines
 * @param {number} headerIndex
 * @param {RegExpMatchArray} match
 * @param {number} rootIndent
 * @returns {{ value: string, endIndex: number }}
 */
function parseYamlBlockScalar(lines, headerIndex, match, rootIndent = 0) {
  const style = match[1];
  const explicitIndentStr = match[3] || match[4] || match[7];
  const explicitIndent = explicitIndentStr ? rootIndent + Number(explicitIndentStr) : null;

  const rawBlockLines = [];
  let blockIndent = explicitIndent;
  let endIndex = headerIndex;

  for (let i = headerIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      rawBlockLines.push({ blank: true, indent: 0, text: '' });
      endIndex = i;
      continue;
    }

    const indent = leadingIndentWidth(line);
    if (indent <= rootIndent) break;

    if (blockIndent === null) blockIndent = indent;
    const strip = Math.min(indent, blockIndent);
    rawBlockLines.push({
      blank: false,
      indent,
      extraIndent: indent > blockIndent,
      text: line.slice(strip),
    });
    endIndex = i;
  }

  // Trim trailing blank lines (e.g. separator lines before the next frontmatter key).
  while (rawBlockLines.length > 0 && rawBlockLines[rawBlockLines.length - 1].blank) {
    rawBlockLines.pop();
  }

  if (rawBlockLines.length === 0) {
    return { value: '', endIndex };
  }

  if (style === '|') {
    const value = rawBlockLines.map(entry => (entry.blank ? '' : entry.text)).join('\n').trim();
    return { value, endIndex };
  }

  // Folded scalar (`>`): join adjacent non-blank, non-more-indented lines with spaces;
  // preserve blank lines as paragraph breaks and preserve newlines around more-indented lines.
  let out = '';
  let prev = null;
  let blankCount = 0;
  for (const entry of rawBlockLines) {
    if (entry.blank) {
      blankCount++;
      continue;
    }
    if (prev !== null) {
      if (blankCount > 0) {
        out += '\n'.repeat(blankCount);
      } else if (prev.extraIndent || entry.extraIndent) {
        out += '\n';
      } else {
        out += ' ';
      }
    }
    out += entry.text;
    prev = entry;
    blankCount = 0;
  }

  return { value: out.trim(), endIndex };
}

export function parseSkill(raw, filename = '') {
  const startIdx = skillFrontmatterStart(raw);
  if (startIdx === -1) return null;

  const endIdx = raw.indexOf('\n---', startIdx + 3);
  if (endIdx === -1) return null;

  const frontmatter = raw
    .slice(startIdx + 3, endIdx)
    .replace(/^\r?\n/, '')
    .replace(/\r\n?/g, '\n');
  const body = raw.slice(endIdx + 4).trim();

  const skill = {
    content: body,
    mode: 'both',
    _source: 'file',
    _path: '',
  };

  const lines = frontmatter.split('\n');
  let rootIndent = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    rootIndent = leadingIndentWidth(line);
    break;
  }
  if (rootIndent === null) rootIndent = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    // Only parse root-level frontmatter keys; skip blanks, comments, and deeper nested lines.
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = leadingIndentWidth(line);
    if (indent !== rootIndent) continue;

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    let value = trimmed.slice(colonIdx + 1).trim();

    const blockMatch = value.match(YAML_BLOCK_SCALAR_RE);
    if (blockMatch) {
      const parsed = parseYamlBlockScalar(lines, i, blockMatch, rootIndent);
      value = parsed.value;
      i = parsed.endIndex;
    }

    switch (key) {
      case 'name': skill.name = value; break;
      case 'description': skill.description = value; break;
      case 'trigger': skill.trigger = value; break;
      case 'mode': skill.mode = value; break;
      case 'platforms': {
        // Parse [macos, linux] or macos, linux
        const cleaned = value.replace(/^\[|\]$/g, '');
        skill.platforms = cleaned.split(',').map(t => t.trim()).filter(Boolean);
        break;
      }
      case 'keywords': {
        const cleaned = value.replace(/^\[|\]$/g, '');
        skill.keywords = cleaned.split(',').map(t => t.trim()).filter(Boolean);
        break;
      }
      case 'category': skill.category = value; break;
    }
  }

  // Use filename as name fallback
  if (!skill.name) {
    skill.name = basename(filename, '.md');
  }

  return skill;
}

/**
 * Serialize a skill to .md format.
 *
 * @param {Skill} skill
 * @returns {string}
 */
export function serializeSkill(skill) {
  const fm = [
    '---',
    `name: ${skill.name}`,
    `description: ${skill.description || ''}`,
    `trigger: ${skill.trigger || ''}`,
    `mode: ${skill.mode || 'both'}`,
  ];

  if (skill.platforms && skill.platforms.length > 0) {
    fm.push(`platforms: [${skill.platforms.join(', ')}]`);
  }

  if (skill.keywords && skill.keywords.length > 0) {
    fm.push(`keywords: [${skill.keywords.join(', ')}]`);
  }

  if (skill.category) {
    fm.push(`category: ${skill.category}`);
  }

  fm.push('---');

  return fm.join('\n') + '\n\n' + (skill.content || '');
}

// ─── Directory Scanning ───────────────────────────────────

/**
 * List files in a subdirectory (non-recursive).
 * @param {string} dir
 * @returns {string[]}
 */
function listSubdirFiles(dir) {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir).filter(f => {
      try { return statSync(join(dir, f)).isFile(); } catch { return false; }
    });
  } catch { return []; }
}

/**
 * Recursively discover skills in a directory.
 * Supports:
 *   - skills/foo.md  (single-file skill)
 *   - skills/foo/SKILL.md  (directory-based skill)
 *   - skills/category/foo/SKILL.md  (nested category)
 *
 * @param {string} rootDir — skills root directory
 * @param {string} [subPath] — relative path from root (for category derivation)
 * @returns {{ skills: Skill[], errors: string[] }}
 */
function pathIsInside(childPath, parentPath) {
  const child = resolve(childPath);
  const parent = resolve(parentPath);
  return child === parent || child.startsWith(parent + sep);
}

const MANAGED_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const MAX_MANAGED_SKILL_TEXT_LENGTH = 64 * 1024;

function normalizeManagedSkillInput(input = {}) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!MANAGED_SKILL_NAME_RE.test(name)) {
    throw new Error('skill name must start with a letter or digit and use only letters, digits, dots, dashes, or underscores');
  }
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  const trigger = typeof input.trigger === 'string' ? input.trigger.trim() : '';
  const content = typeof input.content === 'string' ? input.content.trim() : '';
  if (!description) throw new Error('skill description is required');
  if (!content) throw new Error('skill instructions are required');
  if (/[\r\n]/.test(description) || /[\r\n]/.test(trigger)) {
    throw new Error('skill description and trigger must be single-line text');
  }
  if ([description, trigger, content].some(value => value.length > MAX_MANAGED_SKILL_TEXT_LENGTH)) {
    throw new Error('skill fields exceed the maximum allowed length');
  }
  return { name, description, trigger, content, mode: 'both' };
}

function assertNativeSkillRoot(rootDir, { create = true } = {}) {
  const root = resolve(rootDir || '');
  if (!root || root === resolve('.')) throw new Error('skill root is required');
  if (existsSync(root)) {
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('skill root must be a non-symbolic-link directory');
  } else if (create) {
    mkdirSync(root, { recursive: true });
  } else {
    return null;
  }
  try {
    return realpathSync(root);
  } catch {
    throw new Error('skill root could not be resolved safely');
  }
}

function managedSkillFilePath(rootDir, name, options) {
  if (!MANAGED_SKILL_NAME_RE.test(name)) throw new Error('invalid skill name');
  const root = assertNativeSkillRoot(rootDir, options);
  if (!root) return null;
  const filePath = resolve(root, `${name}.md`);
  if (!pathIsInside(filePath, root) || filePath === root) throw new Error('invalid skill path');
  if (existsSync(filePath)) {
    let stat;
    try {
      stat = lstatSync(filePath);
    } catch {
      throw new Error('skill path could not be inspected safely');
    }
    if (stat.isSymbolicLink()) throw new Error('skill path must not be a symbolic link');
  }
  return filePath;
}

function isRemovableNativeSkill(skillPath, rootDir) {
  if (!skillPath || !rootDir || !pathIsInside(skillPath, rootDir)) return false;
  try {
    const stat = lstatSync(skillPath);
    return stat.isFile() && !stat.isSymbolicLink() && skillPath.toLowerCase().endsWith('.md');
  } catch {
    return false;
  }
}

/**
 * Create a native Yeaft single-file skill within an explicitly selected scope.
 * This deliberately does not edit bundled or borrowed Claude/Codex sources.
 *
 * @param {string} rootDir
 * @param {{ name: string, description: string, trigger?: string, content: string }} input
 * @returns {{ name: string, path: string }}
 */
export function createManagedSkill(rootDir, input) {
  const skill = normalizeManagedSkillInput(input);
  const filePath = managedSkillFilePath(rootDir, skill.name);
  if (existsSync(filePath)) throw new Error(`skill "${skill.name}" already exists in this scope`);
  writeFileSync(filePath, serializeSkill(skill), { encoding: 'utf8', flag: 'wx' });
  return { name: skill.name, path: filePath };
}

/**
 * Remove only a native single-file skill from the selected Yeaft scope.
 * Directory skills and borrowed/project compatibility roots are intentionally
 * left untouched because they may own references and unrelated project files.
 *
 * @param {string} rootDir
 * @param {string} rawName
 * @returns {{ name: string, removed: boolean }}
 */
export function removeManagedSkill(rootDir, rawName) {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  const root = assertNativeSkillRoot(rootDir, { create: false });
  if (!root) return { name, removed: false };
  const filePath = managedSkillFilePath(root, name, { create: false });
  if (!filePath || !existsSync(filePath)) return { name, removed: false };
  if (!isRemovableNativeSkill(filePath, root)) {
    throw new Error('only native single-file skills can be removed here');
  }
  unlinkSync(filePath);
  return { name, removed: true };
}

function managedProjectDirectory(parent, name, { create }) {
  const candidate = join(parent, name);
  if (!pathIsInside(candidate, parent)) throw new Error('invalid managed project Skill path');
  if (!existsSync(candidate)) {
    if (!create) return null;
    // Create a single verified segment at a time. Recursive mkdir would follow
    // a repository-controlled `.yeaft` link before we could inspect it.
    mkdirSync(candidate);
  }
  let stat;
  try {
    stat = lstatSync(candidate);
  } catch {
    throw new Error('managed project Skill path could not be inspected safely');
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('managed project Skill path must not contain a symbolic link');
  }
  let canonical;
  try {
    canonical = realpathSync(candidate);
  } catch {
    throw new Error('managed project Skill path could not be resolved safely');
  }
  if (!pathIsInside(canonical, parent) || canonical === parent) {
    throw new Error('managed project Skill path escapes the project directory');
  }
  return canonical;
}

/**
 * Resolve `<canonical workDir>/.yeaft/skills` without following any
 * repository-controlled path segment. `workDir` itself is canonicalized first,
 * so a configured workspace alias still identifies its real project root.
 *
 * @param {string} workDir
 * @param {{ create?: boolean }} [options]
 * @returns {string|null}
 */
export function resolveManagedProjectSkillRoot(workDir, { create = true } = {}) {
  const lexicalWorkDir = resolve(workDir || '');
  if (!workDir || lexicalWorkDir === resolve('.')) {
    throw new Error('project directory is required for project-level skills');
  }
  let projectRoot;
  try {
    projectRoot = realpathSync(lexicalWorkDir);
  } catch {
    throw new Error('project directory could not be resolved safely');
  }
  let projectStat;
  try {
    projectStat = lstatSync(projectRoot);
  } catch {
    throw new Error('project directory could not be inspected safely');
  }
  if (!projectStat.isDirectory() || projectStat.isSymbolicLink()) {
    throw new Error('project directory must be a non-symbolic-link directory');
  }
  const yeaftRoot = managedProjectDirectory(projectRoot, '.yeaft', { create });
  if (!yeaftRoot) return null;
  return managedProjectDirectory(yeaftRoot, 'skills', { create });
}

/** Create a native Skill in a verified project-level Yeaft root. */
export function createManagedProjectSkill(workDir, input) {
  const root = resolveManagedProjectSkillRoot(workDir, { create: true });
  return createManagedSkill(root, input);
}

/** Remove a native Skill from a verified project-level Yeaft root. */
export function removeManagedProjectSkill(workDir, name) {
  const root = resolveManagedProjectSkillRoot(workDir, { create: false });
  if (!root) return { name: typeof name === 'string' ? name.trim() : '', removed: false };
  return removeManagedSkill(root, name);
}

function shouldIgnorePath(candidatePath, ignorePaths) {
  return ignorePaths.some(ignorePath => pathIsInside(candidatePath, ignorePath));
}

function displaySkillPath(relativePath) {
  return String(relativePath || '').replaceAll('\\', '/');
}

function discoverSkills(rootDir, subPath = '', opts = {}) {
  const dir = subPath ? join(rootDir, subPath) : rootDir;
  const ignorePaths = Array.isArray(opts.ignorePaths) ? opts.ignorePaths : [];
  const skills = [];
  const errors = [];

  if (!existsSync(dir)) return { skills, errors };

  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    errors.push(`Cannot read directory ${dir}: ${err.message}`);
    return { skills, errors };
  }

  for (const entry of entries) {
    const entryPath = join(dir, entry.name);
    const relPath = subPath ? join(subPath, entry.name) : entry.name;

    if (shouldIgnorePath(entryPath, ignorePaths)) continue;

    if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'SKILL.md') {
      // Single-file skill (legacy format)
      try {
        const raw = readFileSync(entryPath, 'utf8');
        const skill = parseSkill(raw, entry.name);
        if (skill && skill.name) {
          skill._source = 'file';
          skill._path = entryPath;
          // Category from parent directory path
          if (subPath) {
            skill.category = skill.category || subPath.split(sep).join('/');
          }
          skills.push(skill);
        } else if (skillFrontmatterStart(raw) !== -1) {
          errors.push(`Failed to parse skill: ${displaySkillPath(relPath)}`);
        }
      } catch (err) {
        errors.push(`Error loading ${displaySkillPath(relPath)}: ${err.message}`);
      }
    } else if (entry.isDirectory()) {
      // Check for SKILL.md inside this directory
      const skillMdPath = join(entryPath, 'SKILL.md');
      if (existsSync(skillMdPath)) {
        // Directory-based skill
        try {
          const raw = readFileSync(skillMdPath, 'utf8');
          const skill = parseSkill(raw, entry.name);
          if (skill && skill.name) {
            skill._source = 'directory';
            skill._path = entryPath;
            // Derive category from parent path
            if (subPath) {
              skill.category = skill.category || subPath.split(sep).join('/');
            }
            // Discover linked files
            skill._references = listSubdirFiles(join(entryPath, 'references'));
            skill._templates = listSubdirFiles(join(entryPath, 'templates'));
            skills.push(skill);
          } else {
            errors.push(`Failed to parse skill: ${displaySkillPath(relPath)}/SKILL.md`);
          }
        } catch (err) {
          errors.push(`Error loading ${displaySkillPath(relPath)}/SKILL.md: ${err.message}`);
        }
      } else {
        // No SKILL.md — treat as category directory, recurse
        const sub = discoverSkills(rootDir, relPath, opts);
        skills.push(...sub.skills);
        errors.push(...sub.errors);
      }
    }
  }

  return { skills, errors };
}

function secureWorkspacePath(workspaceRoot, relativePath, type) {
  const lexicalRoot = resolve(workspaceRoot);
  const lexicalTarget = resolve(lexicalRoot, relativePath);
  if (!pathIsInside(lexicalTarget, lexicalRoot) || lexicalTarget === lexicalRoot) return null;

  let canonicalCurrent;
  let expectedCurrent;
  let current = lexicalRoot;
  try {
    const rootStat = lstatSync(current);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    canonicalCurrent = realpathSync(current);
    expectedCurrent = canonicalCurrent;
    for (const component of relativePath.split(/[\\/]+/)) {
      if (!component || component === '.' || component === '..') return null;
      current = join(current, component);
      expectedCurrent = join(expectedCurrent, component);
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || realpathSync(current) !== expectedCurrent) return null;
      if (current !== lexicalTarget && !stat.isDirectory()) return null;
      if (current === lexicalTarget && ((type === 'directory' && !stat.isDirectory()) || (type === 'file' && !stat.isFile()))) {
        return null;
      }
    }
    return current;
  } catch {
    return null;
  }
}

function listSecureWorkspaceDirectory(workspaceRoot, relativePath) {
  const dir = secureWorkspacePath(workspaceRoot, relativePath, 'directory');
  if (!dir) return null;
  try {
    return readdirSync(dir, { withFileTypes: true }).map(entry => ({
      name: entry.name,
      isFile: entry.isFile(),
      isDirectory: entry.isDirectory(),
      isSymbolicLink: entry.isSymbolicLink() || entry.isBlockDevice() || entry.isCharacterDevice()
        || entry.isFIFO() || entry.isSocket(),
    }));
  } catch {
    return null;
  }
}

function readSecureWorkspaceFile(workspaceRoot, relativePath) {
  const file = secureWorkspacePath(workspaceRoot, relativePath, 'file');
  if (!file) return null;
  try {
    if (lstatSync(file).size > MAX_PROJECT_SKILL_BYTES) {
      return { truncated: true, buffer: Buffer.alloc(0) };
    }
    const buffer = readFileSync(file);
    if (secureWorkspacePath(workspaceRoot, relativePath, 'file') !== file) return null;
    return buffer.length > MAX_PROJECT_SKILL_BYTES
      ? { truncated: true, buffer: Buffer.alloc(0) }
      : { truncated: false, buffer };
  } catch {
    return null;
  }
}

function listSecureWorkspaceEntries(workspaceRoot, relativePath) {
  const entries = listWorkspaceDirectory(workspaceRoot, relativePath);
  if (entries || process.platform === 'linux') return entries;
  return listSecureWorkspaceDirectory(workspaceRoot, relativePath);
}

function readSecureWorkspaceSkillFile(workspaceRoot, relativePath) {
  const read = readWorkspaceFile(workspaceRoot, relativePath, { maxBytes: MAX_PROJECT_SKILL_BYTES });
  if (read || process.platform === 'linux') return read;
  return readSecureWorkspaceFile(workspaceRoot, relativePath);
}

function listWorkspaceSkillFiles(workspaceRoot, relativeDir) {
  return (listSecureWorkspaceEntries(workspaceRoot, relativeDir) || [])
    .filter(entry => entry.isFile && !entry.isSymbolicLink)
    .map(entry => entry.name);
}

function discoverWorkspaceSkills(workspaceRoot, skillsRelativeRoot, subPath = '') {
  const skills = [];
  const errors = [];
  const relativeDir = subPath ? join(skillsRelativeRoot, subPath) : skillsRelativeRoot;
  const entries = listSecureWorkspaceEntries(workspaceRoot, relativeDir);
  if (!entries) return { skills, errors };
  const readFile = relativePath => readSecureWorkspaceSkillFile(workspaceRoot, relativePath);

  for (const entry of entries) {
    if (entry.isSymbolicLink) continue;
    const relPath = subPath ? join(subPath, entry.name) : entry.name;
    const workspacePath = join(skillsRelativeRoot, relPath);
    if (entry.isFile && entry.name.endsWith('.md') && entry.name !== 'SKILL.md') {
      const read = readFile(workspacePath);
      if (!read || read.truncated) continue;
      const skill = parseSkill(read.buffer.toString('utf8'), entry.name);
      if (!skill?.name) {
        if (skillFrontmatterStart(read.buffer.toString('utf8')) !== -1) {
          errors.push(`Failed to parse skill: ${displaySkillPath(relPath)}`);
        }
        continue;
      }
      skill._source = 'file';
      skill._path = resolve(workspaceRoot, workspacePath);
      skill._secureWorkspaceRoot = workspaceRoot;
      skill._secureRelativePath = workspacePath;
      if (subPath) skill.category ||= subPath.split(sep).join('/');
      skills.push(skill);
      continue;
    }
    if (!entry.isDirectory) continue;

    const childEntries = listSecureWorkspaceEntries(workspaceRoot, workspacePath);
    if (!childEntries) continue;
    const skillFile = childEntries.find(child => child.name === 'SKILL.md');
    if (skillFile) {
      if (!skillFile.isFile || skillFile.isSymbolicLink) continue;
      const skillRelativePath = join(workspacePath, 'SKILL.md');
      const read = readFile(skillRelativePath);
      if (!read || read.truncated) continue;
      const skill = parseSkill(read.buffer.toString('utf8'), entry.name);
      if (!skill?.name) {
        errors.push(`Failed to parse skill: ${displaySkillPath(relPath)}/SKILL.md`);
        continue;
      }
      skill._source = 'directory';
      skill._path = resolve(workspaceRoot, workspacePath);
      skill._secureWorkspaceRoot = workspaceRoot;
      skill._secureRelativePath = workspacePath;
      if (subPath) skill.category ||= subPath.split(sep).join('/');
      skill._references = listWorkspaceSkillFiles(workspaceRoot, join(workspacePath, 'references'));
      skill._templates = listWorkspaceSkillFiles(workspaceRoot, join(workspacePath, 'templates'));
      skills.push(skill);
      continue;
    }
    const nested = discoverWorkspaceSkills(workspaceRoot, skillsRelativeRoot, relPath);
    skills.push(...nested.skills);
    errors.push(...nested.errors);
  }
  return { skills, errors };
}

// ─── Trigger Matching ─────────────────────────────────────

/**
 * Test if a trigger string matches a prompt.
 * Supports:
 *   - /regex/ patterns (trigger starts and ends with /)
 *   - keyword-based matching (word overlap with stem matching)
 *
 * @param {string} trigger
 * @param {string} prompt — lowercase prompt
 * @param {string[]} promptWords — cleaned prompt words
 * @returns {boolean}
 */
function matchTrigger(trigger, prompt, promptWords) {
  // Regex trigger: /pattern/flags
  const regexMatch = trigger.match(/^\/(.+)\/([gimsuy]*)$/);
  if (regexMatch) {
    try {
      const re = new RegExp(regexMatch[1], regexMatch[2] || 'i');
      return re.test(prompt);
    } catch {
      // Invalid regex, fall through to keyword matching
    }
  }

  // Keyword-based matching
  const triggerWords = trigger.toLowerCase().replace(/[^\w\s]/g, '').split(/\s+/).filter(w => w.length > 2);
  if (triggerWords.length === 0) return false;

  const cleanPrompt = prompt.replace(/[^\w\s]/g, '');
  const matchCount = triggerWords.filter(tw => {
    if (cleanPrompt.includes(tw)) return true;
    const twStem = tw.slice(0, Math.min(tw.length, 4));
    return promptWords.some(pw => {
      if (pw.includes(tw) || tw.includes(pw)) return true;
      const pwStem = pw.slice(0, Math.min(pw.length, 4));
      return twStem.length >= 4 && pwStem.length >= 4 && twStem === pwStem;
    });
  }).length;

  return matchCount >= 1 && matchCount >= Math.ceil(triggerWords.length * 0.3);
}

/**
 * Test if keywords list matches a prompt.
 * Any keyword found in prompt = match.
 *
 * @param {string[]} keywords
 * @param {string} prompt — lowercase prompt
 * @returns {boolean}
 */
function matchKeywords(keywords, prompt) {
  return keywords.some(kw => {
    if (typeof kw !== 'string') return false;
    const trimmed = kw.trim();
    return trimmed.length > 0 && prompt.includes(trimmed.toLowerCase());
  });
}

/**
 * Guard description substring matching against degenerate values such as
 * punctuation-only strings ("|", ">", "-") or 1-2 char ASCII fragments.
 *
 * @param {string} text
 * @returns {boolean}
 */
function isMatchableDescription(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  const alnum = trimmed.replace(/[^\p{L}\p{N}]/gu, '');
  if (!alnum) return false;
  return /[^\x00-\x7F]/.test(alnum) ? alnum.length >= 2 : alnum.length >= 3;
}

// ─── SkillManager ──────────────────────────────────────────

/**
 * SkillManager — loads, indexes, and queries skills.
 * Supports both single-file and directory-based skills.
 *
 * Layered loading: pass an array of directories (lowest priority → highest).
 * Skills with the same `name` in a later directory OVERRIDE earlier entries.
 * The user-writable tier (where `save()` / `remove()` operate) is configured
 * via the `userDir` option and must match one of the entries in `dirs` —
 * if it isn't given, the last entry in `dirs` is used as the user tier.
 */
export class SkillManager {
  /** @type {Map<string, Skill>} */
  #skills = new Map();

  /** @type {string[]} */
  #skillsDirs;

  /** @type {string} */
  #userDir;

  /** @type {Map<string, string>} — dir path → tier label */
  #tierByDir;

  /** @type {Map<string, string[]>} — dir path → resolved ignore paths */
  #ignorePathsByDir;

  /** @type {Map<string, { workspaceRoot: string, relativeRoot: string }>} */
  #secureWorkspaceByDir;

  /** Hash of the effective loaded skill set, including prompt content. */
  #snapshotHash = '';

  /**
   * @param {string | string[]} dirs — single directory (back-compat) or array of
   *   directories in priority order (lowest → highest). Falsy entries are
   *   filtered out so callers can write `[bundled, user, projectOrNull]`.
   * @param {{ userDir?: string, tierByDir?: Record<string, string>, ignorePathsByDir?: Record<string, string[]>, secureWorkspaceByDir?: Record<string, { workspaceRoot: string, relativeRoot: string }> }} [opts]
   *   userDir: directory where `save()` and `remove()` write. Defaults to the
   *     last entry in `dirs` (typical case: user dir is highest priority that
   *     isn't a per-project layer).
   *   tierByDir: optional label map — dir path → 'bundled' | 'user' | 'project'.
   *     Decorates each discovered Skill with `_tier` for diagnostics (Settings
   *     UI uses this to show "where this skill came from").
   *   ignorePathsByDir: optional map of scan dir → subtrees to skip while
   *     recursively discovering skills in that dir.
   */
  constructor(dirs, opts = {}) {
    const list = Array.isArray(dirs)
      ? dirs.filter(d => typeof d === 'string' && d.length > 0)
      : (typeof dirs === 'string' && dirs.length > 0 ? [dirs] : []);
    this.#skillsDirs = list;
    // Default user-writable tier: explicit opt → last array entry → first
    // entry → empty string. Empty string disables write attempts but the
    // manager still loads.
    this.#userDir = (opts && typeof opts.userDir === 'string' && opts.userDir.length > 0)
      ? opts.userDir
      : (list.length > 0 ? list[list.length - 1] : '');
    this.#tierByDir = new Map();
    if (opts && opts.tierByDir && typeof opts.tierByDir === 'object') {
      for (const [d, tier] of Object.entries(opts.tierByDir)) {
        if (typeof d === 'string' && typeof tier === 'string') {
          this.#tierByDir.set(d, tier);
        }
      }
    }
    this.#ignorePathsByDir = new Map();
    if (opts && opts.ignorePathsByDir && typeof opts.ignorePathsByDir === 'object') {
      for (const [d, ignorePaths] of Object.entries(opts.ignorePathsByDir)) {
        if (typeof d !== 'string' || !Array.isArray(ignorePaths)) continue;
        this.#ignorePathsByDir.set(d, ignorePaths.filter(p => typeof p === 'string' && p.length > 0).map(p => resolve(p)));
      }
    }
    this.#secureWorkspaceByDir = new Map();
    if (opts && opts.secureWorkspaceByDir && typeof opts.secureWorkspaceByDir === 'object') {
      for (const [d, secure] of Object.entries(opts.secureWorkspaceByDir)) {
        if (typeof d !== 'string' || typeof secure?.workspaceRoot !== 'string'
          || typeof secure?.relativeRoot !== 'string') continue;
        this.#secureWorkspaceByDir.set(d, secure);
      }
    }
  }

  /** The user-writable skills directory (save/remove target). */
  get skillsDir() {
    return this.#userDir;
  }

  /** All directories scanned, in priority order (lowest → highest). */
  get skillsDirs() {
    return [...this.#skillsDirs];
  }

  /**
   * Load all skills from all configured directories.
   *
   * Lower-priority directories load first; later (higher-priority) entries
   * with the same skill `name` overwrite earlier ones. Each loaded skill is
   * tagged with `_tier` (from the constructor's `tierByDir` map, or the dir
   * basename as fallback) so consumers can show provenance.
   *
   * @returns {{ loaded: number, errors: string[], changed: boolean }}
   */
  load() {
    const previousHash = this.#snapshotHash;
    this.#skills.clear();
    const allErrors = [];

    if (this.#skillsDirs.length === 0) {
      this.#snapshotHash = this.#computeSnapshotHash();
      return { loaded: 0, errors: [], changed: this.#snapshotHash !== previousHash };
    }

    for (const dir of this.#skillsDirs) {
      const secure = this.#secureWorkspaceByDir.get(dir);
      if (!secure && !existsSync(dir)) continue;
      const { skills, errors } = secure
        ? discoverWorkspaceSkills(secure.workspaceRoot, secure.relativeRoot)
        : discoverSkills(dir, '', { ignorePaths: this.#ignorePathsByDir.get(dir) || [] });
      const tier = this.#tierByDir.get(dir) || basename(dir);
      for (const skill of skills) {
        // Platform filtering at load time
        if (!matchesPlatform(skill.platforms)) continue;
        skill._tier = tier;
        // Later (higher-priority) tier overrides earlier entries with the
        // same name — this is the layered-load contract.
        this.#skills.set(skill.name, skill);
      }
      allErrors.push(...errors);
    }

    this.#snapshotHash = this.#computeSnapshotHash();
    return {
      loaded: this.#skills.size,
      errors: allErrors,
      changed: this.#snapshotHash !== previousHash,
    };
  }

  #computeSnapshotHash() {
    const records = [...this.#skills.values()]
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .map(skill => ({
        name: skill.name || '',
        description: skill.description || '',
        trigger: skill.trigger || '',
        mode: skill.mode || 'both',
        category: skill.category || '',
        platforms: skill.platforms || [],
        keywords: skill.keywords || [],
        content: skill.content || '',
        source: skill._source || '',
        path: skill._path || '',
        tier: skill._tier || '',
        references: skill._references || [],
        templates: skill._templates || [],
      }));
    return createHash('sha256').update(JSON.stringify(records)).digest('hex');
  }

  /** Cloneable discovery settings only; the worker never receives live skill bodies. */
  scanDescriptor() {
    return {
      dirs: this.skillsDirs,
      options: {
        userDir: this.#userDir,
        tierByDir: Object.fromEntries(this.#tierByDir),
        ignorePathsByDir: Object.fromEntries(this.#ignorePathsByDir),
        secureWorkspaceByDir: Object.fromEntries(this.#secureWorkspaceByDir),
      },
      fingerprint: this.#snapshotHash,
    };
  }

  /**
   * Get a skill by name.
   *
   * @param {string} name
   * @returns {Skill|null}
   */
  get(name) {
    return this.#skills.get(name) || null;
  }

  /**
   * Check if a skill exists.
   *
   * @param {string} name
   * @returns {boolean}
   */
  has(name) {
    return this.#skills.has(name);
  }

  /**
   * List all skills (metadata only — no content).
   * This is the "progressive disclosure" list tier.
   *
   * task-311: the legacy `mode` parameter (chat/work filter) is accepted but
   * ignored — Yeaft no longer has mode distinction, so every skill is treated
   * as universally applicable. The `mode` field on each record is still
   * surfaced for historic YAML compatibility.
   *
   * @param {string} [_mode] — deprecated, ignored
   * @returns {Array<{ name: string, description: string, trigger: string, mode: string, category?: string, platforms?: string[], keywords?: string[], source: string, tier?: string, managed: boolean, hasReferences: boolean, hasTemplates: boolean }>}
   */
  list(_mode) {
    const skills = [...this.#skills.values()];

    return skills.map(s => ({
      name: s.name,
      description: s.description || '',
      trigger: s.trigger || '',
      mode: s.mode || 'both',
      category: s.category || undefined,
      platforms: s.platforms || undefined,
      keywords: s.keywords || undefined,
      source: s._source,
      tier: s._tier || undefined,
      managed: (s._tier === 'user' || s._tier === 'project')
        && this.#nativeRootsForTier(s._tier).some(root => isRemovableNativeSkill(s._path, root)),
      hasReferences: (s._references && s._references.length > 0) || false,
      hasTemplates: (s._templates && s._templates.length > 0) || false,
    }));
  }

  #nativeRootsForTier(tier) {
    return [...this.#tierByDir.entries()]
      .filter(([, label]) => label === tier)
      .map(([dir]) => dir);
  }

  /**
   * Return every discovered Skill source, including lower-priority sources
   * shadowed by an effective user or project override. Runtime callers keep
   * using `list()`; this is strictly for management UIs that must not make a
   * removable user Skill disappear just because a project overrides its name.
   *
   * @returns {Array<{ id: string, name: string, description: string, source: string, tier?: string, managed: boolean }>}
   */
  listSources() {
    const sources = [];
    for (const dir of this.#skillsDirs) {
      const secure = this.#secureWorkspaceByDir.get(dir);
      if (!secure && !existsSync(dir)) continue;
      const { skills } = secure
        ? discoverWorkspaceSkills(secure.workspaceRoot, secure.relativeRoot)
        : discoverSkills(dir, '', { ignorePaths: this.#ignorePathsByDir.get(dir) || [] });
      const tier = this.#tierByDir.get(dir) || basename(dir);
      for (const skill of skills) {
        if (!matchesPlatform(skill.platforms)) continue;
        const path = skill._path || '';
        sources.push({
          id: `${tier}:${displaySkillPath(path)}`,
          name: skill.name,
          description: skill.description || '',
          source: skill._source,
          tier,
          managed: (tier === 'user' || tier === 'project') && isRemovableNativeSkill(path, dir),
        });
      }
    }
    return sources;
  }

  /**
   * View a skill's full content + linked files (progressive disclosure view tier).
   *
   * @param {string} name — skill name
   * @param {string} [filePath] — specific linked file to read (e.g. "references/style-guide.md")
   * @returns {{ skill: Skill, references: string[], templates: string[], linkedContent?: string } | null}
   */
  view(name, filePath) {
    const skill = this.#skills.get(name);
    if (!skill) return null;

    const result = {
      skill,
      references: skill._references || [],
      templates: skill._templates || [],
    };

    // Read a specific linked file if requested
    if (filePath && skill._source === 'directory') {
      if (skill._secureWorkspaceRoot && skill._secureRelativePath) {
        const fullPath = resolve(skill._path, filePath);
        if (!pathIsInside(fullPath, skill._path)) {
          result.linkedContent = 'Error: path traversal not allowed';
        } else {
          const relativePath = join(skill._secureRelativePath, filePath);
          const read = readSecureWorkspaceSkillFile(skill._secureWorkspaceRoot, relativePath);
          result.linkedContent = !read
            ? 'Error reading file: secure workspace read failed'
            : (read.truncated ? 'Error reading file: linked file exceeds size limit' : read.buffer.toString('utf8'));
        }
        return result;
      }
      // Security: resolve both ends to absolute paths and require fullPath to
      // sit under the skill root (separator-anchored so /foo-evil isn't seen
      // as a child of /foo). `path.join` alone collapses `..` but does not
      // detect symlink-escapes or absolute-path overrides.
      const lexicalRoot = resolve(skill._path);
      const fullPath = resolve(lexicalRoot, filePath);
      const rootPrefix = lexicalRoot + sep;
      if (fullPath !== lexicalRoot && !fullPath.startsWith(rootPrefix)) {
        result.linkedContent = 'Error: path traversal not allowed';
      } else if (existsSync(fullPath)) {
        try {
          const canonicalRoot = realpathSync(lexicalRoot);
          const canonicalPath = realpathSync(fullPath);
          const canonicalPrefix = canonicalRoot + sep;
          if (canonicalPath !== canonicalRoot && !canonicalPath.startsWith(canonicalPrefix)) {
            result.linkedContent = 'Error: linked file escapes skill root';
          } else {
            result.linkedContent = readFileSync(canonicalPath, 'utf8');
          }
        } catch (err) {
          result.linkedContent = `Error reading file: ${err.message}`;
        }
      } else {
        result.linkedContent = `File not found: ${filePath}`;
      }
    }

    return result;
  }

  /**
   * Find skills relevant to a prompt.
   * Enhanced matching: regex triggers, keyword lists, name/description match.
   *
   * task-311: the `mode` parameter is accepted but ignored (all skills are
   * considered universally applicable since mode distinction was removed).
   *
   * @param {string} prompt — user's prompt
   * @param {string} [_mode] — deprecated, ignored
   * @returns {Skill[]}
   */
  findRelevant(prompt, _mode) {
    if (!prompt) return [];

    const lowerPrompt = prompt.toLowerCase();
    const cleanPrompt = lowerPrompt.replace(/[^\w\s]/g, '');
    const promptWords = cleanPrompt.split(/\s+/).filter(w => w.length > 2);
    const allSkills = [...this.#skills.values()];

    return allSkills.filter(skill => {
      // 1. Regex or keyword trigger match
      if (skill.trigger && matchTrigger(skill.trigger, lowerPrompt, promptWords)) {
        return true;
      }

      // 2. Explicit keywords match
      if (skill.keywords && skill.keywords.length > 0 && matchKeywords(skill.keywords, lowerPrompt)) {
        return true;
      }

      // 3. Name match
      if (skill.name && skill.name.trim() && lowerPrompt.includes(skill.name.trim().toLowerCase())) {
        return true;
      }

      // 4. Description match (require meaningful alphanumeric/CJK text, never bare symbols)
      if (isMatchableDescription(skill.description) && lowerPrompt.includes(skill.description.trim().toLowerCase())) {
        return true;
      }

      return false;
    });
  }

  /**
   * Add or update a skill (single-file format).
   *
   * Always writes to the USER tier (`#userDir`) regardless of where the
   * existing skill (if any) came from. This matches Claude Code: editing a
   * bundled skill produces a user-tier override, leaving the bundled file
   * untouched. Calling `load()` after a `save()` will then surface the
   * user version (higher priority).
   *
   * @param {Skill} skill
   * @returns {string} — filename
   */
  save(skill) {
    if (!skill.name) throw new Error('Skill must have a name');
    if (!this.#userDir) {
      throw new Error('SkillManager has no writable user directory configured');
    }

    const filename = `${skill.name}.md`;
    const filePath = join(this.#userDir, filename);

    if (!existsSync(this.#userDir)) {
      mkdirSync(this.#userDir, { recursive: true });
    }

    writeFileSync(filePath, serializeSkill(skill), 'utf8');
    const userTier = this.#tierByDir.get(this.#userDir) || basename(this.#userDir);
    this.#skills.set(skill.name, {
      ...skill,
      _source: 'file',
      _path: filePath,
      _tier: userTier,
    });
    this.#snapshotHash = this.#computeSnapshotHash();

    return filename;
  }

  /**
   * Remove a skill (supports both file and directory skills).
   *
   * Only removes user-tier files. Bundled / project-tier skills are
   * read-only — attempting to remove one returns `false` and leaves the
   * file alone (the in-memory entry is also kept so a subsequent `load()`
   * still picks it up).
   *
   * @param {string} name
   * @returns {boolean}
   */
  remove(name) {
    const skill = this.#skills.get(name);
    if (!skill) return false;

    // Only allow removing files inside the user-writable directory. A
    // bundled or project-tier file would silently come back on the next
    // load() anyway; refusing here makes the failure obvious.
    if (!this.#userDir || !skill._path || !skill._path.startsWith(this.#userDir)) {
      return false;
    }

    if (skill._source === 'directory' && skill._path) {
      // For directory skills, we only delete the SKILL.md to "deactivate"
      // Full directory removal is left to the user (too dangerous to rm -rf)
      const skillMd = join(skill._path, 'SKILL.md');
      try { unlinkSync(skillMd); } catch { /* noop */ }
    } else {
      const filePath = skill._path || join(this.#userDir, `${name}.md`);
      try { unlinkSync(filePath); } catch { /* noop */ }
    }

    this.#skills.delete(name);
    this.#snapshotHash = this.#computeSnapshotHash();
    return true;
  }

  /**
   * Get the skill content formatted for system prompt injection.
   *
   * @param {string} name
   * @returns {string}
   */
  getPromptContent(name) {
    const skill = this.#skills.get(name);
    if (!skill) return '';

    return `## Skill: ${skill.name}\n\n${skill.content}`;
  }

  /**
   * Get all relevant skill contents for a prompt.
   *
   * @param {string} prompt
   * @param {string} [mode]
   * @returns {string}
   */
  getRelevantPromptContent(prompt, mode) {
    const relevant = this.findRelevant(prompt, mode);
    if (relevant.length === 0) return '';

    return relevant.map(s => this.getPromptContent(s.name)).join('\n\n');
  }

  /**
   * List unique categories across all loaded skills.
   *
   * @returns {string[]}
   */
  listCategories() {
    const categories = new Set();
    for (const skill of this.#skills.values()) {
      if (skill.category) categories.add(skill.category);
    }
    return [...categories].sort();
  }

  /** Number of loaded skills. */
  get size() {
    return this.#skills.size;
  }
}

/**
 * Create a SkillManager wired with the standard layered tier list and load it.
 *
 * Tier order (lowest → highest priority):
 *   1. bundled        — every available bundled root returned by
 *      `bundledYeaftSkillsDirs()`. External packages add skills, while the
 *      Agent package loads last so its built-in skills win bundled conflicts.
 *   2. user           — `<yeaftDir>/skills` (e.g. ~/.yeaft/skills). User edits + saves.
 *   3. project-claude — `<workDir>/.claude/skills` when a workDir is provided.
 *      Claude Code project assets, loaded so a project that integrates Claude
 *      Code works out of the box. Ranks above `user` (project-local beats
 *      user-global) but below the yeaft-native project tier.
 *   4. project-codex  — `<workDir>/.agents/skills` when a workDir is provided.
 *      Codex project assets, loaded so Codex-integrated repositories work out
 *      of the box. Same precedence band as project Claude Code assets.
 *   5. project        — `<workDir>/.yeaft/skills` when a workDir is provided.
 *      Highest priority: a yeaft-native skill pinned in the project overrides
 *      a borrowed `.claude/skills` / `.agents/skills` skill of the same name.
 *
 * `save()` / `remove()` always target the USER tier, matching Claude Code.
 *
 * @param {string} yeaftDir — Yeaft data dir (user tier root)
 * @param {string} [workDir] — optional project working directory (project tier root)
 * @returns {SkillManager}
 */
export function createSkillManager(yeaftDir, workDir, options = {}) {
  const bundledDirs = bundledYeaftSkillsDirs();
  const userDir = join(yeaftDir, 'skills');
  const projectRoots = [...new Set(String(workDir || '')
    .split(delimiter)
    .map(p => p.trim())
    .filter(Boolean))];
  const claudeProjectDirs = projectRoots.map(root => join(root, '.claude', 'skills'));
  const codexProjectDirs = projectRoots.map(root => join(root, '.agents', 'skills'));
  const projectDirs = projectRoots.map(root => join(root, '.yeaft', 'skills'));

  const dirs = [...bundledDirs, userDir, ...claudeProjectDirs, ...codexProjectDirs, ...projectDirs];
  const tierByDir = {};
  for (const dir of bundledDirs) tierByDir[dir] = 'bundled';
  tierByDir[userDir] = 'user';
  for (const dir of claudeProjectDirs) tierByDir[dir] = 'project-claude';
  for (const dir of codexProjectDirs) tierByDir[dir] = 'project-codex';
  for (const dir of projectDirs) tierByDir[dir] = 'project';

  const secureWorkspaceByDir = {};
  if (options.secureWorkspace === true && projectRoots.length === 1) {
    const workspaceRoot = projectRoots[0];
    for (const [dir, relativeRoot] of [
      [claudeProjectDirs[0], '.claude/skills'],
      [codexProjectDirs[0], '.agents/skills'],
      [projectDirs[0], '.yeaft/skills'],
    ]) {
      secureWorkspaceByDir[dir] = { workspaceRoot, relativeRoot };
    }
  }

  const manager = new SkillManager(dirs, { userDir, tierByDir, secureWorkspaceByDir });
  manager.load();
  return manager;
}

// ─── Bundled-skills resolver ──────────────────────────────

/**
 * Locate every available bundled Skill root on disk.
 *
 * The returned array is ordered from lowest to highest priority, matching the
 * `SkillManager` layered-load contract:
 *   1. ~/.claude/plugins/yeaft-skills/skills/   — alternate plugin layout
 *   2. ~/.claude/skills/yeaft-skills/skills/    — standard Claude Code layout
 *   3. $YEAFT_SKILLS_BUNDLED_DIR                 — explicit additional root
 *   4. <agent-pkg>/skills/                       — authoritative Agent built-ins
 *
 * All existing roots coexist. The Agent package is deliberately last so an
 * external package or env override cannot shadow safety-critical built-ins.
 * User and project tiers still load after these roots and retain their existing
 * higher-priority customization semantics.
 *
 * @returns {string[]}
 */
export function bundledYeaftSkillsDirs() {
  const candidates = [];
  const home = homedir();
  if (home) {
    candidates.push(join(home, '.claude', 'plugins', 'yeaft-skills', 'skills'));
    candidates.push(join(home, '.claude', 'skills', 'yeaft-skills', 'skills'));
  }

  const envOverride = process.env.YEAFT_SKILLS_BUNDLED_DIR;
  if (envOverride && typeof envOverride === 'string' && envOverride.length > 0) {
    candidates.push(envOverride);
  }

  // Bundled-with-agent root: <agent-pkg>/skills. The package root is the
  // directory containing yeaft/, so walk up from this file.
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    candidates.push(join(here, '..', 'skills'));
  } catch {
    // fileURLToPath can throw on exotic loaders — non-fatal.
  }

  const roots = [];
  for (const candidate of candidates) {
    if (!candidate || roots.includes(candidate)) continue;
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        roots.push(candidate);
      }
    } catch {
      // Permission errors etc. make this candidate unavailable.
    }
  }
  return roots;
}

/**
 * Back-compatible singular resolver with the original first-existing order.
 * New callers that load Skills must use `bundledYeaftSkillsDirs()` so all
 * roots coexist.
 *
 * @returns {string|null}
 */
export function bundledYeaftSkillsDir() {
  const roots = bundledYeaftSkillsDirs();
  const envOverride = process.env.YEAFT_SKILLS_BUNDLED_DIR;
  const home = homedir();
  const legacyOrder = [
    envOverride,
    home ? join(home, '.claude', 'skills', 'yeaft-skills', 'skills') : null,
    home ? join(home, '.claude', 'plugins', 'yeaft-skills', 'skills') : null,
  ];
  return legacyOrder.find(candidate => candidate && roots.includes(candidate))
    || roots.at(-1)
    || null;
}
