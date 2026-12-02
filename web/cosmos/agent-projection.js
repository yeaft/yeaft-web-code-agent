/**
 * Yeaft Cosmos — Real-Time Agent & Session State Projection
 *
 * Projects live Pinia `chatStore` + `sessionsStore` data into per-Agent planetary telemetry:
 * - Online / Running / Waiting (AskUser) / Idle / Offline status
 * - Ordered session list with compact 2~3 line preview snippets from loaded transcripts
 * - Relative timestamps for orbit micro-lists and hover cards
 */
import { shortenPath } from '../utils/path-display.js';
import { buildProjectTree } from '../stores/helpers/project-tree.js';
import { legacySidebarCatalogReady } from '../stores/helpers/sidebar-session-catalog.js';
import {
  stripMarkdownPreview,
  isUserBoundaryRow,
  isModelReentryTask,
  hasPendingOptimisticPreviewRoot,
} from '../stores/helpers/yeaft-reply-preview.js';
import { LIVE_SESSION_TURN_STATES } from '../stores/helpers/yeaft-session-turns.js';
import { YEAFT_RUNNING_VP_STATES } from '../stores/helpers/yeaft-runtime-state.js';
import { yeaftSessionIdentityKey } from '../stores/helpers/yeaft-session-identity.js';

const TERMINAL_ASSISTANT_STATUSES = new Set(['completed', 'aborted', 'errored', 'cancelled']);
const INLINE_TOOL_NAMES = new Set(['AskUser', 'AskUserQuestion', 'TodoWrite', 'RouteForward']);
const QUERY_PROGRESS_PRIORITY = ['retrying', 'tool', 'background_task', 'provider', 'preparing'];
const BROKER_STATE_PRIORITY = ['cancelling', 'retrying', 'tool', 'streaming', 'typing', 'thinking', 'routing', 'queued'];

function translateSignal(t, isEn, key, params, fallbackEn, fallbackZh) {
  if (typeof t === 'function') {
    const out = params ? t(key, params) : t(key);
    if (out && out !== key) return out;
  }
  let raw = isEn ? fallbackEn : fallbackZh;
  if (params && typeof raw === 'string') {
    for (const [k, v] of Object.entries(params)) {
      raw = raw.replaceAll(`{${k}}`, String(v ?? ''));
    }
  }
  return raw;
}

function matchesScopedRuntimeRow(row, agentId, sessionId) {
  if (!row) return false;
  const rowSessionId = row.sessionId ?? row.groupId ?? '';
  if (rowSessionId !== sessionId) return false;
  return agentId ? (!row.agentId || row.agentId === agentId) : true;
}

function isCurrentRuntimeRow(chatStore, row, convId = null) {
  if (!row) return false;
  const currentGen = Number(chatStore?.chatHistoryConnectionGeneration || 0);
  if (currentGen > 0 && row.connectionGeneration != null && row.connectionGeneration !== currentGen) {
    return false;
  }
  if (convId && row.conversationId && row.conversationId !== convId) {
    return false;
  }
  return true;
}

function isCurrentSnapshotReceipt(chatStore, receipt, convId = null) {
  if (!receipt) return false;
  const currentGen = Number(chatStore?.chatHistoryConnectionGeneration || 0);
  if (currentGen > 0 && receipt.generation != null && receipt.generation !== currentGen) {
    return false;
  }
  if (convId && receipt.conversationId && receipt.conversationId !== convId) {
    return false;
  }
  return true;
}

function hasAuthoritativeYeaftRuntime(chatStore, agentId, sessionId, convId = null) {
  if (!chatStore || !sessionId) return false;
  const sessionKey = yeaftSessionIdentityKey(agentId, sessionId);
  if (agentId && isCurrentSnapshotReceipt(chatStore, chatStore.yeaftVpStatusSnapshotByAgent?.[agentId], convId)) {
    return true;
  }
  if (sessionKey && isCurrentSnapshotReceipt(chatStore, chatStore.yeaftVpStatusSnapshotBySession?.[sessionKey], convId)) {
    return true;
  }
  if (sessionKey && isCurrentRuntimeRow(chatStore, chatStore.yeaftSessionTurnsBySession?.[sessionKey], convId)) {
    return true;
  }
  for (const status of Object.values(chatStore.vpStatuses || {})) {
    if (matchesScopedRuntimeRow(status, agentId, sessionId) && isCurrentRuntimeRow(chatStore, status, convId)) {
      return true;
    }
  }
  return false;
}

function findRunningModelReentryTask(chatStore, agentId, sessionId, scopedRootId = null) {
  if (!chatStore || !agentId || !sessionId) return null;
  const tasksById = chatStore.yeaftActiveTasksBySession?.[`${agentId}\u001f${sessionId}`];
  if (!tasksById || typeof tasksById !== 'object') return null;
  let fallbackUnscoped = null;
  for (const task of Object.values(tasksById)) {
    if (!isModelReentryTask(task)) continue;
    const taskRootId = task.source?.userTurnId || task.source?.causalRootId || null;
    if (scopedRootId && taskRootId === scopedRootId) return task;
    if (!taskRootId && !fallbackUnscoped) fallbackUnscoped = task;
    if (!scopedRootId) return task;
  }
  return fallbackUnscoped;
}

function findNewerPendingOptimisticRoot(rootsMap, chosenRootId, currentTurns) {
  if (!rootsMap) return null;
  const chosenSeq = chosenRootId && rootsMap[chosenRootId] ? (rootsMap[chosenRootId].seq || 0) : 0;
  const knownTurnIds = new Set();
  for (const turn of (currentTurns || [])) {
    if (turn?.userTurnId) knownTurnIds.add(turn.userTurnId);
    if (turn?.userMessageId) knownTurnIds.add(turn.userMessageId);
  }
  let bestPending = null;
  for (const root of Object.values(rootsMap)) {
    if (!root?.hasLiveExecution || root.rootId === chosenRootId) continue;
    const execKeys = Object.keys(root.executions || {});
    const isPendingOnly = execKeys.length === 1 && execKeys[0] === '__pending__';
    if (!isPendingOnly) continue;
    if (knownTurnIds.has(root.rootId)) continue;
    if ((root.seq || 0) > chosenSeq && (!bestPending || (root.seq || 0) > (bestPending.seq || 0))) {
      bestPending = root;
    }
  }
  return bestPending;
}

/**
 * Select the single authoritative active user-turn root and its active execution IDs
 * for a running Yeaft Session, keeping parallel user turns isolated while allowing
 * sibling VP fan-out executions within the same root to share ownership.
 */
