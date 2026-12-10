/**
 * skill.js — Skill invocation tool (progressive disclosure)
 *
 * Actions:
 *   list   → metadata only (name, description, category, source)
 *   view   → full skill content + linked files listing
 *   search → find relevant skills for a query
 *   load   → alias for view (backward compat)
 *
 * Directory-based skills (SKILL.md + references/ + templates/) support
 * reading linked files via the view action's filePath parameter.
 *
 * Reference: yeaft-yeaft-design.md §8
 */

import { defineTool } from './types.js';

const MAX_NAME_SUGGESTIONS = 5;
const normalizeName = name => name.toLowerCase().replace(/[\s._-]+/g, '');

// The strings differ at the first mismatch. Check one insertion, deletion,
// substitution or adjacent transposition without fuzzy-matching whole prompts.
function isOneTypo(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length < b.length) return a.slice(i) === b.slice(i + 1);
  if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
  return a.slice(i + 1) === b.slice(i + 1)
    || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

function suggestNames(skillManager, requestedName) {
  if (typeof requestedName !== 'string') return [];
  const query = normalizeName(requestedName);
  if (!query) return [];
  // list() is the effective catalog, after precedence and platform filtering.
  const matches = [];
  for (const { name } of skillManager.list()) {
    const candidate = normalizeName(name);
    if (candidate === query) matches.push({ name, rank: 0 });
    else if (query.length >= 3 && candidate.startsWith(query)) matches.push({ name, rank: 1 });
    else if (query.length >= 5 && isOneTypo(query, candidate)) matches.push({ name, rank: 2 });
    else if (query.length >= 3 && candidate.includes(query)) matches.push({ name, rank: 3 });
  }
  return matches
    .sort((a, b) => a.rank - b.rank || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, MAX_NAME_SUGGESTIONS)
    .map(({ name }) => name);
}

export default defineTool({
  name: 'Skill',
  description: {
    en: `Load and query skills from the Yeaft skill library.

Skills are specialized behaviors or workflows in ~/.yeaft/skills/.
Two formats supported:
- Single file: skills/my-skill.md
- Directory: skills/my-skill/SKILL.md + references/ + templates/

Actions:
- "list" — list all skills (metadata only: name, description, category)
- "view" — view a skill's full content. For directory skills, also lists linked files. Pass filePath to read a specific reference/template.
- "search" — find relevant skills for a query string
- "load" — alias for "view" (backward compatible)`,
    zh: `从 Yeaft 技能库加载和查询技能。

技能是 ~/.yeaft/skills/ 中的专业化行为或工作流。支持两种格式：
- 单文件：skills/my-skill.md
- 目录：skills/my-skill/SKILL.md + references/ + templates/

操作：
- "list" — 列出所有技能（仅元数据：名称、描述、分类）
- "view" — 查看技能的完整内容。对目录型技能同时列出关联文件。传 filePath 可读取特定引用/模板。
- "search" — 为查询字符串查找相关技能
- "load" — "view" 的别名（向后兼容）`
  },
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'view', 'load', 'search'],
        description: {
          en: '"list" lists all skills, "view"/"load" loads a specific skill, "search" finds relevant skills',
          zh: '"list" 列出所有 skill，"view"/"load" 加载特定 skill，"search" 查找相关 skill',
        },
      },
      name: {
        type: 'string',
        description: {
          en: 'Exact catalog skill name (for "view"/"load" action)',
          zh: '技能目录中的准确名称（用于 "view"/"load" 动作）',
        },
      },
      query: {
        type: 'string',
        description: {
          en: 'Search query (for "search" action)',
          zh: '搜索查询（用于 "search" 动作）',
        },
      },
      filePath: {
        type: 'string',
        description: {
          en: 'Read a linked file from a directory skill (e.g. "references/style-guide.md")',
          zh: '读取目录式 skill 的关联文件（如 "references/style-guide.md"）',
        },
      },
      category: {
        type: 'string',
        description: {
          en: 'Filter by category (for "list" action)',
          zh: '按分类过滤（用于 "list" 动作）',
        },
      },
    },
    required: ['action'],
  },
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  duplicateCallPolicy: () => 'suppress',
  async execute(input, ctx) {
    const skillManager = ctx?.skillManager;

    if (!skillManager) {
      return JSON.stringify({
        error: 'Skill system not initialized. Skills directory: ~/.yeaft/skills/',
      });
    }

    switch (input.action) {
      case 'list': {
        let skills = skillManager.list();
        if (skills.length === 0) {
          return JSON.stringify({
            skills: [],
            categories: [],
            message: 'No skills found. Add .md files or directories with SKILL.md to ~/.yeaft/skills/',
          });
        }
        // Filter by category if specified
        if (input.category) {
          skills = skills.filter(s => s.category === input.category || (s.category && s.category.startsWith(input.category + '/')));
        }
        return JSON.stringify({
          skills,
          categories: skillManager.listCategories(),
          totalCount: skills.length,
        }, null, 2);
      }

      case 'view':
      case 'load': {
        if (!input.name) {
          return JSON.stringify({ error: 'Skill name is required for "view" action' });
        }
        const result = skillManager.view(input.name, input.filePath);
        if (!result) {
          const suggestions = suggestNames(skillManager, input.name);
          return JSON.stringify({
            error: `Skill "${input.name}" not found`,
            suggestions,
            next_steps: suggestions.length
              ? 'If a suggestion matches your intent, retry with that exact name. Otherwise use Skill search with task keywords or list by category.'
              : 'Use Skill search with task keywords or list by category to discover the exact name.',
          });
        }

        // If reading a specific linked file, return just that content
        if (input.filePath && result.linkedContent !== undefined) {
          return result.linkedContent;
        }

        // Return full skill content + linked file listing
        const output = {
          name: result.skill.name,
          description: result.skill.description || '',
          mode: result.skill.mode,
          category: result.skill.category || null,
          source: result.skill._source,
          content: result.skill.content,
        };

        if (result.references.length > 0) {
          output.references = result.references;
        }
        if (result.templates.length > 0) {
          output.templates = result.templates;
        }

        return JSON.stringify(output, null, 2);
      }

      case 'search': {
        if (!input.query) {
          return JSON.stringify({ error: 'Query is required for "search" action' });
        }
        const results = skillManager.findRelevant(input.query);
        return JSON.stringify({
          results: results.map(s => ({
            name: s.name,
            description: s.description || '',
            trigger: s.trigger || '',
            category: s.category || null,
            source: s._source,
          })),
          totalResults: results.length,
        }, null, 2);
      }

      default:
        return JSON.stringify({ error: `Unknown action: ${input.action}. Use "list", "view", or "search".` });
    }
  },
});
