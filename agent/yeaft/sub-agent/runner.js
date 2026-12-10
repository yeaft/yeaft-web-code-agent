/**
 * runner.js — Sub-agent execution driver.
 *
 * Lifecycle (per agent record in the global registry from `tools/agent.js`):
 *
 *   created → running ↔ idle (mission turn finished, awaiting parent feedback)
 *                ↘
 *                  → completed (terminal — budget cutoff with partial output)
 *                  → failed    (terminal — adapter/stream error)
 *                  → closed    (terminal — CloseAgent or clean finally{} drain)
 *                  → abandoned (terminal — idle watchdog tripped)
 *
 * Each sub-agent owns:
 *   - its own Engine instance (shares parent adapter/trace/config/stores)
 *   - its own ToolRegistry: parent's minus the orchestration tools
 *   - its own messages buffer (`agent.engineMessages`) so a turn can resume
 *     after PromptAgent
 *   - a durable output log at ~/.yeaft/sub-agents/<agentId>.log mirroring
 *     every onEvent (see output-log.js)
 *   - a liveness snapshot (toolUseCount, usageTokens, outputChars, lastEventAt, …) the
 *     parent reads through WaitAgent / ListAgents
 *
 * The runner is fire-and-forget: `startSubAgent(agent, deps)` schedules a
 * microtask that drives the loop and returns immediately. Parents observe
 * via `WaitAgent` (which now returns a structured envelope with status,
 * liveness, mid-stream preview, outputFile path) or via `deps.onEvent` for
 * live UI streaming.
 *
 * Terminal transitions ALWAYS:
 *   1. enqueue a sub-agent notification (see notifications.js) so the
 *      parent engine surfaces it on the next user turn even if the
 *      parent forgot to call WaitAgent;
 *   2. close the output log file;
 *   3. emit a `sub_agent_status` event with the terminal status;
 *   4. release the subEngine reference for GC.
 */

import { Engine } from '../engine.js';
import { ObservedTokenUsage } from '../llm/usage-accounting.js';
import { snapshotEffortDecision } from '../effort.js';
import { getModelInfo, parseModelRef, resolveContextWindow, resolveMaxOutputTokens } from '../models.js';
import { SubAgentToolRegistry, resolveSubAgentBudget, createExecutionStats } from './execution-control.js';
import { getPersona } from '../personas.js';
import { RESTRICTED_TOOLS, createChildToolPolicy } from './tool-access.js';
import { buildSpawnedPreamble } from './spawned-prompt.js';
import { resolveSubAgentSelection } from './selection.js';
import { STATUS, isTerminalAgentStatus } from './status.js';
import { describeAgentOutcome } from './outcome.js';
import { createOutputLog } from './output-log.js';
import { makeLiveness, bumpLivenessFromEvent } from './liveness.js';
import { consumeNotificationForAgent, enqueueTerminalNotification } from './notifications.js';
// NOTE: tickAgent lives in `../tools/agent.js`, which itself imports this
// module (startSubAgent). To avoid the ES-module circular-import gotcha
// where one side sees an undefined export at module-init time, we import
// tickAgent dynamically inside the driver at first use. The cost is one
// `await import(...)` per sub-agent lifetime — negligible — and the
// benefit is that either module can be loaded first without ordering
// hazards.
let _tickAgent = null;
async function loadTickAgent() {
  if (_tickAgent) return _tickAgent;
  const mod = await import('../tools/agent.js');
  _tickAgent = mod.tickAgent;
  return _tickAgent;
}

/** Retained idle agents have no implicit lifetime deadline. */
const IDLE_ABANDON_MS = 0;

/** Cap on agent.lastResult (mid-stream preview) — keeps memory bounded. */
const LAST_RESULT_MAX_CHARS = 8 * 1024;

/**
 * Build a child ToolRegistry by copying every tool from the parent
 * registry except those in RESTRICTED_TOOLS.
 *
 * @param {ToolRegistry|null} parentRegistry
 * @returns {ToolRegistry}
 */
export function buildChildToolRegistry(parentRegistry, { agent = null } = {}) {
  const policy = createChildToolPolicy(parentRegistry, agent);
  const child = new SubAgentToolRegistry({ agent, allows: policy.allows, isPolicyBlocked: policy.isPolicyBlocked });
  policy.refresh(child);
  if (agent) agent.refreshToolPolicy = () => policy.refresh(child);
  return child;
}

/**
 * Public read-only check — used by tests and callers that want to
 * sanity-check the constraint without poking the registry.
 */
export function isRestrictedToolName(name) {
  return RESTRICTED_TOOLS.has(name);
}

/**
 * Fire-and-forget: kick off the sub-agent loop. Mutates `agent` in place
 * (status, result, error, engineMessages, abortController, outputLog,
 * liveness).
 *
 * @param {object} agent — record from getAgentRegistry()
 * @param {{
 *   adapter: object,
 *   trace: object,
 *   config: object,
 *   conversationStore?: object,
 *   memoryIndex?: object,
 *   memoryStore?: object,
 *   memoryShardStore?: object,
 *   parentToolRegistry?: ToolRegistry,
 *   skillManager?: object,
 *   mcpManager?: object,
 *   yeaftDir?: string,
 *   parentName?: string,
 *   parentVpId?: string,
 *   childVpId?: string,             // optional host ownership; Session defaults unchanged
 *   parentSessionId?: string|null,
 *   projectSessionIds?: string[],
 *   projectLabel?: string,
 *   projectInstruction?: string,
 *   parentThreadId?: string|null,
 *   parentVpPersona?: object,
 *   toolStats?: object,
 *   onEvent?: (agentId: string, evt: object) => void,
 *   language?: 'en'|'zh',
 *   subAgentLogDir?: string,
 *   idleAbandonMs?: number,
 * }} deps
 */