function selectActiveYeaftRoot(chatStore, agentId, sessionId, convId, cachedPreview) {
  const rootsMap = cachedPreview?.roots || {};
  const sessionKey = yeaftSessionIdentityKey(agentId, sessionId);
  const turnSnap = sessionKey ? chatStore?.yeaftSessionTurnsBySession?.[sessionKey] : null;
  const currentTurns = isCurrentRuntimeRow(chatStore, turnSnap, convId)
    ? (Array.isArray(turnSnap?.turns) ? turnSnap.turns : [])
    : [];

  // 1. Prefer authoritative current-generation `session_turns`: pick the newest live user-turn root,
  //    unless an even newer optimistic send / newly routed `new` turn is still awaiting execution IDs.
  let chosenTurn = null;
  let chosenTurnAt = -1;
  for (const turn of currentTurns) {
    if (!LIVE_SESSION_TURN_STATES.has(turn?.state)) continue;
    const at = turn.activeSince || turn.startedAt || 0;
    if (!chosenTurn || at >= chosenTurnAt) {
      chosenTurn = turn;
      chosenTurnAt = at;
    }
  }
  if (chosenTurn) {
    const newerPending = findNewerPendingOptimisticRoot(rootsMap, chosenTurn.userTurnId || null, currentTurns);
    if (newerPending) {
      return {
        rootId: newerPending.rootId,
        turnIds: new Set(),
        hasExplicitRoot: true,
        isPendingOptimistic: true,
      };
    }
    const turnIds = new Set();
    for (const exec of (chosenTurn.executions || [])) {
      if (exec?.turnId && LIVE_SESSION_TURN_STATES.has(exec.state)) {
        turnIds.add(exec.turnId);
      }
    }
    return {
      rootId: chosenTurn.userTurnId || null,
      turnIds,
      hasExplicitRoot: true,
      isPendingOptimistic: false,
    };
  }

  // 2. Fallback to current-generation `activeVpTurns` and `vpStatuses`, grouped by root.
  const groups = new Map();
  const addExec = (rootId, turnId, startedAt) => {
    const key = rootId || (turnId ? `turn:${turnId}` : '__untagged__');
    let group = groups.get(key);
    if (!group) {
      group = { rootId: rootId || (turnId ? `turn:${turnId}` : null), turnIds: new Set(), startedAt: startedAt || 0 };
      groups.set(key, group);
    }
    if (turnId) group.turnIds.add(turnId);
    if (startedAt > group.startedAt) group.startedAt = startedAt;
  };
  const ownerRootForTurn = (turnId) => {
    if (!turnId) return null;
    for (const [rid, r] of Object.entries(rootsMap)) {
      if (r?.executions && Object.prototype.hasOwnProperty.call(r.executions, turnId)) return rid;
    }
    return null;
  };

  for (const info of Object.values(chatStore?.activeVpTurns || {})) {
    if (!info || !matchesScopedRuntimeRow(info, agentId, sessionId) || !isCurrentRuntimeRow(chatStore, info, convId)) continue;
    const rid = info.userTurnId || ownerRootForTurn(info.turnId) || (info.turnId ? `turn:${info.turnId}` : null);
    addExec(rid, info.turnId || null, info.startedAt || 0);
  }
  for (const status of Object.values(chatStore?.vpStatuses || {})) {
    if (!matchesScopedRuntimeRow(status, agentId, sessionId) || !isCurrentRuntimeRow(chatStore, status, convId)) continue;
    if (Array.isArray(status.threads)) {
      for (const thread of status.threads) {
        const st = thread?.state || thread?.status;
        if (!YEAFT_RUNNING_VP_STATES.has(st)) continue;
        const tid = thread?.turnId || null;
        const rid = thread?.userTurnId || ownerRootForTurn(tid) || (tid ? `turn:${tid}` : null);
        addExec(rid, tid, thread?.since || status.since || 0);
      }
    } else if (YEAFT_RUNNING_VP_STATES.has(status.state)) {
      const tid = status.turnId || null;
      const rid = ownerRootForTurn(tid) || (tid ? `turn:${tid}` : null);
      addExec(rid, tid, status.since || 0);
    }
  }

  if (groups.size > 0) {
    let best = null;
    for (const group of groups.values()) {
      const cachedSeq = group.rootId && rootsMap[group.rootId] ? (rootsMap[group.rootId].seq || 0) : 0;
      const bestSeq = best?.rootId && rootsMap[best.rootId] ? (rootsMap[best.rootId].seq || 0) : 0;
      if (!best || cachedSeq > bestSeq || (cachedSeq === bestSeq && group.startedAt >= best.startedAt)) {
        best = group;
      }
    }
    const newerPending = findNewerPendingOptimisticRoot(rootsMap, best.rootId || null, currentTurns);
    if (newerPending) {
      return {
        rootId: newerPending.rootId,
        turnIds: new Set(),
        hasExplicitRoot: true,
        isPendingOptimistic: true,
      };
    }
    return {
      rootId: best.rootId,
      turnIds: best.turnIds,
      hasExplicitRoot: Boolean(best.rootId),
      isPendingOptimistic: false,
    };
  }

  // 3. Optimistic send before broker/turn events arrive (e.g., pending clientMessageId root).
  const latestCachedRoot = cachedPreview?.latestRootId ? rootsMap[cachedPreview.latestRootId] : null;
  if (latestCachedRoot?.hasLiveExecution) {
    const execKeys = Object.keys(latestCachedRoot.executions || {});
    const isPendingOptimistic = execKeys.length === 1 && execKeys[0] === '__pending__';
    const turnIds = new Set();
    for (const ex of Object.values(latestCachedRoot.executions || {})) {
      if (ex?.state === 'running' && ex.turnId) turnIds.add(ex.turnId);
    }
    return {
      rootId: latestCachedRoot.rootId,
      turnIds,
      hasExplicitRoot: true,
      isPendingOptimistic,
    };
  }

  return {
    rootId: null,
    turnIds: new Set(),
    hasExplicitRoot: false,
    isPendingOptimistic: false,
  };
}

const NON_REPLY_END_STATES = new Set(['aborted', 'stopped', 'interrupted', 'error', 'errored', 'cancelled', 'route_forward']);

function isExplicitNonReplyExecution(execution) {
  return execution?.explicitTerminal === true && NON_REPLY_END_STATES.has(execution.state);
}

function isNonReplySnapshot(turn, cached) {
  if (cached?.finalizedText || cached?.finalizedEmpty || LIVE_SESSION_TURN_STATES.has(turn.state)) return false;
  const executions = turn.executions || [];
  // The root state is the last execution's state. Preserve successful/unknown
  // siblings, but the explicit handoff outcome wins over a generic "completed".
  const mayHaveReply = executions.some(ex => (ex.state === 'completed' || LIVE_SESSION_TURN_STATES.has(ex.state))
    && !isExplicitNonReplyExecution(cached?.executions?.[ex.turnId]));
  return !mayHaveReply && (NON_REPLY_END_STATES.has(turn.state)
    || (executions.length > 0 && executions.every(ex => isExplicitNonReplyExecution(cached?.executions?.[ex.turnId]))));
}

/**
 * Select the most recent settled user-turn root from authoritative `session_turns`
 * or the root-indexed preview cache, preserving lifecycle order across reopened roots.
 * Returns:
 *   - `{ kind: 'cached', root }` when the winning settled root exists in the preview cache,
 *   - `{ kind: 'uncached_snapshot', rootId, turnIds, endedAt }` when a newer uncached
 *     settled turn in `session_turns` beat cached roots (prevents falling through to older cache),
 *   - `null` when neither `session_turns` nor `roots` has a settled root.
 */
