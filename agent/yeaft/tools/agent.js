/**
 * agent.js — Create a sub-agent for parallel task execution.
 *
 * Sub-agents run in isolated contexts and can be assigned
 * independent tasks. They communicate via send-message/wait-agent.
 *
 * SubagentSpec contract (v1):
 *   {
 *     name: string,
 *     task: string,                   // legacy summary; becomes mission when not given
 *     mission?: string,               // concrete objective statement
 *     expected_output?: object,       // JSON schema describing the required output
 *     persona?: string,               // preset id: explorer|implementer|reviewer|researcher|designer
 *     scene?: string,                 // domain scene id from SESSION_SCENE_IDS (defaults to parent scene)
 *     model?: string,                 // optional allowed model ref from config.availableModels
 *     effort?: string,                // optional reasoning effort level supported by the resolved model
 *     budget?: {
 *       max_tokens?: number,
 *       max_turns?: number,
 *       max_tool_calls?: number,
 *       max_llm_calls?: number,
 *       wall_time_ms?: number
 *     },
 *     allow_tools?: string[],          // extra parent tool grants beyond persona defaults
 *     cwd?: string
 *   }
 */

import { defineTool } from './types.js';
import { randomUUID } from 'crypto';
import { getPersona, listPersonaIds } from '../personas.js';
import { startSubAgent } from '../sub-agent/runner.js';
import { resolveSubAgentBudget, validateBudget } from '../sub-agent/execution-control.js';
import { validateToolGrants } from '../sub-agent/tool-access.js';
import { STATUS, isTerminalAgentStatus } from '../sub-agent/status.js';
import { diagnoseAgentLiveness, makeLiveness } from '../sub-agent/liveness.js';
import { TASK_RESULT_DELIVERY } from '../tasks/store.js';
import { captureParentEffortDecision, EFFORT_LEVELS } from '../effort.js';
import { buildDelegationIdentity, resolveAgentCwd } from '../sub-agent/task-identity.js';
import { getAgentResultRef } from '../sub-agent/result-reference.js';
import { resolveSubAgentSelection } from '../sub-agent/selection.js';
import { isSessionSceneId, SESSION_SCENE_IDS } from '../sessions/scene-ids.js';

/** In-memory sub-agent registry. */
const agents = new Map();

/** Get the global agents map for other tools to access. */
export function getAgentRegistry() {
  return agents;
}

const MAIN_THREAD_ID = 'main';

function cleanString(value) {
  return (typeof value === 'string' && value.trim()) ? value.trim() : null;
}

export function getCallerAgentScope(ctx = {}) {
  const deps = ctx?.parentEngineDeps || {};
  return {
    sessionId: cleanString(deps.parentSessionId ?? ctx?.sessionId),
    parentVpId: cleanString(deps.parentVpId ?? ctx?.senderVpId),
    parentThreadId: cleanString(deps.parentThreadId ?? ctx?.threadId),
  };
}

export function agentBelongsToCaller(agent, ctx = {}) {
  if (!agent) return false;
  const scope = getCallerAgentScope(ctx);
  return agentBelongsToScope(agent, scope);
}

export function agentBelongsToScope(agent, scope = {}) {
  if (!agent) return false;
  const agentSessionId = cleanString(agent.parentSessionId);
  const scopeSessionId = cleanString(scope.sessionId);
  const agentVpId = cleanString(agent.parentVpId);
  const scopeVpId = cleanString(scope.parentVpId);
  const agentThreadId = cleanString(agent.parentThreadId);
  const scopeThreadId = cleanString(scope.parentThreadId);
  if (!scopeSessionId && !scopeVpId && !scopeThreadId) {
    return !agentSessionId && !agentVpId;
  }
  if ((agentSessionId || scopeSessionId) && agentSessionId !== scopeSessionId) return false;
  if ((agentVpId || scopeVpId) && agentVpId !== scopeVpId) return false;
  if (!agentThreadId && !scopeThreadId) return true;
  return (agentThreadId || MAIN_THREAD_ID) === (scopeThreadId || MAIN_THREAD_ID);
}

/** Reset registry (for tests). */
export function _resetAgentRegistry() {
  agents.clear();
}