export function startSubAgent(agent, deps = {}) {
  if (!agent || typeof agent !== 'object') return;
  if (agent.__driverStarted) return; // idempotent
  agent.__driverStarted = true;
  // Re-freeze restored JSON snapshots; never consult live parent config here.
  agent.parentEffortDecision = snapshotEffortDecision(agent.parentEffortDecision);

  let subEngine = null;
  let outputLog = null;
  try {
    // Build sub-engine wired to the parent's adapter/config but with a
    // restricted toolset. We DO NOT pass a conversationStore: sub-agent
    // turns must not pollute the user-facing conversation history. Dream
    // runtime recall remains disabled for sub-agents as it is for Sessions.
    agent.budget = resolveSubAgentBudget(agent.budget);
    agent.execution = agent.execution || createExecutionStats();
    const childRegistry = buildChildToolRegistry(deps.parentToolRegistry, { agent });
    const persona = agent.personaData || getPersona(agent.persona) || null;
    const resolvedSelection = agent.selection || resolveSubAgentSelection({
      requestedModel: agent.requestedModel ?? null,
      requestedEffort: agent.requestedEffort ?? null,
      requestedScene: agent.requestedScene ?? null,
      personaId: agent.persona ?? null,
      personaData: persona,
      config: deps.config || null,
      parentModel: deps.parentModel || deps.config?.model || null,
      parentSceneId: deps.parentVpPersona?.sceneId ?? null,
    });
    if (!resolvedSelection.ok) {
      throw new Error(resolvedSelection.error || 'Invalid sub-agent model/effort/scene selection');
    }
    agent.selection = resolvedSelection;
    agent.model = resolvedSelection.model || deps.config?.model || null;
    agent.modelSource = resolvedSelection.modelSource || 'inherited';
    agent.effort = resolvedSelection.effort || null;
    agent.effortSource = resolvedSelection.effortSource || 'inherited';
    agent.scene = resolvedSelection.sceneId || null;
    agent.sceneSource = resolvedSelection.sceneSource || 'none';

    const childConfig = {
      ...deps.config,
      _readOnly: true,
      _gitReadAlwaysVisible: persona?.id === 'reviewer' || persona?.id === 'designer',
    };
    if (agent.model && agent.model !== childConfig.model) {
      const parsedChildModel = parseModelRef(agent.model);
      const modelEntry = resolvedSelection.modelEntry
        || childConfig.availableModels?.find(entry => entry.ref === agent.model || entry.id === parsedChildModel.modelId)
        || null;
      const childModelInfo = getModelInfo(parsedChildModel.modelId, modelEntry) || null;
      const parentModelId = parseModelRef(deps.config?.model || deps.config?.primaryModel || '').modelId;
      const parentDefaultMaxOutput = parentModelId
        ? resolveMaxOutputTokens(parentModelId, {
            modelInfo: deps.config?.modelInfo,
            availableModels: deps.config?.availableModels,
          })
        : null;
      const explicitOutputCap = Number.isFinite(deps.config?.maxOutputTokens) && deps.config.maxOutputTokens > 0
        && (!Number.isFinite(parentDefaultMaxOutput) || deps.config.maxOutputTokens < parentDefaultMaxOutput)
        ? Math.floor(deps.config.maxOutputTokens)
        : null;
      childConfig.model = agent.model;
      childConfig.primaryModel = agent.model;
      childConfig.modelInfo = childModelInfo;
      const modelMaxOutput = resolveMaxOutputTokens(parsedChildModel.modelId, {
        modelInfo: childModelInfo,
        availableModels: childConfig.availableModels,
      });
      childConfig.maxContextTokens = resolveContextWindow(parsedChildModel.modelId, {
        modelInfo: childModelInfo,
        availableModels: childConfig.availableModels,
      });
      childConfig.maxOutputTokens = explicitOutputCap !== null
        ? Math.min(explicitOutputCap, modelMaxOutput)
        : modelMaxOutput;
    }
    if (resolvedSelection.modelSource === 'explicit' || resolvedSelection.modelSource === 'scene-config') {
      // A selected route must not silently fall back to an unrelated parent
      // fallbackModel on transient provider retry exhaustion.
      childConfig.fallbackModel = null;
    }
    // A child never inherits a Session's modelEffort setting directly. The
    // query resolves the delegation target against each actual provider route.
    childConfig.modelEffort = null;

    subEngine = new Engine({
      adapter: deps.adapter,
      trace: deps.trace,
      config: childConfig,
      conversationStore: null,
      memoryIndex: null,
      memoryStore: null,
      memoryShardStore: null,
      toolRegistry: childRegistry,
      skillManager: deps.skillManager || null,
      mcpManager: deps.mcpManager || null,
      yeaftDir: deps.yeaftDir || null,
      managedCliReady: deps.managedCliReady || null,
      toolStats: deps.toolStats || null,
      taskManager: deps.taskManager || null,
      vpId: deps.childVpId || null,
    });
    // Same-turn result plumbing: inherit the parent's coordinator so any
    // result-producing child task launched from this sub-agent uses the shared
    // owner map. Persistent shell tasks remain status-only and do not register.
    if (deps.asyncTaskCoordinator && typeof subEngine.setAsyncTaskCoordinator === 'function') {
      subEngine.setAsyncTaskCoordinator(deps.asyncTaskCoordinator);
    }

    agent.subEngine = subEngine;
    agent.engineMessages = agent.engineMessages || [];
    agent.liveness = agent.liveness || makeLiveness();
    // Preserve tool-boundary ownership when host deps omit caller identifiers.
    agent.parentVpId = agent.parentVpId || deps.parentVpId || null;
    agent.parentSessionId = agent.parentSessionId || deps.parentSessionId || null;
    agent.parentThreadId = agent.parentThreadId || deps.parentThreadId || 'main';
    outputLog = createOutputLog(agent.id, deps.subAgentLogDir);
    agent.outputLog = outputLog;
    agent.outputFile = outputLog.path;
    if (agent.taskId && deps.taskManager && agent.parentSessionId) {
      try { deps.taskManager.setTaskLogPath(agent.parentSessionId, agent.taskId, agent.outputFile); } catch { /* ignore */ }
    }
    outputLog.write({
      type: 'sub_agent_spawned',
      agentId: agent.id,
      agentName: agent.name,
      mission: agent.mission || agent.task || '',
      persona: agent.persona || null,
      scene: agent.scene || null,
      model: agent.model || null,
      modelSource: agent.modelSource || null,
      effort: agent.effort || null,
      effortSource: agent.effortSource || null,
      parentEffortDecision: agent.parentEffortDecision,
    });

    // Compose the system-prompt-overlay we want injected.
    const preamble = buildSpawnedPreamble({
      parentName: deps.parentName || 'parent',
      parentVpId: deps.parentVpId || null,
      agentName: agent.name,
      mission: (agent.mission || agent.task || '') + (agent.baseline ? `\n\nWorkspace baseline: ${agent.baseline}` : ''),
      expectedOutput: agent.expected_output,
      presetPrompt: persona?.systemPrompt,
      sceneId: agent.scene || null,
      budget: agent.budget,
      allowTools: agent.allowTools || [],
      language: deps.language ?? deps.config?.language ?? 'en',
    });

    const baseVpPersona =
      deps.parentVpPersona && typeof deps.parentVpPersona === 'object'
        ? { ...deps.parentVpPersona }
        : {};
    if (agent.scene) {
      baseVpPersona.sceneId = agent.scene;
    } else {
      delete baseVpPersona.sceneId;
    }
    // Keep the spawned-agent contract outside the inherited VP soul. Stock
    // souls can contain bilingual section markers, and persona rendering selects
    // one language section before provider dispatch; appending the preamble to
    // that source can therefore discard the child identity and mission. The
    // prompt renderer appends this runtime-only block after soul selection.
    baseVpPersona.runtimePreamble = preamble.trim();
    if (!baseVpPersona.displayName || !String(baseVpPersona.displayName).trim()) {
      baseVpPersona.displayName = `${deps.parentName || 'Parent'}/${agent.name || 'sub-agent'}`;
    }
    baseVpPersona.subAgent = {
      parentVpId: deps.parentVpId || null,
      agentId: agent.id,
      agentName: agent.name,
      sceneId: agent.scene || null,
    };

    agent.subVpPersona = baseVpPersona;

    // Background driver — pumps queued user messages through engine.query
    // turn by turn until the agent reaches a terminal state.
    // Terminal status can precede resource cleanup. Hosts that own detached
    // execution await this promise before reporting cancellation/shutdown joined.
    agent.driverPromise = driveSubAgent(agent, subEngine, baseVpPersona, deps).catch((err) => {
      // The driver normally handles its own failures (stream try/catch +
      // terminal transition). This .catch covers genuinely unexpected
      // throws between turns (e.g. inside dequeueNextUserPrompt) so we
      // never leave a zombie record without a terminal status.
      if (isTerminalAgentStatus(agent.status)) return;
      transitionTerminal(agent, STATUS.FAILED, {
        error: err && err.message ? err.message : String(err),
        diagnostic: 'driver_error',
        deps,
      });
    });
  } catch (err) {
    // Startup is transactional. Nothing owns these resources until the driver
    // promise has been scheduled; a synchronous failure must leave the record
    // restartable and release every partially-created handle.
    try { outputLog?.close(); } catch { /* best-effort rollback */ }
    try { subEngine?.retireAsyncTasks?.('sub_agent_startup_failed', { rescue: false }); } catch { /* best-effort rollback */ }
    agent.outputLog = null;
    agent.outputFile = null;
    agent.subEngine = null;
    agent.subVpPersona = null;
    agent.refreshToolPolicy = null;
    agent.__driverStarted = false;
    throw err;
  }
}

