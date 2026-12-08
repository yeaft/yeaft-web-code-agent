import { COLLAB_TOOL_POLICY } from './registry.js';

/**
 * Built-ins whose schemas stay visible on every provider request. Registration
 * remains broader than exposure so legacy aliases and conditional tools can
 * still be resolved without paying their schema cost on unrelated turns.
 */
export const ALWAYS_VISIBLE_TOOL_NAMES = Object.freeze([
  'Skill',
  'AskUser',
  'PresentResponse',
  'DiscoverTools',
  'WebSearch',
  'WebFetch',
  'Bash',
  'FileRead',
  'FileWrite',
  'FileEdit',
  'ApplyPatch',
  'Glob',
  'Grep',
  'ListDir',
  'ViewImage',
]);

export const BACKGROUND_TASK_TOOL_NAMES = Object.freeze([
  'ListTasks',
  'ReadTaskLog',
  'WaitTask',
  'CancelTask',
]);

export const SUB_AGENT_MANAGEMENT_TOOL_NAMES = Object.freeze([
  'UpdateAgent',
  'PromptAgent',
  'WaitAgent',
  'CloseAgent',
  'ListAgents',
]);

export const CONDITIONAL_BUILTIN_TOOL_NAMES = new Set([
  'GitRead',
  'EnterWorktree',
  'ExitWorktree',
  'HistorySearch',
  'DiskUsage',
  'ListTasks',
  'ReadTaskLog',
  'WaitTask',
  'CancelTask',
  'SpawnAgent',
  'UpdateAgent',
  'PromptAgent',
  'WaitAgent',
  'CloseAgent',
  'ListAgents',
  'RouteForward',
  'SessionList',
  'SessionCollaborate',
  'PeerAgentList',
  'PeerAgentAsk',
  'PeerAgentExec',
  'PeerSendMessage',
  'JsRepl',
  'NotebookEdit',
  'ImageGeneration',
  'CreationDocVersions',
]);

// Bounded, intent-based tools whose exposure can remain stable across turns.
// Task, collaboration, peer, and plugin tools keep their live activation rules.
export const CONVERSATION_STICKY_TOOL_NAMES = Object.freeze([
  'GitRead', 'EnterWorktree', 'ExitWorktree', 'HistorySearch', 'DiskUsage', 'JsRepl', 'NotebookEdit',
]);

