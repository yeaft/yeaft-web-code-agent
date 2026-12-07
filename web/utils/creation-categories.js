/**
 * Creation Categories Registry, Workflow Statuses, Quick-Edit Presets,
 * Review Lenses, and Inline Diff Utility.
 *
 * Pure browser ES module — no Node-only APIs or external dependencies.
 */

export const CREATION_CATEGORIES = Object.freeze([
  Object.freeze({
    id: 'article',
    defaultKind: 'book',
    swatchClass: 'is-book',
    labelKey: 'creation.category.article',
    descKey: 'creation.category.articleDesc',
  }),
  Object.freeze({
    id: 'book',
    defaultKind: 'book',
    swatchClass: 'is-book',
    labelKey: 'creation.category.book',
    descKey: 'creation.category.bookDesc',
  }),
  Object.freeze({
    id: 'office_doc',
    defaultKind: 'book',
    swatchClass: 'is-deck',
    labelKey: 'creation.category.office_doc',
    descKey: 'creation.category.office_docDesc',
  }),
  Object.freeze({
    id: 'deck',
    defaultKind: 'deck',
    swatchClass: 'is-deck',
    labelKey: 'creation.category.deck',
    descKey: 'creation.category.deckDesc',
  }),
  Object.freeze({
    id: 'sheet',
    defaultKind: 'book',
    swatchClass: 'is-gallery',
    labelKey: 'creation.category.sheet',
    descKey: 'creation.category.sheetDesc',
  }),
  Object.freeze({
    id: 'media',
    defaultKind: 'video',
    swatchClass: 'is-video',
    labelKey: 'creation.category.media',
    descKey: 'creation.category.mediaDesc',
  }),
  Object.freeze({
    id: 'design',
    defaultKind: 'book',
    swatchClass: 'is-design',
    labelKey: 'creation.category.design',
    descKey: 'creation.category.designDesc',
  }),
  Object.freeze({
    id: 'study',
    defaultKind: 'book',
    swatchClass: 'is-study',
    labelKey: 'creation.category.study',
    descKey: 'creation.category.studyDesc',
  }),
]);

export const DOC_WORKFLOW_STATUSES = Object.freeze(['draft', 'review', 'final']);

const CATEGORY_MAP = new Map(CREATION_CATEGORIES.map((c) => [c.id, c]));

const COMMON_QUICK_EDIT_PRESETS = Object.freeze(['natural_voice', 'strengthen_logic', 'focus_key_points']);
const QUICK_EDIT_PRESETS = Object.freeze({
  article: Object.freeze(['polish', 'concise', 'expand', 'clarify', 'hook', 'proofread']),
  book: Object.freeze(['polish', 'vivid', 'pace', 'concise', 'expand', 'dialogue', 'proofread']),
  office_doc: Object.freeze(['concise', 'formal', 'bullets', 'clarify', 'polish', 'proofread']),
  deck: Object.freeze(['punchy', 'bullets', 'concise', 'clarify', 'proofread']),
  sheet: Object.freeze(['clarify', 'concise', 'bullets', 'formal', 'proofread']),
  media: Object.freeze(['hook', 'spoken', 'pace', 'concise', 'vivid', 'proofread']),
  design: Object.freeze(['spec_detail', 'concise', 'bullets', 'clarify', 'add_example', 'proofread']),
  study: Object.freeze(['explain_simply', 'add_example', 'add_quiz', 'clarify', 'concise', 'proofread']),
});

const REVIEW_LENSES = Object.freeze({
  book: Object.freeze(['logic_continuity', 'prose_craft', 'pacing_engagement']),
  article: Object.freeze(['chief_editor', 'fact_argument', 'reader_hook']),
  office_doc: Object.freeze(['executive_decision', 'consistency_clarity', 'risk_execution']),
  deck: Object.freeze(['storyline', 'slide_density', 'tough_qa']),
  sheet: Object.freeze(['formula_metric', 'anomaly_boundary', 'conclusion_alignment']),
  media: Object.freeze(['opening_retention', 'audiovisual_storyboard', 'platform_compliance']),
  design: Object.freeze(['ux_clarity', 'design_constraints', 'design_feasibility']),
  study: Object.freeze(['pedagogy_structure', 'depth_accuracy', 'examples_qa']),
});