/**
 * Drive one mission turn at a time. Each iteration:
 *   1. Pull the next pending user message from the queue (or, on first
 *      turn, the mission itself).
 *   2. Run engine.query, forwarding every event to deps.onEvent (tagged
 *      with agentId) AND mirroring to the output log AND updating
 *      liveness + lastResult.
 *   3. Stash the final assistant text on agent.result, tickAgent for
 *      budget enforcement, mark idle.
 *   4. Wait for PromptAgent or CloseAgent. An idle abandonment timeout is
 *      available only when the embedding caller explicitly configures one.
 */
function buildWallTimeBudgetResult(agent, reason) {
  return {
    status: 'budget_exceeded',
    outcome: 'incomplete',
    complete: false,
    partial_output: agent.partial_output || agent.lastResult
      || (typeof agent.result === 'string' ? agent.result : agent.result?.partial_output) || '',
    reason,
    usage: { ...(agent.usage || {}) },
  };
}

function stopForBudget(agent, reason) {
  if (agent.budgetStopReason || isTerminalAgentStatus(agent.status)) return;
  agent.budgetStopReason = reason;
  agent.result = buildWallTimeBudgetResult(agent, reason);
  agent.partial_output = agent.result.partial_output || '';
  agent.abortController?.abort(reason);
}