function selectSettledYeaftRoot(chatStore, agentId, sessionId, convId, cachedPreview, { skipNonReplies = false } = {}) {
  const rootsMap = cachedPreview?.roots || {};
  const sessionKey = yeaftSessionIdentityKey(agentId, sessionId);
  const turnSnap = sessionKey ? chatStore?.yeaftSessionTurnsBySession?.[sessionKey] : null;
  const currentTurns = isCurrentRuntimeRow(chatStore, turnSnap, convId)
    ? (Array.isArray(turnSnap?.turns) ? turnSnap.turns : [])
    : [];

  let latestTurn = null;
  let latestTurnSeq = -1;
  let latestTurnOrder = -1;
  for (const turn of currentTurns) {
    if (!turn?.userTurnId) continue;
    const cached = rootsMap[turn.userTurnId];
    if (skipNonReplies && isNonReplySnapshot(turn, cached)) continue;
    const cachedSeq = cached && (cached.finalizedText || cached.finalizedEmpty) ? (cached.seq || 0) : -1;
    // Use monotonic cache seq when both candidates are cached (handles reopened roots cleanly);
    // otherwise use authoritative settlement timestamp (`endedAt`, then `activeSince`/`startedAt`).
    const order = turn.endedAt || turn.activeSince || turn.startedAt || 0;
    const wins = !latestTurn
      || (cachedSeq >= 0 && latestTurnSeq >= 0 && cachedSeq !== latestTurnSeq
        ? cachedSeq > latestTurnSeq
        : order >= latestTurnOrder);
    if (wins) {
      latestTurn = turn;
      latestTurnSeq = cachedSeq;
      latestTurnOrder = order;
    }
  }
  if (latestTurn?.userTurnId) {
    const matched = rootsMap[latestTurn.userTurnId];
    if (matched && (matched.finalizedText || matched.finalizedEmpty)) {
      return { kind: 'cached', root: matched };
    }
    // `latestTurn` won the authoritative `session_turns` ordering (same Agent clock)
    // and has no confirmed cached preview: return its snapshot identity directly so
    // the caller never falls through to an older cached root.
    const turnIds = new Set(
      (latestTurn.executions || [])
        .filter(ex => ex?.turnId && ex.state === 'completed' && !isExplicitNonReplyExecution(matched?.executions?.[ex.turnId]))
        .map(ex => ex.turnId),
    );
    return {
      kind: 'uncached_snapshot',
      rootId: latestTurn.userTurnId,
      turnIds,
      endedAt: latestTurnOrder,
      nonReply: isNonReplySnapshot(latestTurn, matched),
    };
  }

  let latestCompleted = null;
  for (const root of Object.values(rootsMap)) {
    if (!root || (!root.finalizedText && !root.finalizedEmpty)) continue;
    if (!latestCompleted || (root.seq || 0) >= (latestCompleted.seq || 0)) {
      latestCompleted = root;
    }
  }
  if (!skipNonReplies) {
    // Without a Session snapshot, a newer turn retired by the broker has an
    // unknown outcome. Do not restore an older reply until the outcome is known.
    let latestUnknown = null;
    for (const root of Object.values(rootsMap)) {
      if (root.finalizedText || root.finalizedEmpty || (root.seq || 0) <= (latestCompleted?.seq || 0)) continue;
      if (Object.values(root.executions || {}).some(ex => ex?.state === 'snapshot_settled')
          && (!latestUnknown || root.seq > latestUnknown.seq)) latestUnknown = root;
    }
    if (latestUnknown) {
      return { kind: 'uncached_snapshot', rootId: latestUnknown.rootId, endedAt: latestUnknown.startedAt,
        turnIds: new Set(Object.values(latestUnknown.executions).filter(ex => ex.state === 'snapshot_settled' && ex.turnId).map(ex => ex.turnId)),
        nonReply: false };
    }
  }
  return latestCompleted ? { kind: 'cached', root: latestCompleted } : null;
}

function isSelectedRootCancelling(chatStore, { agentId, sessionId, convId, activeRootId, activeTurnIds }) {
  if (!chatStore || !sessionId) return false;
  const sessionKey = yeaftSessionIdentityKey(agentId, sessionId);
  const turnSnap = sessionKey ? chatStore.yeaftSessionTurnsBySession?.[sessionKey] : null;
  const turns = isCurrentRuntimeRow(chatStore, turnSnap, convId) ? (turnSnap?.turns || []) : [];
  if (turns.some((turn) => (
    turn?.state === 'cancelling'
    && (!activeRootId || !turn.userTurnId || turn.userTurnId === activeRootId)
  ))) {
    return true;
  }
  if (activeTurnIds?.size > 0) {
    const stoppingMap = chatStore.stoppingVpTurnIds || {};
    for (const tid of activeTurnIds) {
      if (stoppingMap[tid] || (agentId && stoppingMap[`${agentId}\u001f${tid}`])) {
        return true;
      }
    }
  }
  return false;
}

function translatePhaseCode(phase, t, isEn) {
  if (phase === 'cancelling') return translateSignal(t, isEn, 'cosmos.signals.stageStopping', null, 'Stopping…', '正在停止…');
  if (phase === 'retrying') return translateSignal(t, isEn, 'cosmos.signals.stageRetrying', null, 'Retrying…', '重试连接中…');
  if (phase === 'tool') return translateSignal(t, isEn, 'cosmos.signals.stageTool', null, 'Running tools…', '正在执行工具…');
  if (phase === 'background_task') return translateSignal(t, isEn, 'cosmos.signals.stageWaitingTask', null, 'Waiting for background task…', '等待后台任务…');
  if (phase === 'streaming' || phase === 'typing') return translateSignal(t, isEn, 'cosmos.signals.stageStreaming', null, 'Responding…', '正在生成回复…');
  if (phase === 'thinking' || phase === 'provider') return translateSignal(t, isEn, 'cosmos.signals.stageThinking', null, 'Thinking…', '正在思考…');
  if (phase === 'routing' || phase === 'queued' || phase === 'preparing') return translateSignal(t, isEn, 'cosmos.signals.stageQueued', null, 'Queued…', '排队处理中…');
  return '';
}

function resolveRunningStatusText(chatStore, {
  agentId,
  sessionId,
  isYeaft,
  convId,
  activeRootId,
  activeTurnIds,
  isPendingOptimistic = false,
  msgInfo,
  runningTask,
  isEn,
  t,
}) {
  // 0a. Optimistic new send awaiting routing/execution IDs -> show queued immediately,
  //     never borrowing tools/phase from an older parallel turn.
  if (isYeaft && isPendingOptimistic) {
    return translateSignal(t, isEn, 'cosmos.signals.stageQueued', null, 'Queued…', '排队处理中…');
  }

  // 0b. Explicit cancellation of the selected root takes highest precedence over progress/tools.
  if (isYeaft && isSelectedRootCancelling(chatStore, { agentId, sessionId, convId, activeRootId, activeTurnIds })) {
    return translateSignal(t, isEn, 'cosmos.signals.stageStopping', null, 'Stopping…', '正在停止…');
  }

  // 1. Live executing non-inline tool name (highest precision, uniform across Yeaft and CLI)
  let runningToolName = '';
  if (isYeaft) {
    let newestToolTs = -1;
    for (const entry of Object.values(chatStore?.yeaftLiveToolExecutions || {})) {
      if (!entry || entry.agentId !== agentId || entry.sessionId !== sessionId) continue;
      if (convId && entry.conversationId && entry.conversationId !== convId) continue;
      if (activeTurnIds?.size > 0 && entry.turnId && !activeTurnIds.has(entry.turnId)) continue;
      for (const tool of (entry.tools || [])) {
        if (!tool || tool.hasResult || !tool.toolName || INLINE_TOOL_NAMES.has(tool.toolName)) continue;
        const ts = parseMs(tool.startTime);
        if (ts >= newestToolTs) {
          newestToolTs = ts;
          runningToolName = tool.toolName;
        }
      }
    }
  } else if (convId) {
    const cliToolName = chatStore?.executionStatusMap?.[convId]?.currentTool?.name || '';
    if (cliToolName && !INLINE_TOOL_NAMES.has(cliToolName)) {
      runningToolName = cliToolName;
    }
  }
  if (!runningToolName && msgInfo?.latestRunningToolName) {
    runningToolName = msgInfo.latestRunningToolName;
  }
  if (runningToolName) {
    return translateSignal(t, isEn, 'cosmos.signals.stageToolNamed', { tool: runningToolName }, 'Running {tool}…', '正在调用 {tool}…');
  }

  // 2. Live execution phase: prefer fresh `queryProgress.waitingStage` over coarser broker state
  //    (after `tool_end`, the broker remains in `tool` while queryProgress already reports `provider`).
  if (isYeaft) {
    const progressStages = new Set();
    for (const row of Object.values(chatStore?.yeaftQueryProgressByTurn || {})) {
      const progress = row?.progress;
      if (!progress || row.agentId !== agentId || progress.sessionId !== sessionId) continue;
      if (!isCurrentRuntimeRow(chatStore, row, convId)) continue;
      if (activeTurnIds?.size > 0 && progress.turnId && !activeTurnIds.has(progress.turnId)) continue;
      if (progress.waitingStage) progressStages.add(progress.waitingStage);
    }
    const bestProgress = QUERY_PROGRESS_PRIORITY.find((candidate) => progressStages.has(candidate)) || '';
    const progressCopy = translatePhaseCode(bestProgress, t, isEn);
    if (progressCopy) return progressCopy;

    const brokerStates = new Set();
    for (const status of Object.values(chatStore?.vpStatuses || {})) {
      if (!matchesScopedRuntimeRow(status, agentId, sessionId) || !isCurrentRuntimeRow(chatStore, status, convId)) continue;
      if (Array.isArray(status.threads)) {
        for (const thread of status.threads) {
          const st = thread?.state || thread?.status;
          if (!YEAFT_RUNNING_VP_STATES.has(st)) continue;
          if (activeTurnIds?.size > 0 && thread?.turnId && !activeTurnIds.has(thread.turnId)) continue;
          brokerStates.add(st);
        }
      } else if (YEAFT_RUNNING_VP_STATES.has(status.state)) {
        if (activeTurnIds?.size > 0 && status.turnId && !activeTurnIds.has(status.turnId)) continue;
        brokerStates.add(status.state);
      }
    }
    const sessionKey = yeaftSessionIdentityKey(agentId, sessionId);
    const turnSnap = sessionKey ? chatStore?.yeaftSessionTurnsBySession?.[sessionKey] : null;
    const turns = isCurrentRuntimeRow(chatStore, turnSnap, convId) ? (turnSnap?.turns || []) : [];
    for (const turn of turns) {
      if (!LIVE_SESSION_TURN_STATES.has(turn?.state)) continue;
      if (activeRootId && turn.userTurnId && turn.userTurnId !== activeRootId) continue;
      brokerStates.add(turn.state);
      for (const exec of (turn.executions || [])) {
        if (LIVE_SESSION_TURN_STATES.has(exec?.state)) brokerStates.add(exec.state);
      }
    }

    const bestBroker = BROKER_STATE_PRIORITY.find((candidate) => brokerStates.has(candidate)) || '';
    const brokerCopy = translatePhaseCode(bestBroker, t, isEn);
    if (brokerCopy) return brokerCopy;
  }

  // 3. Running background sub-agent / model_reentry task
  if (runningTask) {
    const taskTitle = typeof runningTask.title === 'string' ? runningTask.title.trim() : '';
    if (taskTitle) {
      return translateSignal(t, isEn, 'cosmos.signals.stageSubAgentNamed', { name: taskTitle }, 'Sub-agent "{name}" running…', '子任务「{name}」执行中…');
    }
    return translateSignal(t, isEn, 'cosmos.signals.stageSubAgent', null, 'Sub-agent running…', '子任务执行中…');
  }

  return translateSignal(t, isEn, 'cosmos.panel.runningFallback', null, 'Working…', '执行中…');
}

