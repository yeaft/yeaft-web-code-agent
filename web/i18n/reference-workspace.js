const labels = {
  quota: ['草稿容量不足。请先保存其他草稿，或只固定需要修改的选段。','Draft limit reached. Save other drafts or pin just the passage to edit.'],
  queued: ['已加入写作待办','Added to writing queue'], renew: ['原件已变动，核对后重新授权','Source changed. Review and reauthorize'],
  title: ['参考区','References'], focus: ['沉浸','Focus'], close: ['收起参考区','Close references'],
  hint: ['从项目中选文件，或拖文件到正文区。打开资料不会自动发给 AI。','Pick a file or drag it onto the canvas. Opening a file does not send it to AI.'],
  open: ['固定项目文件','Pin a file'], refresh: ['同步','Refresh'], tabs: ['标签页','Tabs'], cards: ['卡片','Cards'],
  chooseAction: ['选择探索方式','Choose an action'], settings: ['设置','Settings'], width: ['参考区宽度','Panel width'], follow: ['跟随正文选区','Follow linked selections'],
  allow: ['解除排除','Remove exclusion'], progress: ['进度','Progress'], next: ['待处理','Next'], now: ['当前','Current'], done: ['已完成','Done'],
  clip: ['固定选段','Pin selection'], section: ['固定小节','Pin section'], source: ['定位原件','Show original'], edit: ['编辑原件','Edit source'],
  editing: ['正在编辑原件：','Editing source: '], save: ['保存原件','Save source'], discard: ['放弃修改','Discard draft'], undo: ['撤销原件修改','Undo source save'],
  saved: ['原件已保存','Source saved'], stale: ['原件变更、锁定或保存未确认。草稿已保留，请同步核对。','Source changed, locked or save unconfirmed. Draft retained; refresh and compare.'],
  missingSource: ['正在核对原件。若无法读取或定位不唯一，请重新固定。','Checking source. If missing or ambiguous, pin again.'], rebind: ['重新选择文件','Choose replacement file'],
  select: ['请在这张卡片中选一段原文','Select text in this card first'], limit: ['每篇最多固定 32 项','Up to 32 references per document'],
  context: ['AI','AI'], exclude: ['排除整个文件（含知识库）','Exclude file, including knowledge'], read: ['仅供阅读','Reading only'],
  auto: ['相关时引用匹配行','Matching lines when relevant'], style: ['仅风格统计','Style statistics only'], once: ['仅下次正文任务引用（最多前 1800 字）','Next manuscript task only (first 1,800 characters)'],
  bound: ['已绑定的资料走知识库筛选，不自动发送原文。','Knowledge rules apply. No automatic raw excerpts.'],
  ideas: ['补充创意，不写正文','Suggest ideas, not prose'], alternatives: ['发散不同思路','Explore alternatives'], outcome: ['推演后续发展','Explore outcomes'], logic: ['找出逻辑问题','Check logic'],
  missing: ['检查缺失信息','Identify gaps'], motive: ['深化人物动机','Deepen motivations'], outline: ['整理提纲','Organize outline'], summary: ['提炼重点','Summarize key points'], conflicts: ['检查资料冲突','Check for contradictions'],
  explore: ['发送选段给 AI','Send selection to AI'], request: ['自定义要求','Custom request'], mention: ['引用知识库','Mention knowledge'], cancel: ['取消','Cancel'], failed: ['请求失败或来源变更，请检查后重新选择。','Request failed or source changed. Check and reselect.'],
  keep: ['保存灵感','Save idea'], append: ['补入原件草稿','Append to source draft'], target: ['请在正文指定光标或选区','Choose a manuscript cursor or selection'], queue: ['加入写作待办','Queue for writing'], propose: ['在正文试读','Preview in manuscript'], ignore: ['移除','Remove'],
  manage: ['更多','More'], rename: ['显示标题','Display title'], up: ['上移','Move up'], down: ['下移','Move down'], link: ['关联正文选段','Link manuscript selection'], jump: ['定位正文','Go to passage'], unpin: ['取消固定','Unpin'],
  notes: ['灵感速记','Quick notes'], templates: ['套用模板','Use template'], make: ['保存为项目模板','Save project template'],
  plan: ['故事大纲','Story outline'], planText: ['起点：\n转折：\n结局：','Opening:\nTurning point:\nEnding:'], scene: ['场景构思','Scene'], sceneText: ['位置：\n目标：\n变化：','Place:\nGoal:\nChange:'],
  interview: ['采访记录','Interview'], interviewText: ['来源：\n原话：\n待核实：','Source:\nVerbatim:\nTo verify:'], research: ['研究笔记','Research'], researchText: ['问题：\n证据：\n局限：','Question:\nEvidence:\nLimitations:'],
  profile: ['人物档案','Character'], profileText: ['姓名：\n说话习惯：\n动机：','Name:\nVoice:\nMotivation:'], article: ['文章提纲','Article outline'], articleText: ['主题：\n论据：\n结论：','Topic:\nEvidence:\nConclusion:'],
};
const locale = index => Object.fromEntries(Object.entries(labels).map(([key, pair]) => [`creation.ref.${key}`, pair[index]]));
export const zh = locale(0);
export const en = locale(1);