function armWallTimeWatchdog(agent, deps) {
  const wallTimeMs = agent?.budget?.wall_time_ms;
  if (typeof wallTimeMs !== 'number' || !Number.isFinite(wallTimeMs) || wallTimeMs <= 0) {
    return null;
  }
  const startedAt = agent.usage?.startedAt || Date.now();
  const remainingMs = Math.max(0, startedAt + wallTimeMs - Date.now());
  const timer = setTimeout(() => {
    if (isTerminalAgentStatus(agent.status)) return;
    // Node timers above 2^31-1 overflow to 1ms. Large explicit ceilings are
    // chunked without changing the original deadline.
    if (Date.now() < startedAt + agent.budget.wall_time_ms) {
      agent.rearmWallTimeWatchdog?.();
      return;
    }
    const reason = `wall_time_ms (${agent.budget.wall_time_ms}) exceeded`;
    agent.result = buildWallTimeBudgetResult(agent, reason);
    agent.partial_output = agent.result.partial_output || '';
    if (agent.abortController && !agent.abortController.signal.aborted) {
      try { agent.abortController.abort(reason); } catch { /* ignore */ }
    }
    transitionTerminal(agent, STATUS.COMPLETED, {
      error: reason,
      diagnostic: 'wall_time_watchdog',
      deps,
    });
  }, Math.min(remainingMs, 2 ** 31 - 1));
  timer.unref?.();
  return timer;
}