export const DEFAULT_STUDY_OPTIONS = Object.freeze({
  deepResearch: true,
  framework: true,
  examples: true,
  qa: true,
});

export const STUDY_ASSISTANT_ACTIONS = Object.freeze([
  Object.freeze({ id: 'deep_research', qaPreset: 'study_deep_research', labelKey: 'creation.study.action.deepResearch', descKey: 'creation.study.action.deepResearchDesc' }),
  Object.freeze({ id: 'framework', qaPreset: 'study_framework', labelKey: 'creation.study.action.framework', descKey: 'creation.study.action.frameworkDesc' }),
  Object.freeze({ id: 'examples', qaPreset: 'study_examples', labelKey: 'creation.study.action.examples', descKey: 'creation.study.action.examplesDesc' }),
  Object.freeze({ id: 'qa', qaPreset: 'study_qa', labelKey: 'creation.study.action.qa', descKey: 'creation.study.action.qaDesc' }),
]);

export const READING_QA_ACTIONS = Object.freeze([
  Object.freeze({ id: 'explain', labelKey: 'creation.readingQa.explain' }),
  Object.freeze({ id: 'example', labelKey: 'creation.readingQa.example' }),
  Object.freeze({ id: 'details', labelKey: 'creation.readingQa.details' }),
  Object.freeze({ id: 'quiz', labelKey: 'creation.readingQa.quiz' }),
]);

/**
 * Build a structured initial prompt for a `study` Creation so the AI researches
 * deeply, digests uploaded reference sources, and generates a complete learning
 * framework, chapters with details, worked examples, and Q&A practice materials.
 *
 * @param {{
 *   title?: string,
 *   userPrompt?: string,
 *   fileNames?: string[],
 *   options?: { deepResearch?: boolean, framework?: boolean, examples?: boolean, qa?: boolean },
 *   locale?: string,
 * }} [params]
 * @returns {string}
 */