const WORKTREE_INTENT_RE = /(?:\b(?:enter|exit)?worktrees?\b|工作树)/iu;
const GIT_INTENT_RE = /(?:\bgit(?:read)?\b|\bdiff\b|\b(?:code|pr|pull request|diff|commit|branch|patch)\s+review\b|\breview\s+(?:(?:all|the|this|my|our|these)\s+)?(?:(?:latest|recent|current|new|local|pending|working[- ]tree)\s+)?(?:(?:staged|unstaged|uncommitted|local|current|latest|recent|pending|working[- ]tree)\s+)?(?:pr|pull request|diff|commits?|branch(?:es)?|changes?|patch|code)\b|\bcommit(?:s|ted|ting)?\b|\bbranch(?:es)?\b|\bworktrees?\b|\bpull requests?\b|\bPRs?\b|(?:代码|PR|改动|变更|提交|分支|补丁)\s*(?:审查|评审)|(?:审查|评审)(?:\s*(?:一下|下|一轮))?(?:\s*(?:本次|这次|这些|当前|我的|这个|上述|最新))?(?:\s*的)?\s*(?:代码|PR|改动|变更|提交|分支|补丁)|(?:git|代码)\s*提交|提交(?:历史|记录|差异)|分支|工作树|工作区(?:状态|改动)|合并(?:分支|代码|PR)|变更差异)/iu;
const HISTORY_INTENT_RE = /(?:\bhistory\b|\b(?:prior|previous) (?:chat|conversation|discussion)\b|\bprevious(?:ly)? discussed\b|\bwhat did we (?:decide|discuss|say|agree)\b|\b(?:our|the) (?:earlier|last) decision\b|\b(?:cross[- ]session|other (?:sessions|chats))\b|历史|跨(?:会话| ?session)s?|其他(?:会话|对话)|之前(?:的)?(?:对话|讨论|会话|决定)|过去(?:的)?会话|长期(?:共享)?(?:约定|共识)|(?:共享|分享区)(?:的)?(?:约定|共识|成果|报告)|\b(?:shared agreements?|saved outputs?|Share area)\b|我们(?:之前|上次)(?:决定|讨论|说)了什么)/iu;
const DISK_INTENT_RE = /(?:\bdisk (?:usage|space|full)\b|\bstorage (?:usage|space|full)\b|\blargest director|\benospc\b|\bno space left on device\b|磁盘(?:占用|空间|已满)|存储空间|目录占用|空间不足)/iu;
const TASK_INTENT_RE = /(?:\bbackground (?:task|job|command|process)\b|\btask[_-][a-z0-9]+\b|\btask log\b|后台(?:任务|命令|进程)|任务日志)/iu;
const SUB_AGENT_INTENT_RE = /(?:\bsub[- ]?agents?\b|(?:\b(?:spawn|launch|start)(?:ing)?\s+(?:(?:an?|the|another|a\s+new|two|three|four|five|multiple|several|extra|additional|\d+)\s+)?(?:(?:independent|parallel|dedicated|separate|new|extra|additional)\s+)?|\brun(?:ning)?\s+(?:an?|the|another|a\s+new|two|three|four|five|multiple|several|extra|additional|\d+)\s+(?:(?:independent|parallel|dedicated|separate|new|extra|additional)\s+)?)(?:sub[- ]?agents?|reviewers?|explorers?|implementers?|designers?|researchers?|(?:agents?|workers?)(?!\s+(?:tests?|specs?|suites?|configs?|settings?|logs?|files?|scripts?|headers?|strings?)\b))\b|\bdelegate(?:\s+(?:this|the|a|some|these|work|tasks?|it|to))?\b|\b(?:independent|parallel)\s+(?:code\s+)?review(?:er)?\b|\bparallel\s+(?:sub[- ]?agents?|(?:agents?|workers?)(?!\s+(?:tests?|specs?|suites?|configs?|settings?|logs?|files?|scripts?|headers?|strings?)\b))\b|\banother\s+(?:sub[- ]?agent|reviewer|worker(?!\s+(?:tests?|specs?|suites?|configs?|settings?|logs?|files?|scripts?|headers?|strings?)\b))\b|子\s*Agent|(?:派生|启动|拉起|创建)\s*(?:一个|两个|多个|几个|新的|\d+\s*个)?\s*(?:独立|并行)?\s*(?:子\s*)?Agent|委派给?|独立(?:代码)?审查|并行(?:派发|委派|子\s*Agent))/iu;
const REPL_INTENT_RE = /(?:\bjs ?repl\b|\bjavascript (?:calculation|experiment|evaluation)\b|\bcalculate\b|\bdata transform\b|JavaScript (?:计算|实验|求值)|数据转换|快速计算)/iu;
const NOTEBOOK_INTENT_RE = /(?:\.ipynb\b|\bjupyter\b|\bnotebook (?:cell|file)\b|Jupyter|笔记本单元格)/iu;
const IMAGE_GENERATION_INTENT_RE = /(?:\b(?:generate|make|design|draw) (?:me |us )?(?:an? |the )?(?:image|picture|logo|icon|illustration|graphic)\b|\bcreate (?:me |us )?(?:an? |the )?(?:illustration|image|picture|logo|icon|graphic)\b|生成(?:一张)?(?:图片|图像|标志|图标|插图)|创建(?:一张)?(?:插图|图片|图像|标志|图标)|画(?:一张)?(?:图|图片|图标))/iu;
const PEER_AGENT_INTENT_RE = /(?:\bpeer[ -]?agent\b|\bremote[ -]?agent\b|\bother[ -]?agent\b|\banother[ -]?agent\b|\bpeer[ -]?session\b|\bremote[ -]?(?:exec|shell|command|machine|host)\b|\bssh\b|另一个 ?agent|其他 ?agent|远程 ?agent|对端 ?agent|跨 ?agent|两个 ?agent|远程(?:执行|命令|终端|机器|主机|shell)|同步(?:配置|数据)到另一个|从另一个 ?agent)/iu;
export const SESSION_COLLAB_INTENT_RE = /(?:\b(?:ask|check with|consult|delegate(?: to)?|message|talk to|collaborate(?: with)?|hand ?off(?: to)?|list|show|find|which)\b.{0,48}\b(?:sessions?|chats?|conversations?)\b|\b(?:other|another|peer|sibling|target|active|existing)\s+(?:sessions?|chats?)\b|\bsession[_-][a-z0-9._-]+\b|(?:\b(?:sessions?|chats?)\b|会话|对话).{0,24}(?:问(?:一下|问)?|询问|咨询|确认|沟通|对话|协作|委派|交(?:给|由)|起草|回复|进度|列表|有哪些)|(?:问(?:一下|问)?|询问|咨询|找|让|请|叫|跟|和|向|委派给?|交给|协作|发消息给|列出|看看|查看|有哪些|哪些).{0,48}(?:会话|sessions?|对话))/iu;