async function driveSubAgent(agent, subEngine, vpPersona, deps) {
  const onEvent = typeof deps.onEvent === 'function' ? deps.onEvent : null;
  let wallTimeWatchdog = null;
  agent.rearmWallTimeWatchdog = () => {
    if (wallTimeWatchdog) clearTimeout(wallTimeWatchdog);
    wallTimeWatchdog = armWallTimeWatchdog(agent, deps);
  };
  agent.rearmWallTimeWatchdog();
  const idleAbandonMs = Number.isFinite(deps.idleAbandonMs) && deps.idleAbandonMs > 0
    ? deps.idleAbandonMs : IDLE_ABANDON_MS;

  const wrapEvt = (evt) => ({
    ...evt,
    agentId: agent.id,
    agentName: agent.name,
    parentSessionId: agent.parentSessionId || deps.parentSessionId || null,
    parentVpId: agent.parentVpId || deps.parentVpId || null,
    parentThreadId: agent.parentThreadId || deps.parentThreadId || 'main',
  });
  let lastTaskLogRefreshAt = 0;
  const refreshTaskLog = ({ force = false } = {}) => {
    if (!agent.taskId || !deps.taskManager || !agent.parentSessionId) return;
    const now = Date.now();
    if (!force && now - lastTaskLogRefreshAt < 250) return;
    lastTaskLogRefreshAt = now;
    try { deps.taskManager.refreshTaskLog(agent.parentSessionId, agent.taskId); } catch { /* ignore */ }
  };

  const emit = (evt) => {
    const wrapped = wrapEvt(evt);
    try { agent.outputLog?.write(wrapped); } catch { /* ignore log failures */ }
    refreshTaskLog({ force: true });
    if (onEvent) {
      try { onEvent(agent.id, wrapped); } catch { /* ignore listener errors */ }
    }
  };

  const dequeueNextUserPrompt = () => {
    if (agent.finalizationRequested && !agent.finalizationStarted) {
      agent.finalizationStarted = true;
      const onUsage = agent.onFinalizationUsage;
      delete agent.onFinalizationUsage;
      return {
        onUsage,
        // The parent's reason is audit evidence, not a child prompt. The
        // registry supplies the authenticated control instruction separately.
        prompt: 'Return the requested evidence-only final report; identify any unchecked scope.',
        finalization: true,
        parentEffortDecision: snapshotEffortDecision(agent.parentEffortDecision),
        projectSessionIds: Array.isArray(deps.projectSessionIds) ? deps.projectSessionIds.slice() : [],
        projectLabel: typeof deps.projectLabel === 'string' ? deps.projectLabel : '',
        projectInstruction: typeof deps.projectInstruction === 'string' ? deps.projectInstruction : '',
      };
    }
    if (!Array.isArray(agent.pendingPrompts)) agent.pendingPrompts = [];
    const entry = agent.pendingPrompts.shift();
    if (!entry) return null;
    if (typeof entry === 'string') {
      return {
        prompt: entry,
        parentEffortDecision: snapshotEffortDecision(agent.parentEffortDecision),
        projectSessionIds: Array.isArray(deps.projectSessionIds)
          ? deps.projectSessionIds.slice()
          : [],
        projectLabel: typeof deps.projectLabel === 'string'
          ? deps.projectLabel
          : '',
        projectInstruction: typeof deps.projectInstruction === 'string'
          ? deps.projectInstruction
          : '',
      };
    }
    if (!entry || typeof entry !== 'object' || typeof entry.prompt !== 'string') return null;
    return {
      prompt: entry.prompt,
      onUsage: entry.onUsage,
      parentEffortDecision: snapshotEffortDecision(entry.parentEffortDecision ?? agent.parentEffortDecision),
      projectSessionIds: Array.isArray(entry.projectSessionIds)
        ? entry.projectSessionIds.slice()
        : [],
      projectLabel: typeof entry.projectLabel === 'string'
        ? entry.projectLabel
        : '',
      projectInstruction: typeof entry.projectInstruction === 'string'
        ? entry.projectInstruction
        : '',
    };
  };

  try {
    // Seed: mission becomes the first user prompt.
    if (!agent.pendingPrompts) agent.pendingPrompts = [];
    if (agent.mission && !agent.__missionSeeded) {
      agent.pendingPrompts.push({
        prompt: agent.mission,
        onUsage: agent.onMissionUsage,
        parentEffortDecision: agent.parentEffortDecision,
        projectSessionIds: Array.isArray(deps.projectSessionIds)
          ? deps.projectSessionIds.slice()
          : [],
        projectLabel: typeof deps.projectLabel === 'string' ? deps.projectLabel : '',
        projectInstruction: typeof deps.projectInstruction === 'string'
          ? deps.projectInstruction
          : '',
      });
      agent.__missionSeeded = true;
      delete agent.onMissionUsage;
    }

    agent.status = STATUS.RUNNING;
    emit({ type: 'sub_agent_status', status: STATUS.RUNNING });

    while (!isTerminalAgentStatus(agent.status)) {
      const queuedPrompt = dequeueNextUserPrompt();
      if (!queuedPrompt) {
        // No queued work — retain the agent for PromptAgent / CloseAgent.
        // A caller-provided idleAbandonMs may opt into automatic cleanup.
        agent.status = STATUS.IDLE;
        agent.idleSince = Date.now();
        emit({ type: 'sub_agent_status', status: STATUS.IDLE });
        if (agent.result || agent.lastResult) {
          try {
            enqueueTerminalNotification({
              agentId: agent.id,
              agentName: agent.name,
              status: STATUS.IDLE,
              result: typeof agent.result === 'string' ? agent.result : (agent.lastResult || ''),
              error: null,
              outputFile: agent.outputFile || null,
              turns: agent.usage?.turns || 0,
              parentVpId: agent.parentVpId || deps.parentVpId || null,
              parentSessionId: agent.parentSessionId || deps.parentSessionId || null,
            });
          } catch { /* best-effort notification */ }
        }

        const reason = await waitUntilResumed(agent, idleAbandonMs);
        if (reason === 'abandoned') {
          transitionTerminal(agent, STATUS.ABANDONED, {
            error: `idle for more than ${idleAbandonMs}ms with no follow-up`,
            diagnostic: 'idle_watchdog',
            deps,
          });
          break;
        }
        if (isTerminalAgentStatus(agent.status)) break;
        agent.idleSince = null;
        agent.status = STATUS.RUNNING;
        emit({ type: 'sub_agent_status', status: STATUS.RUNNING });
        continue;
      }

      // Every actual query is a new evidence revision, even if its reply text
      // happens to equal the previous reply. PromptAgent must stay collectable.
      agent.resultRevision = (agent.resultRevision || 0) + 1;
      // Partial evidence belongs to this query, never a previous follow-up.
      agent.partial_output = '';
      agent.lastResult = '';
      agent.result = '';
      let assistantText = '';
      let budgetReportText = '';
      let finalReportText = '';
      let endedNormally = false;
      let outputTruncated = false;
      let streamError = null;
      const priorUsageTokens = agent.usage?.tokens || 0;
      let turnUsageTokens = 0;
      const observedUsage = new ObservedTokenUsage();
      let finalizationUsage;
      let queryThrew = false;
      try {
        agent.activeParentEffortDecision = queuedPrompt.parentEffortDecision;
        emit({ type: 'sub_agent_effort_snapshot', parentEffortDecision: queuedPrompt.parentEffortDecision });
        const stream = subEngine.query({
          prompt: queuedPrompt.prompt,
          messages: agent.engineMessages,
          signal: agent.abortController?.signal,
          scenario: 'sub_agent',
          isSubAgent: true,
          parentEffortDecision: queuedPrompt.parentEffortDecision,
          subAgentTargetEffort: agent.selection?.explicitEffortTarget ?? null,
          ...(agent.taskId && deps.taskManager?.setSubAgentRoute && agent.parentSessionId ? {
            // Observe the provider request, not the selection estimate. Retries
            // and follow-ups can change the actual model or wire effort.
            onProviderRequestRoute: ({ model, effortDecision }) => {
              deps.taskManager.setSubAgentRoute(agent.parentSessionId, agent.taskId, {
                model,
                ...(effortDecision ? { effort: effortDecision.effective } : {}),
                sceneId: agent.scene,
              });
            },
          } : {}),
          vpPersona,
          sessionId: agent.parentSessionId || deps.parentSessionId || null,
          threadId: agent.id,
          senderVpId: deps.childVpId || undefined,
          // SpawnAgent records the caller-provided cwd on the agent. Thread it
          // into the child Engine just like a parent query's workDir so child
          // file tools resolve relative paths in the requested workspace.
          workDir: agent.cwd,
          projectSessionIds: queuedPrompt.projectSessionIds,
          projectLabel: queuedPrompt.projectLabel,
          projectInstruction: queuedPrompt.projectInstruction,
        });
        for await (const evt of stream) {
          // Liveness — update first so even listener throws don't lose
          // the bump.
          bumpLivenessFromEvent(agent.liveness, evt);
          // Provider activity and UI-only query counters are liveness only here:
          // never persist them in the child log or churn task notifications.
          if (evt?.type === 'provider_activity' || evt?.type === 'query_progress') continue;

          // Mirror every raw event to the durable log. We still keep
          // `sub_agent_event` text_delta suppressed so the inline transcript
          // card remains result-oriented, but task-backed sub-agents refresh
          // their task log so the Session status pane can show a live stream.
          if (agent.outputLog) {
            try { agent.outputLog.write(wrapEvt(evt)); } catch { /* ignore */ }
          }
          refreshTaskLog({ force: evt?.type !== 'text_delta' });
          if (onEvent && evt?.type !== 'text_delta') {
            try { onEvent(agent.id, wrapEvt(evt)); } catch { /* ignore listener errors */ }
          }

          if (evt && evt.type === 'text_delta' && typeof evt.text === 'string') {
            assistantText += evt.text;
            if (agent.budgetReportStarted) budgetReportText += evt.text;
            if (agent.finalizationStarted) finalReportText += evt.text;
            // Mid-stream visibility: keep lastResult fresh so a parent
            // calling WaitAgent during a long generation sees what the
            // child is currently saying, not stale text from the prior
            // turn.
            agent.lastResult = capTail(assistantText, LAST_RESULT_MAX_CHARS);
            agent.partial_output = agent.lastResult;
          }
          if (evt && evt.type === 'usage') {
            if (evt.subAgentFinalizationUsage && !queuedPrompt.finalization && agent.onFinalizationUsage) {
              // A requested wrap-up can run at the next provider boundary
              // of an already active child. Only that reporting call belongs
              // to the requesting parent; earlier work keeps its owner.
              (finalizationUsage ??= new ObservedTokenUsage()).observe(evt);
            } else {
              observedUsage.observe(evt);
            }
            const cacheTokens = evt.cacheTokensAreIncludedInInput ? 0
              : (evt.cacheReadTokens || 0) + (evt.cacheWriteTokens || 0);
            turnUsageTokens += (evt.inputTokens || 0) + (evt.outputTokens || 0) + cacheTokens;
            agent.usage.tokens = priorUsageTokens + turnUsageTokens;
            if (agent.budget?.max_tokens && agent.usage.tokens >= agent.budget.max_tokens) {
              stopForBudget(agent, `max_tokens (${agent.budget.max_tokens}) reached`);
            }
          }
          if (evt && evt.type === 'error' && evt.error) {
            streamError = evt.error.message || String(evt.error);
          }
          if (evt && evt.type === 'stop') {
            if (evt.stopReason === 'max_tokens') outputTruncated = true;
            if (evt.stopReason === 'end_turn' || evt.stopReason === 'stop_sequence') {
              endedNormally = true;
            }
          }
        }
      } catch (err) {
        queryThrew = true;
        streamError = err && err.message ? err.message : String(err);
      } finally {
        // Once per child invocation, including aborted/failed queries, before
        // result delivery can resume the parent. PromptAgent captures its own
        // submitting turn; neither WaitAgent nor task delivery bills it again.
        const settlementId = `${agent.id}:${agent.resultRevision}`;
        const settleUsage = (notify, id, usage) => {
          if (!notify || !usage) return;
          try { notify(id, usage.snapshot()); }
          catch (error) { console.warn(`[sub-agent-usage] Cannot settle ${id}: ${error.message}`); }
        };
        settleUsage(queuedPrompt.onUsage, settlementId, observedUsage);
        settleUsage(agent.onFinalizationUsage, `${settlementId}:finalization`, finalizationUsage);
      }

      if (queryThrew && !agent.budgetStopReason && !agent.toolBudgetReason && !agent.executionBudgetReason) {
        transitionTerminal(agent, STATUS.FAILED, { error: streamError, diagnostic: 'query_error', deps });
        return;
      }

      if (agent.budgetStopReason) {
        agent.result = buildWallTimeBudgetResult(agent, agent.budgetStopReason);
        transitionTerminal(agent, STATUS.COMPLETED, {
          error: agent.budgetStopReason, diagnostic: 'execution_budget', deps,
        });
        return;
      }

      if (isTerminalAgentStatus(agent.status)) return;

      if (agent.executionBudgetReason || agent.toolBudgetReason) {
        // A report is evidence, not proof that the assigned review completed.
        // Prefer its complete text over the concatenated progress preview.
        const partial = budgetReportText.trim() || assistantText.trim();
        agent.partial_output = partial || 'No final report was produced before the tool limit. The investigation is incomplete; inspect the execution log before retrying.';
        const reason = agent.executionBudgetReason || agent.toolBudgetReason;
        agent.result = buildWallTimeBudgetResult(agent, reason);
        agent.result.reporting = { attempted: !!agent.budgetReportStarted, received: !!budgetReportText.trim() };
        agent.result.truncated = outputTruncated;
        agent.result.final_report = {
          reserved: true,
          received: !!budgetReportText.trim(),
          truncated: outputTruncated,
          text: budgetReportText.trim(),
        };
        if (streamError) agent.result.reporting.error = streamError;
        agent.usage.turns += 1;
        agent.result.usage = { ...agent.usage };
        transitionTerminal(agent, STATUS.COMPLETED, {
          error: reason, diagnostic: 'execution_budget_report', deps,
        });
        return;
      }

      if (agent.finalizationRequested) {
        agent.finalReport = { reserved: true, received: !!finalReportText.trim(),
          truncated: outputTruncated, text: finalReportText.trim() };
        agent.result = finalReportText.trim() || assistantText.trim();
        agent.lastResult = capTail(agent.result, LAST_RESULT_MAX_CHARS);
        agent.usage.turns += 1;
        transitionTerminal(agent, STATUS.COMPLETED, {
          error: streamError, diagnostic: 'parent_requested_finalization', deps,
        });
        return;
      }

      if (streamError) {
        transitionTerminal(agent, STATUS.FAILED, {
          error: streamError,
          diagnostic: 'stream_error',
          deps,
        });
        return;
      }

      if (isTerminalAgentStatus(agent.status)) {
        return;
      }

      // Persist the turn into the local message buffer so subsequent
      // PromptAgent continuations see context.
      agent.engineMessages.push({ role: 'user', content: queuedPrompt.prompt });
      if (assistantText) {
        agent.engineMessages.push({ role: 'assistant', content: assistantText });
      }
      agent.lastResult = capTail(assistantText, LAST_RESULT_MAX_CHARS);
      agent.result = assistantText;
      // NB: agent.usage.turns is incremented by tickAgent below — do NOT
      // bump it here too or every turn would double-count and trip
      // max_turns budgets at half the configured limit.

      if (!endedNormally) {
        transitionTerminal(agent, STATUS.FAILED, {
          error: agent.error || 'sub-agent stream ended without end_turn',
          diagnostic: 'no_end_turn',
          deps,
        });
        return;
      }

      // Budget enforcement: tickAgent will flip the agent to 'completed'
      // with a budget_exceeded envelope if any explicit budget bound was
      // tripped. The driver respects that and exits cleanly. We
      // dynamically import to avoid the agent.js↔runner.js cycle.
      let tickResult = null;
      try {
        const tickAgent = await loadTickAgent();
        if (typeof tickAgent === 'function') {
          // Provider usage is authoritative. If a provider omits usage, keep the
          // count unknown/unchanged rather than disguising output characters as tokens.
          agent.usage.tokens = priorUsageTokens;
          tickResult = tickAgent(agent.id, {
            turns: 1,
            tokens: turnUsageTokens,
            partial_output: assistantText,
          });
        }
      } catch { /* budget enforcement is best-effort */ }
      if (tickResult) {
        // tickAgent already flipped status to 'completed' and aborted
        // the signal. Still want a terminal-status event + notification.
        finalizeTerminal(agent, STATUS.COMPLETED, { error: null, deps });
        return;
      }

      // Turn complete cleanly. Task-backed sub-agents are usually one-shot
      // background tasks: once they produce their mission result, complete
      // the agent/task instead of letting the idle watchdog later mark the
      // already-delivered work as abandoned. If the user queued a follow-up
      // while the turn was running, keep the driver alive and immediately
      // continue into the next prompt instead of dropping that input.
      const hasQueuedFollowUp = Array.isArray(agent.pendingPrompts) && agent.pendingPrompts.length > 0;
      if (agent.taskId && deps.taskManager && agent.parentSessionId && !hasQueuedFollowUp) {
        transitionTerminal(agent, STATUS.COMPLETED, {
          diagnostic: 'task_turn_complete',
          deps,
        });
        emit({ type: 'sub_agent_turn_end', content: assistantText, status: STATUS.COMPLETED });
        return;
      }
      emit({ type: 'sub_agent_turn_end', content: assistantText, status: hasQueuedFollowUp ? STATUS.RUNNING : STATUS.IDLE });
    }
  } finally {
    if (wallTimeWatchdog) clearTimeout(wallTimeWatchdog);
    agent.rearmWallTimeWatchdog = null;
    // No unstarted continuation will run once this driver exits.
    for (const prompt of agent.pendingPrompts || []) {
      if (prompt && typeof prompt === 'object') delete prompt.onUsage;
    }
    delete agent.onFinalizationUsage;
    agent.refreshToolPolicy = null;
    // Always clean up driver-owned resources. We intentionally do NOT
    // unset agent.result / agent.lastResult / agent.liveness / agent.
    // outputFile — those are observable by the parent after termination.
    try { agent.outputLog?.close(); } catch { /* ignore */ }
    agent.subEngine = null;
    agent.__driverStarted = false;
    agent.idleSince = null;
  }
}

