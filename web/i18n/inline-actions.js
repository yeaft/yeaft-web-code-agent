function messages(strings, labels) {
  return Object.fromEntries(Object.entries({ ...strings, ...labels }).map(([key, value]) => [`creation.actions.${key}`, value]));
}

export const zh = messages({
  toolbar: '行内动作', more: '更多', intent: '自由输入', repeat: '重复上次动作',
  search: '搜索动作（中文、拼音或短码）', searchKeys: '↑↓ 移动 · Enter 设置 · Shift+Enter 加入待办', noResults: '当前范围没有匹配的动作', recent: '最近使用',
  pin: '固定到工具栏', unpin: '取消固定', pinsFull: '最多固定 4 项',
  options: '运行选项', custom: '自定义动作', editCustom: '编辑自定义动作',
  name: '动作名称', instruction: '告诉 AI 怎么改（例如：让读者感觉到她舍不得，但不要写出“舍不得”）',
  save: '保存动作', cancel: '取消', remove: '删除动作', run: '立即生成', queue: '加入待办',
  mode: '范围', auto: '按动作默认', replace: '仅替换选区', insert: '在光标处插入',
  weave: '保留原文，只穿插补充', diagnose: '只读诊断',
  weaveBadge: '穿插', diagnoseBadge: '只读',
  strength: '力度', balanced: '按需要', proof: '校对', light: '轻改', rewrite: '重写',
  length: '篇幅', natural: '按需要', sentence: '一句', short: '简短', count: '指定字数',
  min: '最少字数（可选）', max: '最多字数', invalidCount: '请输入有效的字数范围。',
  object: '对象／人物', emotion: '情绪', tone: '语气', stop: '停止点',
  refs: '绑定项目资料', autoShow: '选中正文时自动显示', fiction: '显示小说创作预设',
  chapterBudget: '本章净增字数上限（可选）',
  lock: '锁定原文', fixed: '原文不动', lockProof: '仅允许校对', meaning: '保留原意',
  tooLong: '指令过长，请缩短后重试。', close: '关闭',
}, {
  polish: '润色', concise: '精简', expand: '扩写', rephrase: '换词／换个说法',
  declutter: '去套话和重复', clarify: '澄清', logic: '理顺逻辑', evidence: '检查事实来源',
  example: '补例子', scenery: '环境', inner: '内心', emotionBeat: '情感', movement: '动作神态',
  appearance: '外貌', dialogue: '对白', dialogueTone: '调整语气', subtext: '加强潜台词',
  interest: '增加趣味', viewpoint: '调整视角', fill: '补缺', transition: '转场／衔接',
  continue: '定向续写', pace: '调整节奏', diagnostic: '诊断', free: '自由指令',
});

export const en = messages({
  toolbar: 'Inline actions', more: 'More', intent: 'Custom instruction', repeat: 'Repeat last action',
  search: 'Search actions (Chinese, pinyin, or shortcode)', searchKeys: '↑↓ Navigate · Enter Configure · Shift+Enter Queue', noResults: 'No matching actions for this scope', recent: 'Recent',
  pin: 'Pin to toolbar', unpin: 'Unpin', pinsFull: 'Pin up to 4 actions',
  options: 'Run options', custom: 'New action', editCustom: 'Edit custom action',
  name: 'Action name', instruction: 'Tell AI what to change (for example: show her reluctance without naming it)',
  save: 'Save action', cancel: 'Cancel', remove: 'Delete action', run: 'Generate now', queue: 'Add to queue',
  mode: 'Scope', auto: 'Action default', replace: 'Replace selection only', insert: 'Insert at cursor',
  weave: 'Keep the original; weave in additions', diagnose: 'Read-only diagnosis',
  weaveBadge: 'Weave in', diagnoseBadge: 'Read-only',
  strength: 'Strength', balanced: 'As needed', proof: 'Proofread', light: 'Light edit', rewrite: 'Rewrite',
  length: 'Length', natural: 'As needed', sentence: 'One sentence', short: 'Brief', count: 'Word count',
  min: 'Minimum words (optional)', max: 'Maximum words', invalidCount: 'Enter a valid word count range.',
  object: 'Subject / character', emotion: 'Emotion', tone: 'Tone', stop: 'Stopping point',
  refs: 'Bind project references', autoShow: 'Show automatically on selection', fiction: 'Show fiction presets',
  chapterBudget: 'Chapter net growth limit (optional)',
  lock: 'Lock original', fixed: 'Keep exact text', lockProof: 'Allow proofreading only', meaning: 'Preserve meaning',
  tooLong: 'Shorten the instruction and try again.', close: 'Close',
}, {
  polish: 'Polish', concise: 'Condense', expand: 'Expand', rephrase: 'Rephrase',
  declutter: 'Remove filler', clarify: 'Clarify', logic: 'Strengthen logic', evidence: 'Check sources',
  example: 'Add example', scenery: 'Setting', inner: 'Inner thoughts', emotionBeat: 'Emotion', movement: 'Action and expression',
  appearance: 'Appearance', dialogue: 'Dialogue', dialogueTone: 'Adjust tone', subtext: 'Add subtext',
  interest: 'Add interest', viewpoint: 'Adjust viewpoint', fill: 'Fill a gap', transition: 'Transition',
  continue: 'Continue here', pace: 'Adjust pacing', diagnostic: 'Diagnose', free: 'Free instruction',
});