function formatSourceFolderRef(entry) {
  const clean = String(entry || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  return clean.startsWith('sources/') ? `${clean}/` : `sources/${clean}/`;
}

export function buildStudyCreationPrompt({
  title = '',
  userPrompt = '',
  fileNames = [],
  sourceFolders = [],
  options = DEFAULT_STUDY_OPTIONS,
  locale = 'zh-CN',
} = {}) {
  const opts = {
    deepResearch: options?.deepResearch !== false,
    framework: options?.framework !== false,
    examples: options?.examples !== false,
    qa: options?.qa !== false,
  };
  const trimmedTitle = String(title || '').trim();
  const trimmedPrompt = String(userPrompt || '').trim();
  const files = Array.isArray(fileNames)
    ? fileNames.map((n) => String(n || '').trim()).filter(Boolean)
    : [];
  const folders = Array.isArray(sourceFolders)
    ? sourceFolders.map(formatSourceFolderRef).filter(Boolean)
    : [];
  const hasAnyOption = opts.deepResearch || opts.framework || opts.examples || opts.qa;
  if (!hasAnyOption) return appendImportedSourcesToPrompt(trimmedPrompt, { sourceFolders: folders, locale });

  const isZh = String(locale || '').toLowerCase().startsWith('zh');
  if (isZh) {
    const lines = [];
    lines.push(`请为「${trimmedTitle || '本学习专题'}」在当前创作目录中构建系统、深入的学习资料体系。`);
    if (trimmedPrompt) {
      lines.push('');
      lines.push('【学习目标与要求】');
      lines.push(trimmedPrompt);
    }
    if (files.length > 0 || folders.length > 0) {
      const parts = [];
      if (files.length > 0) parts.push(`已上传文件：${files.join('、')}`);
      if (folders.length > 0) parts.push(`已导入资料目录：${folders.join('、')}`);
      lines.push('');
      lines.push(`【参考素材（位于工作区 sources/）】请先完整阅读并提炼工作区 sources/ 中的参考资料（${parts.join('；')}），将其中核心概念、数据与脉络融入学习资料，并标明关键来源。`);
    }
    lines.push('');
    lines.push('【产出要求】');
    if (opts.deepResearch) {
      lines.push('- 深入检索与交叉验证：结合已上传素材，主动进行深入搜索与调研，补充最新权威概念、底层原理、关键对比与常见误区。');
    }
    if (opts.framework) {
      lines.push('- 完整学习框架与分章详讲：先生成总览文档（如 `00-学习框架与路线.md`），梳理前置知识、学习路径、知识图谱与章节规划；再按章节创建独立 Markdown 文档（如 `01-xxx.md`），展开核心原理、关键细节、边界条件与章节小结。');
    }
    if (opts.examples) {
      lines.push('- 实战样例与拆解：为每个核心知识点配套具体、可复现的样例（代码、案例或步骤拆解）以及正反例对比，帮助从理解走向实战。');
    }
    if (opts.qa) {
      lines.push('- 题目问答与自测：在章节末尾或独立练习文档（如 `练习与问答.md`）中提供分层练习题（概念理解、场景应用、深度思考），附完整参考答案与解析，并在完成后支持随时展开交互式问答辅导。');
    }
    return lines.join('\n');
  }

  const lines = [];
  lines.push(`Please build a comprehensive, well-structured set of study materials for "${trimmedTitle || 'this study topic'}" in the current Creation workspace.`);
  if (trimmedPrompt) {
    lines.push('');
    lines.push('Learning Goal & Requirements:');
    lines.push(trimmedPrompt);
  }
  if (files.length > 0 || folders.length > 0) {
    const parts = [];
    if (files.length > 0) parts.push(`uploaded files: ${files.join(', ')}`);
    if (folders.length > 0) parts.push(`imported folders: ${folders.join(', ')}`);
    lines.push('');
    lines.push(`Reference Materials (in workspace sources/): First read and synthesize the reference materials under sources/ (${parts.join('; ')}), weaving their key concepts and context into the study guide.`);
  }
  lines.push('');
  lines.push('Deliverables:');
  if (opts.deepResearch) {
    lines.push('- Deep Research & Verification: Combine the uploaded sources with thorough web/reference research to fill gaps with authoritative explanations, trade-offs, and common pitfalls.');
  }
  if (opts.framework) {
    lines.push('- Learning Framework & Detailed Chapters: Start with an overview file (e.g. `00-learning-framework.md`) mapping prerequisites, roadmap, and chapter structure; then write detailed chapter Markdown files (`01-xxx.md`, etc.) covering principles, nuances, and takeaways.');
  }
  if (opts.examples) {
    lines.push('- Worked Examples: Include concrete, self-contained examples, step-by-step walkthroughs, and compare-and-contrast cases for every core concept.');
  }
  if (opts.qa) {
    lines.push('- Practice Questions & Q&A: Add tiered self-check questions (recall, applied, open-ended) with clear answers and explanations in each chapter or a dedicated `qa-practice.md`, and be ready for interactive Q&A follow-ups.');
  }
  return lines.join('\n');
}

/**
 * Append imported `sources/` folder context to a non-study initial prompt when
 * local source folders were imported during creation.
 *
 * @param {string} userPrompt
 * @param {{ sourceFolders?: string[], locale?: string }} [params]
 * @returns {string}
 */
export function appendImportedSourcesToPrompt(userPrompt = '', { sourceFolders = [], locale = 'zh-CN' } = {}) {
  const trimmed = String(userPrompt || '').trim();
  const folders = Array.isArray(sourceFolders)
    ? sourceFolders.map(formatSourceFolderRef).filter(Boolean)
    : [];
  if (!trimmed || folders.length === 0) return trimmed;
  const isZh = String(locale || '').toLowerCase().startsWith('zh');
  const list = folders.join(isZh ? '、' : ', ');
  return isZh
    ? `${trimmed}\n\n【参考资料（位于工作区 sources/）】已导入本机资料目录：${list}，请先查阅并结合这些资料开展创作。`
    : `${trimmed}\n\nReference Materials (in workspace sources/): Imported local folders (${list}). Please review and incorporate them.`;
}

/**
 * Build an on-demand AI study prompt from the Creation Workbench document canvas.
 * @param {{ action: string, fileName?: string, title?: string, locale?: string }} params
 * @returns {string}
 */
export function buildStudyActionPrompt({ action, fileName = '', title = '', locale = 'zh-CN' } = {}) {
  const isZh = String(locale || '').toLowerCase().startsWith('zh');
  const target = fileName || title || (isZh ? '当前学习文档' : 'the current study document');
  if (isZh) {
    switch (action) {
      case 'deep_research':
        return `请基于「${target}」和工作区中的参考素材，进行深入检索与资料核查，补充遗漏的底层原理、权威观点、关键数据与常见误区，并直接更新或生成补充章节。`;
      case 'framework':
        return `请基于「${target}」与当前学习目录，梳理完整的学习框架、前置知识依赖、学习路线图以及各章节的细化提纲与核心知识点清单。`;
      case 'examples':
        return `请为「${target}」中的核心概念补充具体、可复现的实战样例、逐步拆解以及典型正反例对比，帮助更快掌握并应用。`;
      case 'qa':
        return `请基于「${target}」生成分层自测练习题与问答（包含基础概念、实战应用和进阶思考题），并附详细的参考答案与解题思路。`;
      default:
        return `请围绕「${target}」提供深入的学习讲解、样例和问答辅导。`;
    }
  }
  switch (action) {
    case 'deep_research':
      return `Using "${target}" and the workspace sources, run deep research to fill in missing fundamentals, authoritative details, trade-offs, and common pitfalls, then update or add supporting sections.`;
    case 'framework':
      return `Based on "${target}" and the current study workspace, organize a complete learning framework with prerequisites, study roadmap, and detailed chapter outlines.`;
    case 'examples':
      return `Add concrete, self-contained worked examples, step-by-step walkthroughs, and contrast cases for the core concepts in "${target}".`;
    case 'qa':
      return `Create tiered self-check practice questions and Q&A (foundational, applied, and deep-dive) based on "${target}", complete with detailed answers and explanations.`;
    default:
      return `Help me study "${target}" with deeper explanations, examples, and Q&A.`;
  }
}

/**
 * Return the legacy `kind` ('book' | 'deck' | 'video') corresponding to a category id.
 * @param {string} categoryId
 * @returns {'book' | 'deck' | 'video'}
 */
export function defaultKindForCategory(categoryId) {
  const entry = CATEGORY_MAP.get(String(categoryId || '').trim());
  return entry ? entry.defaultKind : 'book';
}

/**
 * Infer a default Creation category id from a legacy `kind` value.
 * @param {string} kind
 * @returns {string}
 */
export function inferCategoryFromKind(kind) {
  const k = String(kind || '').trim().toLowerCase();
  if (k === 'deck') return 'deck';
  if (k === 'gallery' || k === 'video') return 'media';
  return 'book';
}

/**
 * Resolve a valid category id from a Creation object, falling back to `kind`.
 * @param {object|null|undefined} creation
 * @returns {string}
 */
export function resolveCreationCategory(creation) {
  const raw = String(creation?.category || '').trim();
  if (raw && CATEGORY_MAP.has(raw)) return raw;
  return inferCategoryFromKind(creation?.kind);
}

/**
 * Return common and category-specific inline quick-edit presets.
 * @param {string} categoryId
 * @returns {Array<{ id: string, labelKey: string }>}
 */
export function quickEditPresetsForCategory(categoryId) {
  const key = CATEGORY_MAP.has(categoryId) ? categoryId : 'book';
  const ids = QUICK_EDIT_PRESETS[key] || QUICK_EDIT_PRESETS.book;
  return [...COMMON_QUICK_EDIT_PRESETS, ...ids].map((id) => ({
    id,
    labelKey: `creation.inlineEdit.${id}`,
  }));
}

/**
 * Return the 3 category-specific review lenses (all default-selected).
 * @param {string} categoryId
 * @returns {Array<{ id: string, labelKey: string, descKey: string, defaultSelected: boolean }>}
 */
export function reviewLensesForCategory(categoryId) {
  const key = CATEGORY_MAP.has(categoryId) ? categoryId : 'book';
  const ids = REVIEW_LENSES[key] || REVIEW_LENSES.book;
  return ids.map((id) => ({
    id,
    labelKey: `creation.review.lens.${id}`,
    descKey: `creation.review.lens.${id}Desc`,
    defaultSelected: true,
  }));
}

// Tokenize into CJK single characters, Latin/alphanumeric words, newlines, whitespace runs, or any single code unit fallback.
const INLINE_TOKEN_RE = /(\r?\n|[ \t]+|[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef]|[A-Za-z0-9_'-]+|[\s\S])/g;
const MAX_LCS_CELLS = 160000;

function tokenizeInline(text) {
  if (!text) return [];
  return text.match(INLINE_TOKEN_RE) || [];
}

function mergeHunks(ops) {
  const merged = [];
  for (const op of ops) {
    if (!op.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.type === op.type) {
      prev.text += op.text;
    } else {
      merged.push({ type: op.type, text: op.text });
    }
  }
  return merged;
}

function computeLcsOps(a, b) {
  const m = a.length;
  const n = b.length;
  const width = n + 1;
  const dp = new Uint32Array((m + 1) * width);

  for (let i = m - 1; i >= 0; i -= 1) {
    const row = i * width;
    const nextRow = (i + 1) * width;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ type: 'equal', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
      ops.push({ type: 'del', text: a[i] });
      i += 1;
    } else {
      ops.push({ type: 'add', text: b[j] });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: 'del', text: a[i] });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: 'add', text: b[j] });
    j += 1;
  }
  return ops;
}

