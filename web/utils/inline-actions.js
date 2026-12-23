import { zh, en } from '../i18n/inline-actions.js';

// Stable IDs are also the model-facing action identifiers. A short code is explicit only
// in the 【code: instruction】 syntax, never when it merely occurs in the manuscript.
const definitions = [
  ['polish', '', 'runse rs', 'replace', '润色措辞和句子，保留原意、事实和作者声音。', 'Polish sentences and phrasing while preserving meaning, facts, and voice.'],
  ['concise', '简', 'jingjian jj jian', 'replace', '删去冗词和重复解释，保持主要事实、限定条件、引文和原意。', 'Cut clutter and repetition; preserve the facts, qualifications, quotations, and meaning.'],
  ['expand', '扩', 'kuoxie kx kuo', 'replace', '展开尚未说清的内容，只使用已有信息和可从原文推出的细节。', 'Expand underdeveloped ideas using only existing information and details supported by the text.'],
  ['rephrase', '改', 'huanci hc hgsf gai', 'replace', '换成适合语境的近义词或表达，保留语义、语域和句法功能。', 'Find wording that fits the context without changing meaning, register, or grammatical function.'],
  ['declutter', '', 'qutaohua qth chongfu', 'replace', '删除空泛套话和重复解释，保留论点、证据和必要的过渡。', 'Remove clichés and repeated explanations while retaining claims, evidence, and necessary transitions.'],
  ['clarify', '', 'chengqing cq', 'replace', '澄清指代和含混表达；无法确定的含义不擅自补全。', 'Clarify references and ambiguous wording without guessing at uncertain meanings.'],
  ['logic', '', 'luoji lj shunli', 'replace', '理顺因果和论证顺序，不添加未经支持的前提。', 'Improve reasoning and sequencing without adding unsupported premises.'],
  ['evidence', '', 'shishi laiyuan ss ly', 'diagnose', '找出缺乏支持、需核查的事实、数字和引语，标明位置和可核查方向，不编造来源。', 'Locate unsupported facts, figures, and quotations and suggest verification steps without inventing sources.'],
  ['example', '', 'lizi lz buli', 'weave', '用现有资料补充示例；如只能给假设示例，明确标明是假设。', 'Add an example from available sources; clearly label any hypothetical example.'],
  ['scenery', '景', 'jing huanjing hj', 'weave', '补入当前视角可感知的环境与感官细节，不重复已有描写。', 'Add sensory and setting details perceptible from the current viewpoint without repeating existing description.'],
  ['inner', '心', 'xin neixin nx', 'weave', '补写指定人物此刻在想什么，只写当前视角允许且人物此刻能知道的事；不可写内心时用可观察的表现。', 'Show what the specified character thinks now, limited to what the viewpoint permits and the character currently knows; use observable behavior when inner access is not allowed.'],
  ['emotionBeat', '情', 'qing qinggan qg qingxu', 'weave', '让读者感受到指定情绪，通过场景、选择或细节暗示；不直接命名情绪，不默认写内心独白。', 'Evoke the intended emotion through scene, choice, or detail; do not name it or default to internal monologue.'],
  ['movement', '动', 'dong dongzuo dz shentai', 'weave', '补写可见的动作、停顿或神态，用具体行为传达状态，不写内心解释。', 'Add visible movement, pauses, or expressions to convey state through behavior rather than internal explanation.'],
  ['appearance', '貌', 'mao waimao wm', 'weave', '从当前视角补一处有用的外貌细节，避免堆砌形容词。', 'Add one useful physical detail from the current viewpoint without piling on adjectives.'],
  ['dialogue', '对', 'dui duibai db buxie 角色 对话', 'weave', '为说话人补写一句承接当前场面的对白。贴合人物身份和与听者的关系，不复述旁白，不替其他人接话，不重复上下文已有的提示语和引号。', 'Add a line for the speaker that fits this exchange, their role and relationship to the listener. Do not restate narration, speak for others or duplicate surrounding tags or quotation marks.'],
  ['character-voice', '', 'runse duibai duihua juese kouwen rsdb 角色 对话 人物口吻', 'replace',
    '按说话人的性格、用词习惯、身份和与听者的关系润色已有对白。保留原意、称呼、引号、叙述和其他人的台词；不新增情节或解释。没有档案时只依据原文和作者要求。',
    'Polish existing dialogue in the speaker’s own voice, diction, register and relationship to the listener. Preserve intent, forms of address, quotation marks, narration and other speakers’ lines. Add no events or commentary. Without a profile use only the text and author’s direction.'],
  ['dialogueTone', '', 'yuqi yq kouqi', 'replace', '调整对白语气，保留每句话的用意和人物关系，不新增事实。', 'Adjust the tone of dialogue without changing intent, relationships, or facts.'],
  ['subtext', '', 'qiantai ci qiantaici qtc', 'replace', '让人物的言外之意可从措辞、停顿和回应感受到，不把潜台词直接说透。', 'Convey unstated intent through wording, pauses, and replies without spelling it out.'],
  ['interest', '趣', 'qu quwei qw', 'weave', '补一处符合原文风格和语境的趣味细节，不硬塞笑话或新设定。', 'Add an engaging detail in the existing voice and context without shoehorning in jokes or new lore.'],
  ['viewpoint', '', 'shijiao sj', 'replace', '调整为指定视角；保留原有事件，删除该视角不可能获知的细节。', 'Shift to the requested viewpoint, preserving events while removing details unavailable to that viewpoint.'],
  ['fill', '补', 'bu buque bq', 'weave', '补足指定缺口，使前后能自然衔接；没有依据的细节不要编造。', 'Fill the specified gap so surrounding text connects naturally without inventing unsupported details.'],
  ['transition', '转', 'zhuan zhuanchang zc xianjie xj', 'weave', '补足过渡，让前后在时间、地点或论点上衔接；不要重述前后内容。', 'Bridge the shift in time, place, or argument without restating the surrounding text.'],
  ['continue', '续', 'xu xuxie xx', 'insert', '沿当前方向续写，从现有进展接起，在指定停止点停下；不要重述上文。', 'Continue from the current point in the requested direction and stop at the requested point without repeating previous text.'],
  ['pace', '', 'jiezou jz', 'replace', '调整句长、段落推进和停顿，改善节奏而不改变原意。', 'Adjust sentence length, progression, and pauses to improve pacing without changing meaning.'],
  ['diagnostic', '', 'zhenduan zd', 'diagnose', '找出具体位置、阅读问题和改法，判断是否值得保留；可以建议删除或不改，不生成替换正文。', 'Identify specific locations, reading problems, and possible fixes. Recommend removal or no change when appropriate; do not generate replacement prose.'],
];