/**
 * Validate a SubagentSpec. Returns { ok: true, spec } or { ok: false, error }.
 *
 * @param {object} input
 */
export function validateSpec(input) {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'spec must be an object' };
  }
  const { name, task, mission, expected_output, persona, scene, model, effort, budget } = input;
  for (const key of ['taskKey', 'baseline', 'cwd', 'scene', 'model', 'effort']) {
    if (input[key] !== undefined && !cleanString(input[key])) {
      return { ok: false, error: `${key} must be a non-empty string` };
    }
  }
  if (!cleanString(name)) {
    return { ok: false, error: 'name is required' };
  }
  if ([task, mission].some(value => value !== undefined && !cleanString(value))
      || (!cleanString(task) && !cleanString(mission))) {
    return { ok: false, error: 'task or mission must be a non-empty string' };
  }
  if (persona && !getPersona(persona)) {
    return {
      ok: false,
      error: `unknown persona "${persona}"; available: ${listPersonaIds().join(', ')}`,
    };
  }
  if (scene !== undefined && !isSessionSceneId(scene.trim())) {
    return {
      ok: false,
      error: `unknown scene "${scene}"; available: ${SESSION_SCENE_IDS.join(', ')}`,
    };
  }
  if (effort !== undefined && !EFFORT_LEVELS.includes(effort.trim())) {
    return {
      ok: false,
      error: `invalid effort "${effort}"; valid levels: ${EFFORT_LEVELS.join(', ')}`,
    };
  }
  if (expected_output !== undefined && (typeof expected_output !== 'object' || expected_output === null)) {
    return { ok: false, error: 'expected_output must be a JSON schema object' };
  }
  if (budget !== undefined) {
    const error = validateBudget(budget);
    if (error) return { ok: false, error };
  }
  return {
    ok: true,
    spec: {
      name,
      mission: mission || task,
      task: task || mission,
      expected_output: expected_output || null,
      persona: persona || null,
      scene: cleanString(scene),
      model: cleanString(model),
      effort: cleanString(effort),
      budget: resolveSubAgentBudget(budget),
    },
  };
}

/**
 * Check a sub-agent's budget against current usage.
 * Returns { exceeded: true, reason } when any bound is breached, else { exceeded: false }.
 *
 * @param {{ budget: object|null, usage: { tokens: number, turns: number, startedAt: number } }} agent
 * @param {number} [now=Date.now()]
 */
export function checkBudget(agent, now = Date.now()) {
  const b = agent.budget;
  if (!b) return { exceeded: false };
  const u = agent.usage || { tokens: 0, turns: 0, startedAt: now };
  if (b.max_tokens !== undefined && u.tokens >= b.max_tokens) {
    return { exceeded: true, reason: `max_tokens (${b.max_tokens}) reached`, limit: 'max_tokens' };
  }
  if (b.max_turns !== undefined && u.turns >= b.max_turns) {
    return { exceeded: true, reason: `max_turns (${b.max_turns}) reached`, limit: 'max_turns' };
  }
  if (b.wall_time_ms !== undefined && (now - u.startedAt) >= b.wall_time_ms) {
    return { exceeded: true, reason: `wall_time_ms (${b.wall_time_ms}) exceeded`, limit: 'wall_time_ms' };
  }
  return { exceeded: false };
}

/**
 * Build a budget-exceeded result envelope.
 * @param {object} agent
 * @param {string} reason
 */
export function budgetExceededResult(agent, reason) {
  return {
    status: 'budget_exceeded',
    outcome: 'incomplete',
    complete: false,
    partial_output: agent.partial_output || agent.result || '',
    reason,
    usage: { ...(agent.usage || {}) },
  };
}

/**
 * Apply an incremental delta to an agent's usage, then check budget.
 * If exceeded: abort the agent's signal, set result to the budget envelope,
 * end the lifecycle as 'completed' with an explicitly incomplete outcome, and
 * return the envelope. Otherwise returns null.
 *
 * Call this at each turn boundary inside the sub-agent's execution loop.
 *
 * @param {string} agentId
 * @param {{ tokens?: number, turns?: number, partial_output?: string }} [delta]
 * @param {number} [now=Date.now()]
 * @returns {object|null} — budget envelope if exceeded, else null
 */