export function hasSessionCollaborationIntent(text) {
  return typeof text === 'string' && SESSION_COLLAB_INTENT_RE.test(text);
}

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasBoundedToken(text, token) {
  if (!token) return false;
  const escaped = escapeRegex(token.toLowerCase());
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escaped}(?=$|[^\\p{L}\\p{N}_-])`, 'u').test(text);
}

/**
 * Build a bounded intent window from the current request and recent context.
 * A short "continue" / "yes" turn can therefore retain a conditional tool
 * selected by the immediately preceding discussion without making every old
 * topic permanently activate tools.
 *
 * Raw tool outputs (`role: 'tool'`) are excluded: file contents, diffs, and
 * shell logs frequently mention words like "MCP" or "patch" without reflecting
 * user intent.
 */
export function buildToolIntentText(prompt, messages = []) {
  const recent = Array.isArray(messages)
    ? messages.filter(message => message?.role !== 'tool').slice(-6)
    : [];
  const pieces = [...recent.map(messageText), typeof prompt === 'string' ? prompt : '']
    .filter(Boolean);
  return pieces.join('\n').slice(-12_000);
}

function matchedMcpTools(intentText, toolNames) {
  const mcpTools = toolNames.filter(name => name.startsWith('mcp__'));
  if (mcpTools.length === 0 || !intentText) return [];
  const normalized = intentText.toLowerCase();
  // Activate MCP tools only on an explicit canonical tool reference or a
  // bounded server+tool mention. Broad "MCP" wording must never dump every
  // registered MCP schema into the request — the model can use DiscoverTools
  // to page and activate specific MCP tools on demand.
  return mcpTools.filter(name => {
    if (hasBoundedToken(normalized, name)) return true;
    const [, server = '', ...rest] = name.split('__');
    const tool = rest.join('__');
    return Boolean(server && tool
      && hasBoundedToken(normalized, server)
      && hasBoundedToken(normalized, tool));
  });
}

/**
 * Resolve the canonical tool names exposed to one provider request.
 *
 * Unknown caller-registered tools remain visible for compatibility. Only
 * Yeaft built-ins and flattened MCP tools participate in conditional hiding.
 *
 * @param {{
 *   toolNames: string[],
 *   prompt?: string,
 *   messages?: object[],
 *   collabToolPolicy?: string|null,
 *   activeTasks?: object[],
 *   subAgentToolsActivated?: boolean,
 *   imageGenerationConfigured?: boolean,
 *   gitReadAlwaysVisible?: boolean,
 * }} opts
 * @returns {Set<string>}
 */
export function resolveActiveToolNames({
  toolNames = [],
  prompt = '',
  messages = [],
  collabToolPolicy = null,
  activeTasks = [],
  subAgentToolsActivated = false,
  imageGenerationConfigured = false,
  gitReadAlwaysVisible = false,
  peerTurnActive = false,
  creationDocVersionsActive = false,
} = {}) {
  const registered = new Set(Array.isArray(toolNames) ? toolNames : []);
  const active = new Set(ALWAYS_VISIBLE_TOOL_NAMES.filter(name => registered.has(name)));
  const intentText = buildToolIntentText(prompt, messages);
  const tasks = Array.isArray(activeTasks) ? activeTasks : [];
  const hasActiveShellTasks = tasks.some(task => task?.kind !== 'sub_agent');
  const hasSubAgentTask = tasks.some(task => task?.kind === 'sub_agent');

  const hasWorktreeIntent = WORKTREE_INTENT_RE.test(intentText);
  if (gitReadAlwaysVisible || hasWorktreeIntent || GIT_INTENT_RE.test(intentText)) active.add('GitRead');
  if (hasWorktreeIntent) {
    active.add('EnterWorktree');
    active.add('ExitWorktree');
  }
  if (HISTORY_INTENT_RE.test(intentText)) active.add('HistorySearch');
  if (DISK_INTENT_RE.test(intentText)) active.add('DiskUsage');

  // Whenever Bash is available, expose its compact background-task companions
  // from loop 1 so starting a background shell task never mutates `tools[]`
  // mid-turn and busts the provider KV prompt cache. Without Bash (e.g.,
  // read-only sub-agents), keep them conditional on live non-sub-agent tasks.
  if (registered.has('Bash') || hasActiveShellTasks || TASK_INTENT_RE.test(intentText)) {
    for (const name of BACKGROUND_TASK_TOOL_NAMES) active.add(name);
  }

  if (SUB_AGENT_INTENT_RE.test(intentText) || subAgentToolsActivated || hasSubAgentTask) {
    active.add('SpawnAgent');
    for (const name of SUB_AGENT_MANAGEMENT_TOOL_NAMES) active.add(name);
  }

  if (collabToolPolicy === COLLAB_TOOL_POLICY.MULTI_VP) active.add('RouteForward');
  if (SESSION_COLLAB_INTENT_RE.test(intentText)) {
    active.add('SessionList');
    active.add('SessionCollaborate');
  }
  if (PEER_AGENT_INTENT_RE.test(intentText)) {
    active.add('PeerAgentList');
    active.add('PeerAgentAsk');
    active.add('PeerAgentExec');
    active.add('PeerSendMessage');
  }
  if (peerTurnActive) {
    active.add('PeerSendMessage');
    active.add('PeerAgentList');
  }
  if (REPL_INTENT_RE.test(intentText)) active.add('JsRepl');
  if (NOTEBOOK_INTENT_RE.test(intentText)) active.add('NotebookEdit');
  if (imageGenerationConfigured && IMAGE_GENERATION_INTENT_RE.test(intentText)) active.add('ImageGeneration');
  if (creationDocVersionsActive) active.add('CreationDocVersions');

  for (const name of matchedMcpTools(intentText, toolNames)) active.add(name);

  // Extra tools supplied by an embedding caller have no Yeaft activation
  // policy. Preserve the historical contract and expose them by default.
  for (const name of registered) {
    if (ALWAYS_VISIBLE_TOOL_NAMES.includes(name)) continue;
    if (CONDITIONAL_BUILTIN_TOOL_NAMES.has(name)) continue;
    if (name.startsWith('mcp__')) continue;
    active.add(name);
  }

  // Never advertise deprecated schema-only compatibility shims. Direct
  // registry execution without an active-set fence remains backward compatible.
  active.delete('JsReplReset');

  for (const name of [...active]) {
    if (!registered.has(name)) active.delete(name);
  }
  return active;
}