function buildSessionProjectLookup(projects) {
  const rows = Array.isArray(projects) ? projects : [];
  const tree = buildProjectTree(rows);
  const bySessionKey = new Map();
  for (const project of rows) {
    if (!project?.id) continue;
    const pathLabel = tree.pathOf(project.id).map((item) => item.name).filter(Boolean).join(' / ') || project.name || '';
    const members = Array.isArray(project.members)
      ? project.members
      : (project.agentId
          ? (project.sessionIds || []).map((sessionId) => ({ agentId: project.agentId, sessionId }))
          : []);
    for (const member of members) {
      if (member?.agentId && member?.sessionId) {
        bySessionKey.set(`${member.agentId}\u001f${member.sessionId}`, {
          project,
          pathLabel,
        });
      }
    }
  }
  return { tree, bySessionKey };
}

const SESSION_STATUS_RANK = Object.freeze({ waiting: 0, running: 1, done: 2 });

/**
 * Deterministic ordering for single-Agent or merged cross-Agent session lists:
 * waiting (AskUser) -> running -> done, then most recently updated first.
 */
export function sortCosmosSessions(sessions) {
  const list = Array.isArray(sessions) ? sessions.slice() : [];
  list.sort((a, b) => {
    const ra = SESSION_STATUS_RANK[a?.status] ?? 2;
    const rb = SESSION_STATUS_RANK[b?.status] ?? 2;
    if (ra !== rb) return ra - rb;
    const dt = (b?.updatedAt || 0) - (a?.updatedAt || 0);
    if (dt !== 0) return dt;
    const ka = a?.catalogKey || `${a?.agentId || ''}\u001f${a?.runtimeProvider || 'yeaft'}\u001f${a?.id || ''}`;
    const kb = b?.catalogKey || `${b?.agentId || ''}\u001f${b?.runtimeProvider || 'yeaft'}\u001f${b?.id || ''}`;
    return ka.localeCompare(kb);
  });
  return list;
}

/**
 * Flatten one or more Agents' sessions into a collapsible Project folder tree + ungrouped sessions.
 */
export function buildCosmosProjectSessionTree(projects, sessions, collapsedIds = new Set()) {
  const list = Array.isArray(sessions) ? sessions : [];
  const { tree, bySessionKey } = buildSessionProjectLookup(projects);
  const rowsByProject = new Map();
  const ungrouped = [];

  for (const session of list) {
    const entry = session?.runtimeProvider === 'yeaft'
      ? bySessionKey.get(`${session.agentId}\u001f${session.id}`)
      : null;
    if (entry?.project?.id) {
      const pid = entry.project.id;
      if (!rowsByProject.has(pid)) rowsByProject.set(pid, []);
      rowsByProject.get(pid).push(session);
    } else {
      ungrouped.push(session);
    }
  }

  const subtreeStats = new Map();
  const computeStats = (projectId) => {
    const direct = rowsByProject.get(projectId) || [];
    let count = direct.length;
    let hasWaiting = direct.some((s) => s.status === 'waiting');
    let hasRunning = direct.some((s) => s.status === 'running');
    const agentIdSet = new Set();
    for (const s of direct) {
      if (s?.agentId) agentIdSet.add(s.agentId);
    }
    for (const child of tree.childrenOf(projectId)) {
      const cs = computeStats(child.id);
      count += cs.count;
      hasWaiting = hasWaiting || cs.hasWaiting;
      hasRunning = hasRunning || cs.hasRunning;
      for (const aid of cs.agentIds) agentIdSet.add(aid);
    }
    const stat = { count, hasWaiting, hasRunning, agentIds: Array.from(agentIdSet) };
    subtreeStats.set(projectId, stat);
    return stat;
  };
  for (const root of tree.childrenOf(null)) computeStats(root.id);

  const items = [];
  const sessionKeyOf = (session) => (
    session?.catalogKey || `${session?.agentId || ''}\u001f${session?.runtimeProvider || 'yeaft'}\u001f${session?.id || ''}`
  );
  const visit = (parentId, depth) => {
    for (const project of tree.childrenOf(parentId)) {
      const stats = subtreeStats.get(project.id);
      if (!stats || stats.count === 0) continue;
      const collapsed = collapsedIds.has(project.id);
      items.push({
        kind: 'folder',
        key: `folder:${project.id}`,
        project,
        pathLabel: tree.pathOf(project.id).map((p) => p.name).filter(Boolean).join(' / ') || project.name,
        depth,
        collapsed,
        count: stats.count,
        agentIds: stats.agentIds,
        status: stats.hasWaiting ? 'waiting' : (stats.hasRunning ? 'running' : 'done'),
      });
      if (collapsed) continue;
      visit(project.id, depth + 1);
      for (const session of (rowsByProject.get(project.id) || [])) {
        items.push({
          kind: 'session',
          key: sessionKeyOf(session),
          session,
          project,
          depth: depth + 1,
        });
      }
    }
  };
  visit(null, 0);

  const hasFolders = items.length > 0;
  ungrouped.forEach((session, idx) => {
    items.push({
      kind: 'session',
      key: sessionKeyOf(session),
      session,
      project: null,
      depth: 0,
      groupStart: hasFolders && idx === 0,
    });
  });

  return { items, hasFolders, tree };
}

/**
 * Instant multi-token local filter across all Agents' sessions by title, Project path, Agent name, or snippet.
 */