export function tickAgent(agentId, delta = {}, now = Date.now()) {
  const agent = agents.get(agentId);
  if (!agent) return null;
  if (isTerminalAgentStatus(agent.status)) return null;

  if (typeof delta.tokens === 'number' && delta.tokens > 0) {
    agent.usage.tokens += delta.tokens;
  }
  if (typeof delta.turns === 'number' && delta.turns > 0) {
    agent.usage.turns += delta.turns;
  }
  if (typeof delta.partial_output === 'string' && delta.partial_output) {
    agent.partial_output = delta.partial_output;
  }

  const check = checkBudget(agent, now);
  if (!check.exceeded) return null;

  const envelope = budgetExceededResult(agent, check.reason);
  agent.result = envelope;
  agent.status = STATUS.COMPLETED;
  agent.diagnostics.push({
    type: 'budget_exceeded',
    limit: check.limit,
    reason: check.reason,
    at: now,
  });
  // Signal any in-flight sub-agent work to stop
  if (agent.abortController && !agent.abortController.signal.aborted) {
    try {
      agent.abortController.abort(check.reason);
    } catch {
      // ignore double-abort
    }
  }
  return envelope;
}

export default defineTool({
  name: 'SpawnAgent',
  aliases: ['Agent'],
  description: {
    en: `Create a sub-agent to work on an independent task in parallel.

Sub-agents run in their own context and can be given a concrete mission
with an optional expected_output schema. By default there is no lifetime tool,
LLM, token, turn, or wall-time ceiling: the agent may finish its assigned work.
Explicit budget fields are absolute lifetime limits. max_tokens uses provider
usage; max_turns counts query turns, not tools.
Pick a preset persona to pre-wire a tool subset, model routing, and default effort:
  - explorer   : fast, read-only scout (Read/Grep/Glob/ListDir; defaults to fastModel if configured)
  - implementer: builder with full work tools (inherits current model)
  - reviewer   : read-only critic with GitRead (inherits current model; targets xhigh by default)
  - researcher : web-facing info gatherer (WebSearch/WebFetch/Read; defaults to fastModel if configured)
  - designer   : read-only architect & decision maker (GitRead/Read/Grep/Glob/ListDir/WebSearch/WebFetch; targets xhigh by default)
Use designer for design decisions and reviewer for independent review. Omit effort for these roles unless a one-off override is needed: the runtime selects a supported tier at or below their xhigh target. User-configured persona effort takes priority; omit effort for those roles. Scene defaults to the parent Session scene; a configured scene route picks the model automatically.

Guidelines:
- Give a clear, focused mission — what "done" looks like
- Exact spec retries in the same parent query/workspace reuse the existing agent (even renamed or terminal), unless follow-up work superseded its original evidence; that retry is rejected, not respawned. Use a new taskKey for an intentional independent run; taskKey conflicts require a new key, not a changed spec.
- Use expected_output when the return shape matters
- Delegate one clear result with the workspace/base and completion evidence. Let the child choose its steps; do simple work directly. For tightly coupled single-process debugging or iterative edit-build-test loops in one workspace, work directly instead of delegating or polling sub-agents. Split unrelated goals, not individual reads. Verify the child's evidence instead of repeating its full investigation.
- For review fixes, continue the same idle reviewer with the previous/new heads, fixes and validation evidence. Review the delta and affected behavior; expand scope if the baseline/design/risk changed. If that reviewer is terminal, pass its review record to a new one.
- Usually omit budget so the child can finish. Add a budget only when the task actually needs a hard lifetime ceiling; tool exhaustion reserves one tool-free handoff and unfinished work stays budget_exceeded.
- Persona tools are defaults, not task boundaries: reviewer has GitRead; grant Bash or write tools explicitly via allow_tools only when needed. Bash is not a read-only sandbox; isolate concurrent writable tasks.
- Use UpdateAgent to adjust a live child's time/tool/LLM ceilings or extra grants after inspecting evidence; counters and context are retained. Do not extend stalled work blindly or respawn the same exhausted mission automatically.

Orchestration: SpawnAgent returns immediately, so continue parent work; do not call WaitAgent merely to poll a newly spawned running agent.
Use ListAgents for a non-blocking status check; completion/failure also arrives by
notification. PromptAgent is for follow-up guidance. After queueing it, call WaitAgent in the same parent turn and collect that reply before ending.
A stale diagnostic is evidence to inspect, not proof the child is dead. CloseAgent
stops or finalizes work no longer needed.`,
    zh: `创建一个子 Agent 并行处理独立任务。

子 Agent 在独立上下文中运行，可给定具体 mission 和可选的 expected_output schema。
默认不设工具执行、LLM 请求、token、turn 或总耗时上限，让 Agent 完成已分配工作。
显式 budget 字段是累计生命周期硬上限；max_tokens 使用 provider usage，max_turns 统计 query turn 而非工具调用。
选择预设 persona 来预配置工具子集、默认模型路由与 effort：
  - explorer   : 快速只读侦察（Read/Grep/Glob/ListDir；优先使用 fastModel）
  - implementer: 具备完整工作工具的构建者（继承当前模型）
  - reviewer   : 带 GitRead 的只读审查者（继承当前模型；默认以 xhigh 为目标）
  - researcher : 面向网络的信息收集者（WebSearch/WebFetch/Read；优先使用 fastModel）
  - designer   : 只读架构设计与决策者（GitRead/Read/Grep/Glob/ListDir/WebSearch/WebFetch；默认以 xhigh 为目标）
设计决策用 designer，独立审查用 reviewer。通常省略 effort，引擎会选择不高于 xhigh 的支持档位；用户配置了角色强度时以用户设置为准，请省略 effort。scene 默认继承父 Session 的场景；有场景路由时自动选模型。

使用指南：
- 给出清晰聚焦的 mission——"完成"是什么样子
- 同一父级 query/workspace 内完全相同的规格重试会复用已有 Agent（含改名或已结束任务）；若后续工作已替代原任务证据，则拒绝重试，不自动重建。需要独立执行时使用新的 taskKey；同 key 规格冲突不能通过修改规格重试解决。
- 当返回结构重要时使用 expected_output
- 一次只委派一个明确结果，提供工作目录/基线和完成证据，让子 Agent 自主选择步骤；简单工作直接做。在单个工作区做紧耦合排错或迭代式修改-编译-测试闭环时，直接动手处理，不要拆分给子 Agent 来回轮询。拆分不相关目标，不要拆成逐个读取任务。核验子级证据，不重走完整调查。
- 修复 Findings 后优先继续同一个 idle reviewer，提供旧／新 head、修复和验证证据，审增量及受影响行为；基线、设计或风险变化时扩大范围。原 reviewer 已终止则向新 reviewer 交接审查记录。
- 通常省略 budget，让子 Agent 完成工作；仅当任务确实需要硬性累计上限时才设置。不要给多文件 review 人为设置极小额度。工具额度耗尽后保留一次无工具交付机会，未完成仍返回 budget_exceeded。
- Persona 是默认工具集，不是任务死边界：reviewer 有 GitRead；按需用 allow_tools 显式授予 Bash/写工具。Bash 并非只读沙箱；并行写任务应隔离 workspace。
- 检查已有证据后，用 UpdateAgent 原地调整活跃子任务的时间/工具/LLM 上限或额外授权，保留计数与上下文；不要盲目扩额停滞任务，也不要自动重启同一个耗尽任务。

异步编排：SpawnAgent 立即返回；父 VP 继续工作，不要为了轮询刚创建且仍运行的 Agent 调用 WaitAgent。需要非阻塞状态时用 ListAgents，完成/失败也会通过 notification 送达。不再需要的工作用 CloseAgent 停止或结束。PromptAgent — 子 Agent 空闲且需要指导时发送；排队后必须在同一个父级 turn 调用 WaitAgent 并拿到回复再结束。超时且非 stale/stalled 时扩大有界 timeout 再等；stale 只是诊断，应先检查日志再决定是否取消。`
  },
  parameters: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: {
          en: 'A descriptive name for the sub-agent (e.g. "test-writer", "refactor-auth")',
          zh: '子 Agent 的描述性名称（如 "test-writer"、"refactor-auth"）',
        },
      },
      taskKey: {
        type: 'string',
        description: {
          en: 'Optional exact task identity within this parent query/workspace. Retries reuse the agent even after completion, but are rejected after follow-up work supersedes its original evidence. Changing the spec under this key is an error. Use a new key for an intentional independent run.',
          zh: '可选的父级 query/workspace 内精确任务标识；重试复用原 Agent（含已结束任务），后续工作替代原证据后则拒绝复用；同 key 修改任务规格会报冲突。明确需要独立执行时使用新 key。',
        },
      },
      baseline: {
        type: 'string',
        description: {
          en: 'Optional immutable workspace baseline (e.g. commit SHA); included in task identity and passed to the child.',
          zh: '可选不可变 workspace 基线（如 commit SHA）；纳入任务身份并传给子 Agent。',
        },
      },
      task: {
        type: 'string',
        description: {
          en: 'Legacy one-line task description (used if `mission` is omitted)',
          zh: '旧式单行任务描述（当 `mission` 省略时使用）',
        },
      },
      mission: {
        type: 'string',
        description: {
          en: 'Concrete mission statement — what this agent must accomplish',
          zh: '具体任务陈述 — 该 Agent 必须完成什么',
        },
      },
      expected_output: {
        type: 'object',
        description: {
          en: 'JSON schema describing the structure the agent should return',
          zh: '描述 Agent 应返回结构的 JSON schema',
        },
      },
      persona: {
        type: 'string',
        enum: ['explorer', 'implementer', 'reviewer', 'researcher', 'designer'],
        description: {
          en: 'Preset persona for tools, default model tier, and reasoning target (designer and reviewer target xhigh by default)',
          zh: '预设 persona，预装工具子集、默认模型层级与推理目标（designer 和 reviewer 默认以 xhigh 为目标）',
        },
      },
      scene: {
        type: 'string',
        enum: [...SESSION_SCENE_IDS],
        description: {
          en: 'Optional domain scene for professional practices (defaults to parent Session scene; machine-oriented delivery protocol is always kept)',
          zh: '可选领域 scene，用于注入对应行业专业准则（默认继承父 Session scene，始终保持面向父 Agent 的结构化交付协议）',
        },
      },
      model: {
        type: 'string',
        description: {
          en: 'Optional model override from configured availableModels (provider/model or unambiguous modelId). A user-configured scene route takes precedence; otherwise omit for the persona/parent default.',
          zh: '可选模型覆写，必须在已配置的 availableModels 白名单内（provider/model 或无歧义 modelId）；用户配置的场景路由优先，否则省略时使用 persona/父模型默认值。',
        },
      },
      effort: {
        type: 'string',
        enum: [...EFFORT_LEVELS],
        description: {
          en: 'Optional one-off effort supported by the resolved model. User-configured persona effort takes priority; omit to use configured, preset, or inherited effort.',
          zh: '可选的单次推理强度，必须受目标模型支持。用户配置的角色强度优先；省略时使用用户配置、角色默认或继承策略。',
        },
      },
      budget: {
        type: 'object',
        properties: {
          max_tokens: { type: 'number', description: {
          en: 'Optional token ceiling; no default limit is applied',
          zh: '可选 token 上限；默认不设限制',
        } },
          max_turns: { type: 'number', description: {
          en: 'Optional turn ceiling; no default limit is applied',
          zh: '可选 turn 上限；默认不设限制',
        } },
          max_llm_calls: { type: 'integer', minimum: 1, description: {
          en: 'Optional actual Engine provider-dispatch ceiling (including retries); distinct from query turns. One extra tool-free reporting request is reserved and separately counted.',
          zh: '可选实际 Engine 模型请求上限（含重试），不同于 query turn；另保留并单独统计一次无工具报告请求。',
        } },
          max_tool_calls: { type: 'integer', minimum: 1, description: {
          en: 'Optional actual tool execution ceiling, including parallel and discovered tools; no default limit is applied',
          zh: '可选实际工具执行上限，包括并行及发现的工具；默认不设限制',
        } },
          wall_time_ms: { type: 'number', description: {
          en: 'Optional elapsed-time ceiling in milliseconds; no default limit is applied',
          zh: '可选耗时上限（毫秒）；默认不设限制',
        } },
        },
        description: {
          en: 'Optional absolute lifetime ceilings. Omit budget to allow task completion. A cutoff returns { status: "budget_exceeded", partial_output, reason }, not successful completion.',
          zh: '可选累计生命周期硬上限。省略 budget 即允许任务完成。截止时返回 { status: "budget_exceeded", partial_output, reason }，不代表任务成功。',
        },
      },
      allow_tools: {
        type: 'array', items: { type: 'string' }, maxItems: 32,
        description: {
          en: 'Explicit extra parent tools beyond persona defaults (e.g. Bash, FileEdit). Bash permits arbitrary shell/writes, not a read-only sandbox. Grant only necessary tools and isolate writable workspaces; child orchestration stays forbidden.',
          zh: '在 persona 默认工具之外显式授予父级工具（如 Bash、FileEdit）。Bash 可执行任意 Shell/写入，并非只读沙箱。仅授予必要工具并隔离写入 workspace；子级编排仍禁止。',
        },
      },
      cwd: {
        type: 'string',
        description: {
          en: 'Working directory for the sub-agent (optional, defaults to parent cwd)',
          zh: '子 Agent 的工作目录（可选，默认使用父级当前工作目录）',
        },
      },
    },
    required: ['name'],
  },
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  // The child driver is fire-and-forget and inherits writable workspace
  // tools. A parent query therefore cannot safely reuse filesystem snapshots
  // after a SpawnAgent call returns.
  mayMutateWorkspaceAfterReturn: () => true,
  // Execute retries through the identity check, never cache an old status.
  cacheWithinQuery: false,
  duplicateCallPolicy: () => 'allow',
  async execute(input, ctx) {
    // NB: every envelope below puts `next_steps` (or `error_next_steps`) at
    // the FIRST position because `agent/yeaft/tools/registry.js` caps tool
    // output by chopping the tail at its model-context cap. Tail-positioned nudges get
    // truncated when the rest of the envelope is large.
    const ERROR_NEXT_STEPS =
      'That call failed — see `error`. Either correct the arguments and ' +
      'retry, or tell the user what went wrong. Do NOT end your turn ' +
      'silently after an error envelope.';

    const validation = validateSpec(input);
    if (!validation.ok) {
      return JSON.stringify({ next_steps: ERROR_NEXT_STEPS, error: validation.error });
    }
    const spec = validation.spec;
    const grants = validateToolGrants(input.allow_tools === undefined ? [] : input.allow_tools, ctx?.parentEngineDeps?.parentToolRegistry);
    if (!grants.ok) return JSON.stringify({ next_steps: ERROR_NEXT_STEPS, error: grants.error });
    const persona = spec.persona ? getPersona(spec.persona) : null;
    const selectionConfig = ctx?.parentEngineDeps?.config || ctx?.config || null;
    const parentModel = ctx?.parentEngineDeps?.parentModel || selectionConfig?.model || null;
    const parentSceneId = ctx?.sceneId || ctx?.parentEngineDeps?.parentVpPersona?.sceneId || null;
    const selection = resolveSubAgentSelection({
      requestedModel: spec.model,
      requestedEffort: spec.effort,
      requestedScene: spec.scene,
      personaId: spec.persona,
      personaData: persona,
      config: selectionConfig,
      parentModel,
      parentSceneId,
    });
    if (!selection.ok) {
      return JSON.stringify({ next_steps: ERROR_NEXT_STEPS, error: selection.error });
    }
    const { name } = input;
    const callerScope = getCallerAgentScope(ctx);
    const identity = buildDelegationIdentity(input, spec, grants.tools, ctx, selection);
    if (identity) {
      for (const agent of agents.values()) {
        const prior = agent.delegationIdentity;
        if (!prior || !agentBelongsToScope(agent, callerScope)
          || prior.queryTurnId !== identity.queryTurnId || prior.workspace !== identity.workspace) continue;
        const sameIdentity = identity.taskKey !== null
          ? prior.taskKey === identity.taskKey
          : prior.taskKey === null && prior.specHash === identity.specHash;
        if (!sameIdentity) continue;
        if (prior.specHash !== identity.specHash) {
          return JSON.stringify({
            next_steps: ERROR_NEXT_STEPS,
            error: `Task identity conflict: taskKey "${identity.taskKey}" already has a different spec. Use a new taskKey for independent work.`,
            agentId: agent.id,
          });
        }
        // Identity stays reserved, but the mutable record no longer owns the
        // original evidence after a continuation. Check accepted follow-up and
        // finalization controls before the runner starts; revisions are a fallback.
        if (agent.delegationSuperseded || agent.finalizationRequested || agent.resultRevision > 1) {
          return JSON.stringify({
            next_steps: 'Do not use this agent\'s latest reply as the original delegation evidence. Reuse the original reply if already collected; otherwise inspect the original turn in the agent log. Use a new taskKey only for intentional independent work.',
            error: 'Delegation evidence superseded: this agent accepted follow-up work and its latest result no longer belongs to the original delegation.',
            agentId: agent.id,
          });
        }
        return JSON.stringify({
          next_steps: 'This exact delegation already exists. Reuse its evidence; do not respawn it. Use ListAgents for status or WaitAgent to collect an uncollected reply; read outputFile only when the evidence is needed.',
          success: true,
          reused: true,
          agentId: agent.id,
          name: agent.name,
          persona: agent.persona || null,
          scene: agent.scene || null,
          model: agent.model || null,
          effort: agent.effort || null,
          status: agent.status,
          taskId: agent.taskId || null,
          outputFile: agent.outputFile || null,
          resultRef: getAgentResultRef(agent),
          liveness: diagnoseAgentLiveness(agent),
        });
      }
    }

    // Check for name collision — any non-terminal agent with the same
    // name blocks the new spawn. Terminal agents (closed/failed/abandoned/
    // completed) free the name up for reuse. Scope this to the caller's
    // Session/VP/thread so independent sessions can reuse natural names.
    for (const [, agent] of agents) {
      if (agent.name === name && !isTerminalAgentStatus(agent.status)
        && agentBelongsToScope(agent, callerScope)) {
        return JSON.stringify({
          next_steps: ERROR_NEXT_STEPS,
          error: `Agent "${name}" already exists. Close it first or use a different name.`,
          agentId: agent.id,
        });
      }
    }

    const now = Date.now();
    const agentId = `agent-${randomUUID().slice(0, 8)}`;
    const agent = {
      id: agentId,
      name,
      task: spec.task,
      mission: spec.mission,
      baseline: input.baseline || null,
      delegationIdentity: identity,
      delegationSuperseded: false,
      expected_output: spec.expected_output,
      persona: spec.persona,
      personaData: persona || null,
      requestedScene: spec.scene,
      requestedModel: spec.model,
      requestedEffort: spec.effort,
      selection,
      scene: selection.sceneId,
      sceneSource: selection.sceneSource,
      model: selection.model,
      modelSource: selection.modelSource,
      effort: selection.effort,
      effortSource: selection.effortSource,
      // Capture at the tool boundary, before fire-and-forget startup can yield.
      parentEffortDecision: captureParentEffortDecision(ctx),
      budget: spec.budget,
      allowTools: grants.tools,
      cwd: resolveAgentCwd(input.cwd, ctx?.cwd),
      status: STATUS.CREATED,
      messages: [],
      result: null,
      lastResult: '',
      partial_output: '',
      diagnostics: [],
      usage: { tokens: 0, turns: 0, startedAt: now },
      createdAt: now,
      trace: [],
      // Liveness counters — kept fresh by the runner from each sub-engine
      // event so WaitAgent/ListAgents can show real-time progress.
      liveness: makeLiveness(),
      // Path to the durable JSONL event log. Populated by the runner
      // when startSubAgent attaches createOutputLog(); we initialize to
      // null so the field always exists on the record shape.
      outputFile: null,
      // ParentVpId is mirrored from deps when the driver starts so the
      // notification queue can bucket by parent Session/VP/thread.
      parentVpId: callerScope.parentVpId,
      parentSessionId: callerScope.sessionId,
      parentThreadId: callerScope.parentThreadId,
      parentCausalRootId: cleanString(ctx?.causalRootId),
      parentUserTurnId: cleanString(ctx?.userTurnId),
      onMissionUsage: ctx?.onSubAgentUsage,
      abortController: new AbortController(),
    };

    agents.set(agentId, agent);

    // Actually spawn the sub-agent driver. This is fire-and-forget;
    // it returns immediately. The parent observes via WaitAgent (which
    // surfaces status + liveness + outputFile) or via the engine's
    // sub-agent event sink (live UI streaming).
    const deps = ctx?.parentEngineDeps;
    if (deps && deps.adapter) {
      try {
        const task = ctx?.taskManager?.startTask?.({
          sessionId: callerScope.sessionId || ctx?.sessionId || 'default',
          ownerVpId: callerScope.parentVpId || ctx?.currentVpId || null,
          kind: 'sub_agent',
          title: spec.mission || spec.task || name,
          resultDelivery: TASK_RESULT_DELIVERY.MODEL_REENTRY,
          runtime: { subAgentId: agentId, name, cwd: agent.cwd },
          subAgentRoute: { model: agent.model, sceneId: agent.scene },
          source: {
            threadId: callerScope.parentThreadId || ctx?.threadId || 'main',
            ...(ctx.causalRootId ? { causalRootId: ctx.causalRootId } : {}),
            ...(ctx.userTurnId ? { userTurnId: ctx.userTurnId } : {}),
            ...(ctx.sceneId ? { sceneId: ctx.sceneId } : {}),
          },
        });
        if (task?.id) {
          agent.taskId = task.id;
          // Same-turn parking — see tools/bash.js for the contract. The
          // sub-agent runs in its own engine but reports completion
          // through the same TaskManager event, so the spawning turn
          // stays parked until the sub-agent finishes.
          const currentToolCall = typeof ctx.currentToolCall === 'function' ? ctx.currentToolCall() : null;
          try { ctx.registerAsyncTask?.(task.id, currentToolCall || {}); } catch { /* coord errors must not block spawn */ }
        }
        startSubAgent(agent, deps);
      } catch (err) {
        delete agent.onMissionUsage;
        if (agent.taskId && ctx?.taskManager?.completeTask) {
          try {
            ctx.taskManager.completeTask(callerScope.sessionId || ctx?.sessionId || 'default', agent.taskId, {
              status: 'failed',
              error: err && err.message ? err.message : String(err),
            });
          } catch { /* task terminal delivery is best-effort */ }
        }
        agent.status = STATUS.FAILED;
        agent.error = err && err.message ? err.message : String(err);
        agent.diagnostics.push({ type: 'spawn_error', error: agent.error, at: Date.now() });
        return JSON.stringify({
          next_steps: ERROR_NEXT_STEPS,
          error: `Failed to start sub-agent: ${agent.error}`,
          agentId,
        });
      }
    } else {
      // No parent engine deps — caller is in a non-engine context (legacy
      // tests). Leave the record in 'created' so existing tests still work.
    }

    const liveness = diagnoseAgentLiveness(agent);
    return JSON.stringify({
      next_steps:
        'Sub-agent is running in the background. Continue the parent task; ' +
        'use ListAgents for a non-blocking status check, PromptAgent only ' +
        'when the sub-agent is idle and needs more input, and rely on ' +
        'completion notifications on later turns. Do not call WaitAgent in a loop.',
      success: true,
      agentId,
      name,
      persona: spec.persona || null,
      scene: agent.scene || null,
      model: agent.model || null,
      effort: agent.effort || null,
      budget: spec.budget || null,
      allow_tools: agent.allowTools,
      status: agent.status,
      outputFile: agent.outputFile || null,
      resultRef: getAgentResultRef(agent),
      taskId: agent.taskId || null,
      liveness,
      stale: liveness.stale,
      stalled: liveness.stalled,
      message: `Sub-agent "${name}" spawned (${agentId}) as an async background task. Use ListAgents to monitor it without blocking. Read \`outputFile\` for the durable event log at any time.`,
    });
  },
});