export const INLINE_ACTIONS = Object.freeze(definitions.map(([id, code, pinyin, mode, zhPrompt, enPrompt]) => (
  Object.freeze({ id, code, pinyin, mode, zhPrompt, enPrompt })
)));
const byId = new Map(INLINE_ACTIONS.map(action => [action.id, action]));
const byCode = new Map(INLINE_ACTIONS.filter(action => action.code).map(action => [action.code, action]));
export const MAX_INLINE_INSTRUCTION_BYTES = 4096;

export function inlineActionLabel(action, locale) {
  return action.label || (String(locale).startsWith('zh') ? zh : en)[`creation.actions.${action.id}`];
}

const normalizeSearch = value => String(value || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[\s_\-']/gu, '');

export function inlineActionSearchRank(action, query, locale) {
  const term = normalizeSearch(query);
  if (!term) return 1;
  const keys = [action.id, action.code, inlineActionLabel(action, locale), inlineActionLabel(action, 'zh'), ...String(action.pinyin || '').split(' ')].map(normalizeSearch);
  return keys.includes(term) ? 2 : keys.some(key => key.includes(term)) ? 1 : 0;
}

const categoryActions = {
  article: ['clarify', 'logic', 'evidence'], office_doc: ['clarify', 'logic', 'declutter'],
  deck: ['declutter', 'clarify', 'logic'], sheet: ['clarify', 'logic', 'evidence'],
  media: ['pace', 'rephrase', 'clarify'], design: ['clarify', 'logic', 'example'], study: ['clarify', 'example', 'logic'],
};

export const inlineModes = cursor => cursor ? ['insert', 'diagnose'] : ['replace', 'weave', 'diagnose'];

export function resolveInlineMode(action, cursor, requested) {
  const modes = inlineModes(cursor);
  // Diagnostic presets never become a write request via a persisted scope preference.
  if (action?.mode === 'diagnose') return 'diagnose';
  if (modes.includes(requested)) return requested;
  return modes.includes(action?.mode) ? action.mode : modes[0];
}

export function recommendedInlineActions({ selection = '', cursor, category, fiction = false } = {}) {
  const text = selection.trim();
  if (cursor) return ['continue', 'transition', 'fill', fiction ? 'scenery' : 'example', 'diagnostic'];
  if (text.includes('\n') || text.length > 240) return ['concise', 'pace', 'transition', 'diagnostic', 'declutter'];
  if (fiction && /^(?:[「『“"].+[」』”"]|[^：:\n]{1,16}[：:].+[。！？!?])$/u.test(text)) {
    return ['dialogueTone', 'subtext', 'dialogue', 'movement', 'concise'];
  }
  if (/^(?:\p{Script=Han}{1,8}|[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*)$/u.test(text)) {
    return ['rephrase', 'polish', 'clarify', 'concise', 'diagnostic'];
  }
  const topical = fiction ? ['pace', 'dialogue', 'movement'] : (Object.hasOwn(categoryActions, category) ? categoryActions[category] : ['clarify', 'declutter']);
  return ['concise', 'polish', 'expand', ...topical.slice(0, 1), 'diagnostic'];
}

const scopePrompt = {
  replace: ['仅替换选区；不要修改选区外文字。', 'Replace only the selection; leave all text outside it untouched.'],
  insert: ['只生成插入光标处的新文字；不要改动已有文字。', 'Write only new text for the insertion point; leave all existing text untouched.'],
  weave: ['把补充内容穿插到选区内；原文的每个字符和顺序必须保留，不得替换或删除。', 'Weave additions into the selection; preserve every original character and its order without replacement or deletion.'],
  diagnose: ['只读诊断；指出具体位置、问题及改法，不改原文，也不生成替换正文。', 'Diagnose without editing; identify locations, issues, and possible improvements, but do not generate replacement prose.'],
};
const voicePrompt = {
  contextual: ['结合前后文、人物档案、对话对象和当下情绪，自行选择口语程度、节奏与潜台词。不要解释选择，不补造人物背景。', 'Choose register, rhythm and subtext from the surrounding exchange, approved profile, listener and present emotion. Do not explain your choice or invent backstory.'],
  spoken: ['让台词读起来像自然交谈，去掉书面腔。', 'Make the lines sound spoken, not written.'],
  distinctive: ['突出人物独有的句式、节奏和用词，不堆砌口头禅。', 'Bring out distinctive rhythm and diction without overusing catchphrases.'],
  subtle: ['让潜台词从措辞和停顿中透出，不直接点破情绪。', 'Suggest subtext through phrasing and pauses rather than naming emotions.'],
};
const strengthPrompt = {
  proof: ['力度：只修拼写、标点、语法等明显错误，不换措辞。', 'Strength: only fix clear spelling, punctuation, or grammar errors; do not rephrase.'],
  light: ['力度：轻改，只做实现目标所需的最小修改。', 'Strength: make the smallest edits needed to satisfy the request.'],
  rewrite: ['力度：可重写措辞与结构，但必须遵守操作范围和保留必要事实。', 'Strength: rework wording and structure within scope while retaining necessary facts.'],
};
const lengthPrompt = {
  sentence: ['篇幅：新增或替换内容仅一句。', 'Length: one sentence of added or replacement text.'],
  short: ['篇幅：保持简短，不为凑字数而展开。', 'Length: keep it brief; do not pad.'],
};

export function validInlineWordCount(min, max) {
  return Number.isSafeInteger(max) && max > 0 && max <= 100000
    && (min == null || (Number.isSafeInteger(min) && min > 0 && min <= max));
}

/** Build the shared mouse / keyboard / marker payload; the caller owns anchoring and execution. */
export function buildInlineAction(action, {
  locale = 'zh-CN', mode = action.mode, intent = '', options = {}, queue = false, refIds = [], fiction = false,
} = {}) {
  if (!Object.hasOwn(scopePrompt, mode)) return null;
  const isZh = locale.startsWith('zh');
  const lang = isZh ? 0 : 1;
  const instruction = [action.instruction || (isZh ? action.zhPrompt : action.enPrompt)];
  if (isVoiceAction(action.id)) {
    if (options.speaker?.trim()) instruction.push((isZh ? '说话人: ' : 'Speaker: ') + options.speaker.trim());
    if (Object.hasOwn(voicePrompt, options.voice)) instruction.push(voicePrompt[options.voice][lang]);
  }
  if (intent.trim()) instruction.push(`${isZh ? '具体要求：' : 'Specific request: '}${intent.trim()}`);
  for (const [field, label] of [['object', ['对象', 'Subject']], ['emotion', ['情绪', 'Emotion']], ['tone', ['语气', 'Tone']], ['stop', ['停止点', 'Stopping point']]]) {
    if (typeof options[field] === 'string' && options[field].trim()) instruction.push(`${label[lang]}: ${options[field].trim()}`);
  }
  if (mode !== 'diagnose') {
    if (Object.hasOwn(strengthPrompt, options.strength)) instruction.push(strengthPrompt[options.strength][lang]);
    if (Object.hasOwn(lengthPrompt, options.length)) instruction.push(lengthPrompt[options.length][lang]);
    if (options.length === 'count') {
      if (!validInlineWordCount(options.min, options.max)) return null;
      const count = options.min ? `${options.min}–${options.max}` : `${options.max}`;
      instruction.push(isZh ? `篇幅：${options.min ? '目标' : '最多'} ${count} 字，不为凑字数添加无关内容。`
        : `Length: ${options.min ? 'target' : 'at most'} ${count} words; do not pad.`);
    }
  }
  instruction.push(!fiction
    ? (isZh ? '不编造事实、来源、引语或人物内心；缺少依据时指出不确定性。' : 'Do not fabricate facts, sources, quotes, or private thoughts; mark uncertainty when evidence is missing.')
    : (isZh ? '遵守当下视角、人物所知和时间线，不泄露未到揭晓时点的信息。' : 'Respect viewpoint, character knowledge, and timeline; do not reveal information prematurely.'));
  instruction.push(scopePrompt[mode][lang]);
  const text = instruction.filter(Boolean).join('\n');
  if (new TextEncoder().encode(text).byteLength > MAX_INLINE_INSTRUCTION_BYTES) return null;
  return { action: action.label || action.id, instruction: text, mode, queue, ...(refIds.length ? { refIds: [...new Set(refIds)] } : {}) };
}

/**
 * Match a single complete, standalone short-code token, not arbitrary prose or slash commands.
 * Invoke only for an explicitly committed candidate, never to strip matching prose on load.
 */
export function parseInlineMarker(text, { atCaret = false } = {}) {
  if (typeof text !== 'string' || /[\r\n\u2028\u2029]/u.test(text)) return null;
  const match = /^【([^【】：:])[:：]([^【】]+)】$/u.exec(text);
  const action = match && byCode.get(match[1]);
  if (!action || !match[2].trim()) return null;
  const fiction = ['scenery', 'inner', 'emotionBeat', 'movement', 'appearance', 'dialogue', 'interest'].includes(action.id);
  return buildInlineAction(action, { intent: match[2], queue: true, fiction,
    mode: atCaret && action.mode === 'weave' ? 'insert' : action.mode });
}

export const isVoiceAction = action => action === 'character-voice' || action === 'dialogue';

// A manual reference list replaces automatic recall. Make the speaker an
// explicit, removable entry too, including when correcting a queued task.
export function setWritingTarget(task, id) {
  if (isVoiceAction(task.action) && Array.isArray(task.refIds)) {
    const others = task.refIds.filter(ref => ref !== task.targetId);
    task.refIds = id ? [...new Set([id, ...others])] : others;
  }
  task.targetId = id;
}

export function inlineActionById(id) {
  return byId.get(id) || null;
}