export function filterCosmosSessions(allAgents, query, { planetLabelByAgentId = {} } = {}) {
  const trimmed = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!trimmed) return [];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const scored = [];

  for (const agent of (Array.isArray(allAgents) ? allAgents : [])) {
    const agentName = String(agent?.name || agent?.id || '').toLowerCase();
    const planetName = String(planetLabelByAgentId[agent?.id] || '').toLowerCase();
    for (const session of (agent?.sessions || [])) {
      const title = String(session?.title || '').toLowerCase();
      const projectPath = String(session?.projectPath || session?.projectName || '').toLowerCase();
      const summary = String(session?.summary || '').toLowerCase();
      const workDir = String(session?.workDir || '').toLowerCase();
      const haystack = `${title}\n${projectPath}\n${agentName}\n${planetName}\n${workDir}\n${summary}`;
      if (!tokens.every((tok) => haystack.includes(tok))) continue;

      let rank = 4;
      if (title === trimmed) rank = 0;
      else if (title.startsWith(trimmed)) rank = 1;
      else if (tokens.every((tok) => title.includes(tok))) rank = 2;
      else if (projectPath && tokens.every((tok) => projectPath.includes(tok) || title.includes(tok))) rank = 3;

      scored.push({
        agent,
        session,
        rank,
        statusRank: session.status === 'waiting' ? 0 : (session.status === 'running' ? 1 : 2),
        updatedAt: session.updatedAt || 0,
      });
    }
  }

  scored.sort((a, b) => (
    a.rank - b.rank
    || a.statusRank - b.statusRank
    || b.updatedAt - a.updatedAt
    || String(a.session.catalogKey || '').localeCompare(String(b.session.catalogKey || ''))
  ));

  return scored.map(({ agent, session }) => ({ agent, session, snippet: '' }));
}

function parseMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

export function formatRelativeTime(ts, nowMs = Date.now(), isEn = false) {
  const ms = parseMs(ts);
  if (!ms) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 45) return isEn ? 'now' : '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return isEn ? `${diffMin}m` : `${diffMin}m前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return isEn ? `${diffHr}h` : `${diffHr}h前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return isEn ? '1d' : '昨天';
  return isEn ? `${diffDay}d` : `${diffDay}天前`;
}

function inspectLoadedMessages(messages, sessionId, {
  activeTurnIds = null,
  hasExplicitActiveRoot = false,
  isProcessing = false,
} = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      hasPendingAsk: false,
      askQuestion: '',
      askRequestId: '',
      askTurnId: '',
      askAt: 0,
      seenUserMessage: false,
      latestRunningToolName: '',
      currentTurnAssistantSnippet: '',
      currentTurnAssistantAt: 0,
      currentTurnAssistantTurnId: '',
      currentTurnAssistantAuthoritative: false,
      liveTurnAssistantSnippet: '',
      liveTurnAssistantAt: 0,
      liveTurnAssistantTurnId: '',
      liveTurnAssistantStreaming: false,
      latestAssistantSnippet: '',
      latestAssistantAt: 0,
      latestAssistantTurnId: '',
      latestUserSnippet: '',
      latestUserAt: 0,
      latestSnippet: '',
      latestAt: 0,
    };
  }
  let hasPendingAsk = false;
  let askQuestion = '';
  let askRequestId = '';
  let askTurnId = '';
  let askAt = 0;
  let seenUserMessage = false;
  let latestRunningToolName = '';
  let currentTurnAssistantSnippet = '';
  let currentTurnAssistantAt = 0;
  let currentTurnAssistantTurnId = '';
  let currentTurnAssistantAuthoritative = false;
  let liveTurnAssistantSnippet = '';
  let liveTurnAssistantAt = 0;
  let liveTurnAssistantTurnId = '';
  let liveTurnAssistantStreaming = false;
  let latestAssistantSnippet = '';
  let latestAssistantAt = 0;
  let latestAssistantTurnId = '';
  let latestUserSnippet = '';
  let latestUserAt = 0;
  const hasActiveTurnFilter = Boolean(activeTurnIds && activeTurnIds.size > 0);

  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (!row) continue;
    const rowSessionId = row.sessionId ?? row.groupId ?? '';
    if (sessionId && rowSessionId !== sessionId) continue;

    if (!hasPendingAsk && row.type === 'tool-use'
      && (row.toolName === 'AskUser' || row.toolName === 'AskUserQuestion')
      && !row.askAnswered && !row.askExpired) {
      hasPendingAsk = true;
      const qs = row.toolInput?.questions || row.askQuestions;
      const firstQ = Array.isArray(qs) && qs[0]?.question ? qs[0].question : (row.toolInput?.question || '');
      askQuestion = stripMarkdownPreview(firstQ);
      askRequestId = row.askRequestId || row.toolId || row.id || '';
      askTurnId = row.turnId || '';
      askAt = parseMs(row.askCreatedAt || row.timestamp || row.createdAt);
    }

    if (isProcessing && !latestRunningToolName && !seenUserMessage
      && row.type === 'tool-use' && !row.hasResult && !row.isHistory
      && row.toolName && !INLINE_TOOL_NAMES.has(row.toolName)) {
      if (hasActiveTurnFilter ? (row.turnId && activeTurnIds.has(row.turnId)) : !hasExplicitActiveRoot) {
        latestRunningToolName = row.toolName;
      }
    }

    if (isUserBoundaryRow(row)) {
      seenUserMessage = true;
      if (!latestUserSnippet) {
        const cleaned = stripMarkdownPreview(row.content || row.text || '');
        const hasAttachments = Array.isArray(row.attachments) && row.attachments.length > 0;
        latestUserSnippet = cleaned || (hasAttachments ? '(attached files)' : '…');
        latestUserAt = parseMs(row.timestamp || row.createdAt);
      }
    }

    if (row.type === 'assistant') {
      const text = row.presentation?.summary || row.content || row.text || '';
      const cleaned = stripMarkdownPreview(text);
      if (cleaned) {
        const rowAt = parseMs(row.turnEndAt || row.timestamp || row.createdAt);
        const rowTurnId = row.turnId || '';
        if (!latestAssistantSnippet) {
          latestAssistantSnippet = cleaned;
          latestAssistantAt = rowAt;
          latestAssistantTurnId = rowTurnId;
        }
        // Only assistant rows AFTER the latest user message can be the response to the current turn.
        if (!seenUserMessage && !currentTurnAssistantSnippet) {
          currentTurnAssistantSnippet = cleaned;
          currentTurnAssistantAt = rowAt;
          currentTurnAssistantTurnId = rowTurnId;
          currentTurnAssistantAuthoritative = Boolean(
            row.isHistory === true
            || (row.status === 'completed' && row.turnEndReason === 'end_turn'),
          );
        }
        // While processing, only accept assistant rows that belong to the selected active root.
        // Never cross a newer user-message boundary or borrow an execution from another root.
        if (isProcessing && !liveTurnAssistantSnippet) {
          const isTerminalOrHistory = row.isHistory === true || TERMINAL_ASSISTANT_STATUSES.has(row.status);
          let belongsToSelectedRoot = false;
          if (hasActiveTurnFilter) {
            belongsToSelectedRoot = Boolean(rowTurnId && activeTurnIds.has(rowTurnId));
          } else if (!hasExplicitActiveRoot) {
            belongsToSelectedRoot = !seenUserMessage && !isTerminalOrHistory;
          }
          if (belongsToSelectedRoot) {
            liveTurnAssistantSnippet = cleaned;
            liveTurnAssistantAt = rowAt;
            liveTurnAssistantTurnId = rowTurnId;
            liveTurnAssistantStreaming = row.isStreaming === true;
          }
        }
      }
    }

    if (hasPendingAsk && latestAssistantSnippet && latestUserSnippet
      && (!isProcessing || liveTurnAssistantSnippet || !hasActiveTurnFilter)) break;
  }

  const latestSnippet = currentTurnAssistantSnippet || latestAssistantSnippet || latestUserSnippet;
  const latestAt = Math.max(latestAssistantAt, latestUserAt, askAt);
  return {
    hasPendingAsk,
    askQuestion,
    askRequestId,
    askTurnId,
    askAt,
    seenUserMessage,
    latestRunningToolName,
    currentTurnAssistantSnippet,
    currentTurnAssistantAt,
    currentTurnAssistantTurnId,
    currentTurnAssistantAuthoritative,
    liveTurnAssistantSnippet,
    liveTurnAssistantAt,
    liveTurnAssistantTurnId,
    liveTurnAssistantStreaming,
    latestAssistantSnippet,
    latestAssistantAt,
    latestAssistantTurnId,
    latestUserSnippet,
    latestUserAt,
    latestSnippet,
    latestAt,
  };
}