function splitLinesPreserve(text) {
  if (!text) return [];
  return text.match(/[^\n]*\n|[^\n]+/g) || [];
}

function diffSlices(a, b) {
  // Trim common prefix & suffix first for speed and determinism.
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start += 1;

  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const ops = [];
  if (start > 0) {
    ops.push({ type: 'equal', text: a.slice(0, start).join('') });
  }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length === 0 && midB.length > 0) {
    ops.push({ type: 'add', text: midB.join('') });
  } else if (midB.length === 0 && midA.length > 0) {
    ops.push({ type: 'del', text: midA.join('') });
  } else if (midA.length > 0 && midB.length > 0) {
    if (midA.length * midB.length <= MAX_LCS_CELLS) {
      ops.push(...computeLcsOps(midA, midB));
    } else {
      // Fallback for huge diffs: whole-block del + add so UI never freezes.
      ops.push({ type: 'del', text: midA.join('') });
      ops.push({ type: 'add', text: midB.join('') });
    }
  }

  if (endA < a.length) {
    ops.push({ type: 'equal', text: a.slice(endA).join('') });
  }

  return mergeHunks(ops);
}

/**
 * Compute a fast, deterministic inline diff between `original` and `revised`.
 * Tokenizes CJK chars, Latin words, whitespace, and newlines; falls back to
 * line-level diff when token count would exceed the safe LCS table ceiling.
 *
 * @param {string} original
 * @param {string} revised
 * @returns {Array<{ type: 'equal' | 'del' | 'add', text: string }>}
 */
export function computeInlineDiff(original, revised) {
  const aStr = String(original ?? '');
  const bStr = String(revised ?? '');
  if (aStr === bStr) {
    return aStr ? [{ type: 'equal', text: aStr }] : [];
  }
  if (!aStr) return [{ type: 'add', text: bStr }];
  if (!bStr) return [{ type: 'del', text: aStr }];

  const tokensA = tokenizeInline(aStr);
  const tokensB = tokenizeInline(bStr);

  // Trim common prefix/suffix count to check actual LCS table size.
  let start = 0;
  const minLen = Math.min(tokensA.length, tokensB.length);
  while (start < minLen && tokensA[start] === tokensB[start]) start += 1;
  let endA = tokensA.length;
  let endB = tokensB.length;
  while (endA > start && endB > start && tokensA[endA - 1] === tokensB[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  if ((endA - start) * (endB - start) <= MAX_LCS_CELLS) {
    return diffSlices(tokensA, tokensB);
  }

  // Huge input fallback: line-level diff.
  return diffSlices(splitLinesPreserve(aStr), splitLinesPreserve(bStr));
}