/**
 * Flip an agent to a terminal status, emit the matching status event,
 * mirror to the log, and enqueue a re-entry notification for the
 * parent. Idempotent — if status is already terminal we no-op.
 *
 * @param {object} agent
 * @param {string} status
 * @param {{ error?: string|null, diagnostic?: string, deps?: object }} opts
 */
function transitionTerminal(agent, status, opts = {}) {
  if (isTerminalAgentStatus(agent.status)) return;
  agent.status = status;
  if (opts.error) agent.error = opts.error;
  agent.diagnostics = agent.diagnostics || [];
  agent.diagnostics.push({ type: opts.diagnostic || `transition_${status}`, error: opts.error || null, at: Date.now() });
  finalizeTerminal(agent, status, { error: opts.error || null, deps: opts.deps });
}

/**
 * Emit the terminal status event, write it to the log, enqueue a
 * notification for the parent. Split out from transitionTerminal so
 * tickAgent's external status flip (it sets 'completed' itself) can
 * still go through the same notification path.
 */
function finalizeTerminal(agent, status, { error, deps } = {}) {
  // Mark notified-once to avoid double notifications if both tickAgent
  // and the driver loop converge on the same terminal transition.
  if (agent.__terminalNotified) return;
  agent.__terminalNotified = true;

  const outcome = describeAgentOutcome(agent);
  const evt = {
    type: 'sub_agent_status',
    agentId: agent.id,
    agentName: agent.name,
    status,
    outcome: outcome.status,
    error: error || agent.error || null,
    parentSessionId: agent.parentSessionId || deps?.parentSessionId || null,
    parentVpId: agent.parentVpId || deps?.parentVpId || null,
    parentThreadId: agent.parentThreadId || deps?.parentThreadId || 'main',
  };
  try { agent.outputLog?.write(evt); } catch { /* ignore */ }
  if (agent.taskId && deps?.taskManager && agent.parentSessionId) {
    const budgetExceeded = agent.result?.status === 'budget_exceeded';
    const taskStatus = outcome.status === 'incomplete' ? 'failed' : status === STATUS.COMPLETED ? 'succeeded'
      : status === STATUS.CLOSED ? 'cancelled'
        : 'failed';
    try {
      deps.taskManager.completeTask(agent.parentSessionId, agent.taskId, {
        status: taskStatus,
        error: outcome.status === 'incomplete' ? (agent.result?.reason || outcome.reason) : (error || agent.error || null),
        summary: budgetExceeded ? JSON.stringify(agent.result) : agent.finalizationRequested
          ? JSON.stringify({ outcome: outcome.status, complete: false, reason: outcome.reason,
            partial_output: agent.result || agent.lastResult || '', final_report: agent.finalReport || null })
          : status === STATUS.COMPLETED
          ? (typeof agent.result === 'string' ? agent.result : (agent.lastResult || null))
          : null,
      });
    } catch { /* ignore */ }
  }
  if (deps && typeof deps.onEvent === 'function') {
    try { deps.onEvent(agent.id, evt); } catch { /* ignore */ }
  }

  // Push the legacy sub-agent notification so the parent learns about this
  // even if it forgot to call WaitAgent. Task-backed sub-agents use the
  // generic TaskManager async tool-result re-entry instead; queueing both
  // would make the owner VP see duplicate results.
  try { consumeNotificationForAgent(agent.id); } catch { /* ignore */ }
  const taskBacked = !!(agent.taskId && deps?.taskManager && agent.parentSessionId);
  if (!taskBacked) {
    try {
      const budgetResult = agent.result && typeof agent.result === 'object'
        && agent.result.status === 'budget_exceeded'
        ? agent.result
        : null;
      enqueueTerminalNotification({
        agentId: agent.id,
        agentName: agent.name,
        status,
        result: budgetResult
          ? (budgetResult.partial_output || '')
          : (typeof agent.result === 'string' ? agent.result : (agent.lastResult || '')),
        error: error || agent.error || null,
        outputFile: agent.outputFile || null,
        turns: agent.usage?.turns || 0,
        parentVpId: agent.parentVpId || null,
        parentSessionId: agent.parentSessionId || null,
        parentThreadId: agent.parentThreadId || 'main',
        budgetExceeded: !!budgetResult,
        budgetReason: budgetResult?.reason || null,
        budgetUsage: budgetResult?.usage || null,
        outcome: outcome.status,
        incomplete: !outcome.complete,
        truncated: outcome.truncated,
        finalReport: budgetResult?.final_report || agent.finalReport || null,
      });
    } catch { /* never let the notification queue throw kill the driver */ }
  }
}