/**
 * Project every Agent in `chatStore.agents` with its real sessions, live status and snippets.
 */
export function projectAgentsForCosmos({ chatStore, sessionsStore, nowMs = Date.now(), isEn = false, t = null }) {
  const agents = Array.isArray(chatStore?.agents) ? chatStore.agents : [];
  const hasSidebarCatalog = Array.isArray(chatStore?.sidebarSessionCatalog);
  const catalog = hasSidebarCatalog
    ? chatStore.sidebarSessionCatalog
    : (Array.isArray(chatStore?.sessionCatalog) ? chatStore.sessionCatalog : []);
  const hiddenCatalog = Array.isArray(chatStore?.hiddenSessionCatalog) ? chatStore.hiddenSessionCatalog : [];
  const hiddenNativeKeys = new Set();
  for (const row of hiddenCatalog) {
    const ref = row?.routeRef;
    if (ref?.runtimeProvider === 'yeaft' && ref.agentId && ref.sessionId) {
      hiddenNativeKeys.add(`${ref.agentId}\u001f${ref.sessionId}`);
    }
  }
  const isLegacyCatalogMode = chatStore?.sessionCatalogProtocolSupported === false;
  const legacyInventoryAccepted = isLegacyCatalogMode
    && legacySidebarCatalogReady(chatStore)
    && chatStore?.sidebarSessionCatalogLoading !== true;
  const catalogAuthoritative = hasSidebarCatalog
    || chatStore?.sessionCatalogProtocolSupported === true
    || (isLegacyCatalogMode && !legacyInventoryAccepted)
    || chatStore?.sessionCatalogLoaded === true
    || hiddenCatalog.length > 0;
  const singleLegacyAgentId = legacyInventoryAccepted
    && agents.length === 1
    && agents[0]?.id
    && (!chatStore?.currentAgent || chatStore.currentAgent === agents[0].id)
    ? agents[0].id
    : '';
  const yeaftSessions = Array.isArray(sessionsStore?.sessionList)
    ? sessionsStore.sessionList
    : Object.values(sessionsStore?.sessions || {});
  const convIdByAgent = chatStore?.yeaftConversationIdsByAgent || {};
  const messagesMap = chatStore?.messagesMap || {};
  const replyPreviewByKey = chatStore?.yeaftSessionReplyPreviewByKey || {};
  const scheduledTaskNoticesBySession = new Map();
  for (const notice of (Array.isArray(chatStore?.scheduledTaskNotifications) ? chatStore.scheduledTaskNotifications : [])) {
    if (!notice?.agentId || !notice?.sessionId) continue;
    const sk = `${notice.agentId}\u001f${notice.sessionId}`;
    const prev = scheduledTaskNoticesBySession.get(sk);
    if (!prev || parseMs(notice.createdAt) >= parseMs(prev.createdAt)) {
      scheduledTaskNoticesBySession.set(sk, notice);
    }
  }

  const runningFallback = t ? t('cosmos.panel.runningFallback') : 'Working…';
  const waitingFallback = t ? t('cosmos.panel.waitingFallback') : 'Waiting for input';
  const { bySessionKey: projectBySessionKey } = buildSessionProjectLookup(chatStore?.sessionProjects || []);

  // Index sessionsStore details by `${agentId}\u001f${sessionId}`
  const detailByKey = new Map();
  for (const s of yeaftSessions) {
    if (!s?.id) continue;
    const aid = s.agentId || singleLegacyAgentId;
    if (aid) detailByKey.set(`${aid}\u001f${s.id}`, s);
  }

  const byAgentId = {};

  for (const agent of agents) {
    if (!agent?.id) continue;
    const agentId = agent.id;
    const online = agent.online === true;
    const convId = convIdByAgent[agentId] || null;
    const loadedMsgs = convId ? messagesMap[convId] : null;

    const mergedMap = new Map();

    // 1. Pull visible catalog rows owned by this Agent (Yeaft + CLI)
    for (const row of catalog) {
      if (row?.hidden === true) continue;
      const ref = row?.routeRef;
      if (!ref || ref.agentId !== agentId || !ref.sessionId) continue;
      if (ref.runtimeProvider === 'yeaft' && hiddenNativeKeys.has(`${agentId}\u001f${ref.sessionId}`)) continue;
      const key = `${ref.runtimeProvider}:${ref.sessionId}`;
      mergedMap.set(key, {
        id: ref.sessionId,
        agentId,
        runtimeProvider: ref.runtimeProvider,
        catalogKey: row.catalogKey,
        routeRef: ref,
        title: row.title || ref.sessionId,
        workDir: row.workDir || agent.workDir || '',
        updatedAt: parseMs(row.metadataUpdatedAt || row.createdAt),
        descriptor: row,
      });
    }

    // 2. Enrich visible native Yeaft rows from live sessionsStore.
    //    Keep sidebar/server catalog membership authoritative; only admit omitted
    //    ownerless rows (agentId == null) for an unambiguous single Agent once
    //    legacy inventory readiness and identity checks pass.
    for (const s of yeaftSessions) {
      if (!s?.id || s.hidden === true) continue;
      const isOwnerlessLegacyRow = !s.agentId && Boolean(singleLegacyAgentId);
      const ownerAgentId = s.agentId || singleLegacyAgentId;
      if (!ownerAgentId || ownerAgentId !== agentId) continue;
      if (hiddenNativeKeys.has(`${agentId}\u001f${s.id}`)) continue;
      const key = `yeaft:${s.id}`;
      const existing = mergedMap.get(key);
      if (catalogAuthoritative && !existing && !isOwnerlessLegacyRow) continue;
      const updatedMs = Math.max(
        existing?.updatedAt || 0,
        parseMs(s.latestActivityAt),
        parseMs(s.lastMessageAt),
        parseMs(s.updatedAt),
        parseMs(s.createdAt),
      );
      mergedMap.set(key, {
        id: s.id,
        agentId,
        runtimeProvider: 'yeaft',
        catalogKey: existing?.catalogKey || `yeaft:${agentId}:${s.id}`,
        routeRef: existing?.routeRef || { runtimeProvider: 'yeaft', agentId, sessionId: s.id },
        title: s.name || existing?.title || s.id,
        workDir: s.workDir || existing?.workDir || agent.workDir || '',
        updatedAt: updatedMs,
        descriptor: existing?.descriptor || {
          catalogKey: `yeaft:${agentId}:${s.id}`,
          runtimeProvider: 'yeaft',
          routeRef: { runtimeProvider: 'yeaft', agentId, sessionId: s.id },
          title: s.name || s.id,
          workDir: s.workDir || agent.workDir || '',
        },
        sessionDetail: s,
      });
    }

    const sessions = Array.from(mergedMap.values()).map((item) => {
      const detail = item.sessionDetail || detailByKey.get(`${agentId}\u001f${item.id}`) || null;
      const isYeaft = item.runtimeProvider === 'yeaft';
      const scheduledNotice = isYeaft
        ? (scheduledTaskNoticesBySession.get(`${agentId}\u001f${item.id}`) || null)
        : null;
      const isSessionUnread = isYeaft
        ? Boolean(chatStore?.isYeaftSessionUnread?.(item.id, agentId))
        : false;
      const isUnread = isYeaft
        ? Boolean(isSessionUnread || scheduledNotice)
        : false;
      const cachedPreview = isYeaft ? (replyPreviewByKey[item.catalogKey] || null) : null;
      const hasRuntimeTruth = isYeaft && hasAuthoritativeYeaftRuntime(chatStore, agentId, item.id, convId);
      const hasPendingSend = isYeaft && hasPendingOptimisticPreviewRoot(chatStore, item.catalogKey);
      const isVpProcessing = isYeaft
        ? Boolean(
          chatStore?.isYeaftSessionProcessing?.(item.id, agentId)
          || hasPendingSend
          || (!hasRuntimeTruth && (detail?.running || detail?.runningVpCount > 0)),
        )
        : Boolean(chatStore?.processingConversations?.[item.id]);

      const activeRoot = isYeaft && isVpProcessing
        ? selectActiveYeaftRoot(chatStore, agentId, item.id, convId, cachedPreview)
        : { rootId: null, turnIds: new Set(), hasExplicitRoot: false, isPendingOptimistic: false };
      const settledSelection = isYeaft && !isVpProcessing
        ? selectSettledYeaftRoot(chatStore, agentId, item.id, convId, cachedPreview)
        : null;
      const settledRoot = settledSelection?.kind === 'cached' ? settledSelection.root : null;
      const selectedRootId = isVpProcessing
        ? activeRoot.rootId
        : (settledRoot?.rootId || settledSelection?.rootId || null);

      const runningModelReentryTask = isYeaft
        ? findRunningModelReentryTask(chatStore, agentId, item.id, selectedRootId)
        : null;

      // Track non-reply terminal executions (route_forward / cancelled / errored) and
      // unverified snapshot-only settlements so transcript fallback never resurrects
      // handoff/aborted/interrupted prose as a finished answer.
      const nonReplyTurnIds = new Set();
      const snapshotSettledTurnIds = new Set();
      if (isYeaft && cachedPreview?.roots) {
        for (const root of Object.values(cachedPreview.roots)) {
          for (const ex of Object.values(root?.executions || {})) {
            if (!ex?.turnId) continue;
            if (ex.state === 'route_forward' || ex.state === 'cancelled' || ex.state === 'errored') {
              nonReplyTurnIds.add(ex.turnId);
            } else if (ex.state === 'snapshot_settled') {
              snapshotSettledTurnIds.add(ex.turnId);
            }
          }
        }
      }

      const msgInfo = isYeaft
        ? inspectLoadedMessages(loadedMsgs, item.id, {
          activeTurnIds: activeRoot.turnIds,
          hasExplicitActiveRoot: activeRoot.hasExplicitRoot,
          isProcessing: isVpProcessing,
        })
        : inspectLoadedMessages(messagesMap[item.id], null, { isProcessing: isVpProcessing });

      const cachedAskExpiresAt = parseMs(cachedPreview?.askExpiresAt);
      const cachedAskValid = Boolean(cachedPreview?.askQuestion)
        && !(cachedAskExpiresAt > 0 && nowMs >= cachedAskExpiresAt);
      const hasPendingAsk = msgInfo.hasPendingAsk || cachedAskValid;
      const askQuestion = msgInfo.askQuestion || (cachedAskValid ? cachedPreview.askQuestion : '');
      const askRequestId = msgInfo.askRequestId || (cachedAskValid ? (cachedPreview.askRequestId || '') : '');
      const askTurnId = msgInfo.askTurnId || (cachedAskValid ? (cachedPreview.askTurnId || '') : '');

      // Live preview strictly for the selected active root (never bleeds prior or parallel user turns).
      let liveReplyPreview = '';
      let liveReplyAt = 0;
      if (isVpProcessing) {
        let validCachedLive = '';
        let cachedLiveAt = 0;
        if (isYeaft && cachedPreview) {
          const rootsMap = cachedPreview.roots || {};
          const rootEntry = activeRoot.rootId ? rootsMap[activeRoot.rootId] : null;
          if (rootEntry && rootEntry.hasLiveExecution) {
            let bestExec = null;
            for (const ex of Object.values(rootEntry.executions || {})) {
              if (!ex || ex.state !== 'running' || !ex.text) continue;
              if (activeRoot.turnIds.size > 0) {
                if (!ex.turnId || !activeRoot.turnIds.has(ex.turnId)) continue;
              } else if (ex.turnId) {
                // Never treat an empty active-ID set as permission to reuse an unconfirmed turnId's live text.
                continue;
              }
              if (!bestExec || (ex.seq || 0) >= (bestExec.seq || 0)) bestExec = ex;
            }
            if (bestExec) {
              validCachedLive = bestExec.text;
              cachedLiveAt = parseMs(bestExec.at || cachedPreview.updatedAt);
            }
          } else if (Object.keys(rootsMap).length === 0 && cachedPreview.liveText) {
            // Backward-compatible legacy flat preview entry without `roots`.
            const turnConfirmed = activeRoot.turnIds.size > 0
              ? Boolean(cachedPreview.liveTurnId && activeRoot.turnIds.has(cachedPreview.liveTurnId))
              : (!cachedPreview.liveTurnId && !activeRoot.hasExplicitRoot);
            if (turnConfirmed) {
              validCachedLive = cachedPreview.liveText;
              cachedLiveAt = parseMs(cachedPreview.liveAt || cachedPreview.updatedAt);
            }
          }
        }
        const validMsgLive = msgInfo.liveTurnAssistantSnippet;
        const msgLiveAt = validMsgLive ? msgInfo.liveTurnAssistantAt : 0;
        const useCachedLive = Boolean(validCachedLive) && (!validMsgLive || cachedLiveAt >= msgLiveAt);
        liveReplyPreview = useCachedLive ? validCachedLive : validMsgLive;
        liveReplyAt = useCachedLive ? cachedLiveAt : msgLiveAt;
      }

      // A stop/failure does not create a reply. Only restore an explicitly unread,
      // completed reply, and never jump over a newer potentially successful settlement.
      const latestCachedRoot = cachedPreview?.roots?.[cachedPreview.latestRootId];
      const latestExecutions = Object.values(latestCachedRoot?.executions || {});
      const stoppedAfterCachedReply = settledRoot && latestCachedRoot?.rootId !== settledRoot.rootId
        && latestCachedRoot?.seq > settledRoot.seq && latestExecutions.length > 0
        && latestExecutions.every(ex => NON_REPLY_END_STATES.has(ex.state));
      const priorSelection = settledSelection?.nonReply
        ? selectSettledYeaftRoot(chatStore, agentId, item.id, convId, cachedPreview, { skipNonReplies: true })
        : (stoppedAfterCachedReply ? settledSelection : null);
      const priorUnreadReply = isSessionUnread && priorSelection?.kind === 'cached'
        && priorSelection.root.unreadReply ? priorSelection.root : null;

      // Otherwise, the reply must belong to the newest settled root (even a successful empty turn).
      const msgTranscriptEligible = Boolean(
        msgInfo.currentTurnAssistantSnippet
        && (!msgInfo.currentTurnAssistantTurnId || !nonReplyTurnIds.has(msgInfo.currentTurnAssistantTurnId))
        && (!msgInfo.currentTurnAssistantTurnId
          || !snapshotSettledTurnIds.has(msgInfo.currentTurnAssistantTurnId)
          || msgInfo.currentTurnAssistantAuthoritative),
      );
      let replyPreview = '';
      let replyAt = 0;
      if (isVpProcessing) {
        replyPreview = liveReplyPreview;
        replyAt = liveReplyAt;
      } else if (priorUnreadReply) {
        replyPreview = priorUnreadReply.finalizedText;
        replyAt = parseMs(priorUnreadReply.finalizedAt);
      } else if (stoppedAfterCachedReply) {
        // A later unread flag (e.g. scheduled task notice) does not make the old reply unread again.
        replyAt = parseMs(settledRoot.finalizedAt);
      } else if (isYeaft && settledSelection?.kind === 'uncached_snapshot') {
        // Newer uncached settled root beat cached roots: NEVER fall back to older `cachedPreview.text`.
        // Scope transcript lookup strictly to this root's completed execution IDs.
        const matchesSnapshotTurn = !settledSelection.nonReply && msgTranscriptEligible
          && (settledSelection.turnIds.size > 0
            ? Boolean(msgInfo.currentTurnAssistantTurnId && settledSelection.turnIds.has(msgInfo.currentTurnAssistantTurnId))
            : !msgInfo.currentTurnAssistantTurnId);
        if (matchesSnapshotTurn) {
          replyPreview = msgInfo.currentTurnAssistantSnippet;
          replyAt = msgInfo.currentTurnAssistantAt || settledSelection.endedAt;
        } else {
          replyPreview = '';
          replyAt = settledSelection.endedAt;
        }
      } else if (isYeaft && settledRoot) {
        if (settledRoot.finalizedEmpty) {
          replyPreview = '';
          replyAt = parseMs(settledRoot.finalizedAt || cachedPreview?.at);
        } else {
          const rootText = settledRoot.finalizedText || '';
          const rootAt = parseMs(settledRoot.finalizedAt || cachedPreview?.at);
          const rootExecTurnIds = new Set(
            Object.values(settledRoot.executions || {})
              .filter((ex) => ex?.state === 'completed' && ex.turnId)
              .map((ex) => ex.turnId),
          );
          const rootBelongsToPriorUserTurn = Boolean(
            msgInfo.seenUserMessage
            && !msgInfo.currentTurnAssistantSnippet
            && msgInfo.latestAssistantTurnId
            && rootExecTurnIds.has(msgInfo.latestAssistantTurnId),
          );
          if (rootText && !rootBelongsToPriorUserTurn) {
            replyPreview = rootText;
            replyAt = rootAt;
          } else if (msgTranscriptEligible
            && (!msgInfo.currentTurnAssistantTurnId || rootExecTurnIds.size === 0 || rootExecTurnIds.has(msgInfo.currentTurnAssistantTurnId))) {
            replyPreview = msgInfo.currentTurnAssistantSnippet;
            replyAt = msgInfo.currentTurnAssistantAt;
          }
        }
      } else {
        const emptyTurnBlocksMsg = Boolean(
          isYeaft
          && cachedPreview?.finalizedEmptyTurnId
          && (
            !msgInfo.currentTurnAssistantSnippet
            || (msgInfo.currentTurnAssistantTurnId && msgInfo.currentTurnAssistantTurnId !== cachedPreview.finalizedEmptyTurnId)
          ),
        );
        if (emptyTurnBlocksMsg) {
          replyPreview = '';
          replyAt = parseMs(cachedPreview?.at);
        } else {
          const cachedReplyText = cachedPreview?.text || '';
          const cachedReplyAt = parseMs(cachedPreview?.at);
          const cachedBelongsToPriorTurn = Boolean(
            msgInfo.seenUserMessage
            && !msgInfo.currentTurnAssistantSnippet
            && (
              (cachedPreview?.turnId && msgInfo.latestAssistantTurnId && cachedPreview.turnId === msgInfo.latestAssistantTurnId)
              || (cachedPreview?.inFlight && !cachedPreview?.liveText)
              || (msgInfo.latestUserAt > 0 && cachedReplyAt > 0 && cachedReplyAt < msgInfo.latestUserAt)
            ),
          );
          const validCachedReply = cachedReplyText && !cachedBelongsToPriorTurn ? cachedReplyText : '';
          const msgReply = msgTranscriptEligible ? msgInfo.currentTurnAssistantSnippet : '';
          const useCachedReply = Boolean(validCachedReply)
            && (!msgReply || cachedReplyAt >= msgInfo.currentTurnAssistantAt);
          replyPreview = useCachedReply ? validCachedReply : msgReply;
          replyAt = useCachedReply ? cachedReplyAt : (msgReply ? msgInfo.currentTurnAssistantAt : 0);
        }
      }

      // Gate background model_reentry task liveness strictly on unread reply evidence
      // for the selected root (never conflating scheduled-task notices that also set
      // Classic `yeaftUnreadSessionKeys` with an unread VP reply).
      const hasCachedRoots = Boolean(isYeaft && cachedPreview?.roots && Object.keys(cachedPreview.roots).length > 0);
      const hasUnreadFinalizedReply = Boolean(
        isSessionUnread
        && replyPreview
        && (!settledRoot || !settledRoot.finalizedEmpty)
        && (hasCachedRoots
          ? Boolean((priorUnreadReply || settledRoot)?.unreadReply)
          : !scheduledNotice),
      );
      const runningTaskOwnsWaitingState = Boolean(
        !isVpProcessing
        && runningModelReentryTask
        && !hasUnreadFinalizedReply,
      );
      const isProcessing = isVpProcessing || runningTaskOwnsWaitingState;
      if (runningTaskOwnsWaitingState) {
        liveReplyPreview = '';
        liveReplyAt = 0;
        replyPreview = '';
        replyAt = 0;
      }

      const isCancelling = Boolean(
        isYeaft
        && isVpProcessing
        && !activeRoot.isPendingOptimistic
        && isSelectedRootCancelling(chatStore, {
          agentId,
          sessionId: item.id,
          convId,
          activeRootId: selectedRootId,
          activeTurnIds: activeRoot.turnIds,
        }),
      );

      const runningStatusText = isProcessing
        ? resolveRunningStatusText(chatStore, {
          agentId,
          sessionId: item.id,
          isYeaft,
          convId: isYeaft ? convId : item.id,
          activeRootId: selectedRootId,
          activeTurnIds: activeRoot.turnIds,
          isPendingOptimistic: activeRoot.isPendingOptimistic,
          msgInfo,
          runningTask: runningModelReentryTask,
          isEn,
          t,
        })
        : '';

      const status = hasPendingAsk ? 'waiting' : (isProcessing ? 'running' : 'done');
      const updatedMs = Math.max(
        item.updatedAt,
        msgInfo.latestAt,
        replyAt,
        parseMs(cachedPreview?.askAt),
        parseMs(scheduledNotice?.createdAt),
      );
      const snippet = hasPendingAsk
        ? (askQuestion || waitingFallback)
        : (isProcessing
          ? (isCancelling
            ? (runningStatusText || runningFallback)
            : (liveReplyPreview || runningStatusText || runningFallback))
          : (replyPreview
            || msgInfo.latestSnippet
            || (shortenPath(item.workDir || '') || item.title)));

      const projectEntry = isYeaft
        ? projectBySessionKey.get(`${agentId}\u001f${item.id}`) || null
        : null;

      return {
        ...item,
        status,
        isCancelling,
        unread: isUnread,
        updatedAt: updatedMs,
        updatedLabel: formatRelativeTime(updatedMs, nowMs, isEn),
        summary: snippet,
        replyPreview,
        replyAt,
        liveReplyPreview,
        runningStatusText,
        askQuestion,
        askRequestId,
        askTurnId,
        scheduledNotice,
        sceneId: detail?.sceneId || null,
        projectId: projectEntry?.project?.id || null,
        projectName: projectEntry?.project?.name || '',
        projectPath: projectEntry?.pathLabel || '',
      };
    });

    const rank = { waiting: 0, running: 1, done: 2 };
    sessions.sort((a, b) => {
      const ra = rank[a.status] ?? 2;
      const rb = rank[b.status] ?? 2;
      if (ra !== rb) return ra - rb;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    const liveSessions = sessions.filter((s) => s.status === 'waiting' || s.status === 'running');
    const unreadSessions = sessions.filter((s) => s.unread && s.status !== 'waiting' && s.status !== 'running');
    const attentionCount = sessions.filter((s) => s.status === 'waiting' || (s.unread && s.status !== 'running')).length;
    const hasWaiting = liveSessions.some((s) => s.status === 'waiting');
    const hasRunning = liveSessions.some((s) => s.status === 'running');
    const status = !online ? 'offline' : (hasWaiting ? 'waiting' : (hasRunning ? 'running' : 'idle'));

    byAgentId[agentId] = {
      id: agentId,
      name: agent.name || agentId,
      online,
      status,
      workDir: agent.workDir || '',
      folder: shortenPath(agent.workDir || ''),
      capabilities: Array.isArray(agent.capabilities) ? agent.capabilities : [],
      supportsAutoRoute: Array.isArray(agent.capabilities) && agent.capabilities.includes('session_auto_route'),
      sessions,
      liveSessions,
      unreadSessions,
      unreadCount: unreadSessions.length,
      attentionCount,
      hasUnread: unreadSessions.length > 0,
      raw: agent,
    };
  }

  return byAgentId;
}