/**
 * Resume signal — resolves with a string reason:
 *   - 'prompt'     : pendingPrompts non-empty (PromptAgent fired)
 *   - 'terminal'   : agent status flipped to terminal externally
 *   - 'abandoned'  : idle timer expired
 *
 * @param {object} agent
 * @param {number} idleAbandonMs
 * @returns {Promise<'prompt'|'terminal'|'abandoned'>}
 */
function waitUntilResumed(agent, idleAbandonMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      if (isTerminalAgentStatus(agent.status)) {
        return resolve('terminal');
      }
      if (Array.isArray(agent.pendingPrompts) && agent.pendingPrompts.length > 0) {
        return resolve('prompt');
      }
      if (agent.finalizationRequested && !agent.finalizationStarted) {
        return resolve('prompt');
      }
      if (idleAbandonMs > 0 && Date.now() - start >= idleAbandonMs) {
        return resolve('abandoned');
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

/**
 * Cap a tailing string to N chars while keeping the most recent content.
 * Used for agent.lastResult so a runaway model can't OOM the registry.
 */
function capTail(text, maxChars) {
  if (typeof text !== 'string' || text.length <= maxChars) return text;
  return '…' + text.slice(text.length - maxChars);
}

export const _internals = { IDLE_ABANDON_MS, LAST_RESULT_MAX_CHARS };
