/**
 * effort.js — Scenario → effort decision tree for Yeaft
 *
 * task-327b: given a per-query context (scenario tag, tool-loop depth,
 * user override), pick the thinking/reasoning effort level that should be
 * passed to `adapter.stream({ effort })`.
 *
 * Config layering (highest wins):
 *   1. userEffort (explicit per-query override — from `/max` prefix,
 *      Settings slider, or API caller)
 *   2. scenarioEffort (from the decision tree below)
 *   3. model defaultEffort (from registry) — handled at adapter level
 *   4. null (no effort = adapter/router drops the param)
 *
 * Red lines:
 *   • Never error on unknown scenario — default to 'max'.
 *   • The ordinary picker preserves existing scenario defaults. Child effort
 *     is separately constrained by the capability-aware final payload helpers.
 *   • Child ceilings cannot be disabled by YEAFT_THINKING_V1, user overrides,
 *     routing, nesting, or extraBody. Unsupported models omit effort fields.
 */

import {
  normalizeEffort, normalizeOpenAIReasoningEffort, resolveChatEffort, getThinkingCapability, getModelEffortOptions, thinkingBudgetForEffort,
} from './models.js';

/**
 * Number of tool-loop turns past which a query is considered "complex"
 * and gets an auto-bump from the scenario default to 'max'. Tuned to catch genuine
 * multi-hop work (code refactor across many files, sub-agent coordination)
 * without punishing normal 2–3 tool chat turns.
 */
export const LONG_LOOP_TURN_THRESHOLD = 8;

/**
 * Scenario → default effort mapping. The engine tags each LLM call with
 * a scenario string before invoking `pickEffort()`.
 *
 * Tiers (6 scenarios per architect spec):
 *   chat          → max    (default interactive pair-programming turn —
 *                            quality over latency; per user 2026-05-22)
 *   dream         → max    (memory maintenance — same rationale)
 *   sub_agent     → max    (coordinator spawns + merges)
 *   long_loop     → max    (auto-bumped when toolLoopTurns >= threshold)
 *   recall        → medium    (keyword/tag pre-filter — cheap classifier)
 *   light         → medium    (side-queries: summary title, extract pass1)
 *
 * Unknown scenarios fall through to 'max'.
 */
export const SCENARIO_EFFORT = Object.freeze({
  chat: 'max',
  dream: 'max',
  sub_agent: 'max',
  long_loop: 'max',
  recall: 'medium',
  light: 'medium',
});

/**
 * Pick the effort level for a given query context.
 *
 * Decision order:
 *   1. If userEffort is a valid Effort ('medium'|'xhigh'|'max'|'ultra'),
 *      return it unchanged. This is the explicit override path —
 *      `/max` prefix, Settings slider, or API caller.
 *   2. If toolLoopTurns >= LONG_LOOP_TURN_THRESHOLD, upgrade the
 *      base scenario to 'long_loop' (→ 'max').
 *   3. Look up SCENARIO_EFFORT[scenario]; unknown → 'max'.
 *
 * @param {object} ctx
 * @param {string} [ctx.scenario='chat'] — Scenario tag; see SCENARIO_EFFORT.
 * @param {number} [ctx.toolLoopTurns=0] — Number of tool-use turns
 *   already consumed in the current `query()` call.
 * @param {unknown} [ctx.userEffort=null] — User-supplied override.
 *   Invalid values are ignored (fall through to scenario path).
 * @returns {'medium'|'xhigh'|'max'|'ultra'} Resolved effort. Never null —
 *   the adapter/router is responsible for dropping it when the
 *   feature flag is off or the model doesn't support thinking.
 */
export function pickEffort({ scenario = 'chat', toolLoopTurns = 0, userEffort = null } = {}) {
  // 1. Explicit user override wins.
  const normUser = normalizeEffort(userEffort);
  if (normUser) return normUser;

  // 2. Long-loop auto-bump (only when scenario was a "normal" one).
  //    If the scenario is already 'recall' / 'light' (explicitly cheap),
  //    we respect the operator's intent and don't bump — those are
  //    classifier calls where depth doesn't imply complexity.
  const cheap = scenario === 'recall' || scenario === 'light';
  if (!cheap && typeof toolLoopTurns === 'number' && toolLoopTurns >= LONG_LOOP_TURN_THRESHOLD) {
    return SCENARIO_EFFORT.long_loop;
  }

  // 3. Scenario table lookup.
  return SCENARIO_EFFORT[scenario] || 'max';
}

/**
 * Parse `/ultra`, `/max`, `/xhigh`, `/medium` effort commands. Legacy
 * `/high` and `/low` aliases normalize to current tiers. Returns `{ effort, cleanedPrompt }` where cleanedPrompt has
 * the prefix (plus one trailing space) stripped.
 *
 * Red line: only ONE leading prefix is honoured — stacking (`/max /high
 * hello`) just eats the first and leaves the rest untouched.
 *
 * PM decision (task-327): `/max` prefix is retained; skills trigger
 * via `!` or `/skill:` instead to avoid collision.
 *
 * @param {string} prompt
 * @returns {{ effort: 'medium'|'xhigh'|'max'|'ultra'|null, cleanedPrompt: string }}
 */
export function parseEffortPrefix(prompt, { preserveNative = false } = {}) {
  if (typeof prompt !== 'string') return { effort: null, cleanedPrompt: prompt };
  const m = prompt.match(/^\/(ultra|max|xhigh|high|medium|low)(\s+|$)/);
  if (!m) return { effort: null, cleanedPrompt: prompt };
  const effort = normalizeEffort(m[1], preserveNative);
  const cleanedPrompt = prompt.slice(m[0].length);
  return { effort, cleanedPrompt };
}

// Ordinal levels, not lexical sorting or cross-model token-budget equivalence.
export const EFFORT_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const effortRank = value => EFFORT_LEVELS.indexOf(normalizeEffort(value, true));
const atMost = (value, ceiling) => effortRank(value) >= 0 && effortRank(value) <= effortRank(ceiling);

/** Resolve a portable ordinal target, without reinterpreting native tiers as aliases. */
export function highestEffortAtOrBelow(target, options) {
  const rank = effortRank(target);
  return rank >= 0 ? EFFORT_LEVELS.slice(0, rank + 1).findLast(level => options.includes(level)) || null : null;
}

/**
 * Step a model's effort down one supported tier for a single timeout retry.
 * Never steps below `medium` or mutates persisted Session/Agent effort.
 *
 * @param {string|null|undefined} effort
 * @param {{ model: string, protocol?: string, effortContext?: object }} context
 * @returns {string|null} Next lower supported effort, or null when already at the floor/unsupported.
 */
export function stepDownRetryEffort(effort, { model, protocol, effortContext = {} } = {}) {
  const ctx = capabilityContext(protocol, effortContext);
  const capability = getThinkingCapability(model, ctx);
  if (!capability.supportsThinking || capability.thinkingProtocol === 'none') return null;
  const native = capability.thinkingProtocol === 'gemini' && capability.maxBudgetTokens === null;
  const current = ctx.protocol === 'openai-chat-completions'
    ? resolveChatEffort(model, effort, capability.effortOptions)
    : capability.thinkingProtocol === 'openai-reasoning' ? normalizeOpenAIReasoningEffort(effort) : normalizeEffort(effort, native);
  if (!current) return null;
  const currentRank = effortRank(current);
  const floorRank = effortRank('medium');
  if (currentRank <= floorRank) return null;
  const options = capability.effortOptions
    .filter(value => effortRank(value) >= floorRank && effortRank(value) < currentRank)
    .sort((left, right) => effortRank(left) - effortRank(right));
  return options.at(-1) || null;
}

/** Copy only durable decision fields; never retain a mutable request/config object. */
export function snapshotEffortDecision(decision = null) {
  // Literal High is a Gemini or OpenAI wire tier, not an alias for X-High.
  const native = decision?.wireMode === 'thinking-level' || decision?.nativeEffortCap === true;
  const normalize = value => decision?.wireMode === 'reasoning-effort' && value === 'high' ? value : normalizeEffort(value, native);
  return Object.freeze({
    requested: normalize(decision?.requested),
    effective: normalize(decision?.effective),
    source: typeof decision?.source === 'string' ? decision.source : 'unknown',
    model: typeof decision?.model === 'string' ? decision.model : null,
    wireMode: typeof decision?.wireMode === 'string' ? decision.wireMode : 'omitted',
    thinkingEnabled: decision?.thinkingEnabled === true,
    cap: normalize(decision?.cap),
    ...(decision?.nativeEffortCap === true ? { nativeEffortCap: true } : {}),
    ...(typeof decision?.thinkingLevel === 'string' ? { thinkingLevel: decision.thinkingLevel } : {}),
    ...(Number.isFinite(decision?.budgetTokens) ? { budgetTokens: decision.budgetTokens } : {}),
  });
}

/** Capture the decision belonging to the provider response that generated a tool call. */
export function captureParentEffortDecision(ctx = {}) {
  return snapshotEffortDecision(ctx.effortDecision ?? ctx.parentEngineDeps?.effortDecision);
}

function effortError(model, target, detail = '') {
  const error = new Error(`Sub-agent model "${model}" cannot express effort <= ${target}${detail ? ` (${detail})` : ''}. Select a compatible child model.`);
  error.code = 'SUB_AGENT_EFFORT_UNREPRESENTABLE';
  return error;
}

function capabilityContext(protocol, effortContext) {
  return { ...effortContext, protocol: protocol || effortContext?.protocol };
}

/**
 * Resolve the non-disableable child ceiling using the actual model's capabilities.
 * Unknown/omitted parent wire defaults are conservative medium, never chat/max.
 * When `targetEffort` is explicitly supplied by the sub-agent delegation (e.g.
 * a configured persona target, a tool `effort`, or a persona default such as `xhigh`),
 * that validated target becomes the child's ceiling instead of the default
 * `medium` cap, while still enforcing model capability and wire invariants.
 */
export function resolveSubAgentEffort({ parentDecision = null, model, effortContext = {}, protocol, targetEffort = null } = {}) {
  const parent = snapshotEffortDecision(parentDecision);
  const context = capabilityContext(protocol, effortContext);
  // Selection already picked a supported tier. A different fallback protocol
  // must not reinterpret a literal High/Low ceiling as X-High/Medium.
  const explicitTarget = normalizeEffort(targetEffort, true);

  // An unsupported intermediate model has no wire effort, but must not erase
  // an inherited lower ceiling when it delegates again.
  let parentTarget = parent.effective || 'medium';
  if (parent.cap && atMost(parent.cap, parentTarget)) parentTarget = parent.cap;
  // A resolved delegation target replaces the default medium ceiling; without
  // one, preserve the inherited ceiling for ordinary sub-agents.
  const target = explicitTarget || (atMost(parentTarget, 'medium') ? parentTarget : 'medium');
  const capability = getThinkingCapability(model, context);
  const isGeminiLevel = capability.thinkingProtocol === 'gemini' && capability.maxBudgetTokens === null;
  const base = {
    requested: explicitTarget || parentTarget,
    source: explicitTarget ? 'explicit' : (parent.effective ? 'inherited' : 'fallback'),
    model, cap: target, thinkingEnabled: false,
    ...(['minimal', 'low', 'high'].includes(target) ? { nativeEffortCap: true } : {}),
  };
  if (!capability.supportsThinking || capability.thinkingProtocol === 'none') {
    return snapshotEffortDecision({ ...base, effective: null, wireMode: 'unsupported' });
  }
  const effective = highestEffortAtOrBelow(target, capability.effortOptions);
  if (!effective) throw effortError(model, target);
  const wireMode = protocol === 'openai-responses' || protocol === 'openai-chat-completions' || capability.thinkingProtocol === 'openai-reasoning'
    ? 'reasoning-effort'
    : isGeminiLevel ? 'thinking-level'
      : capability.thinkingProtocol === 'anthropic-adaptive' ? 'adaptive' : 'manual';
  return snapshotEffortDecision({ ...base, effective, wireMode, thinkingEnabled: true });
}

function manualEffortForBudget(model, budget) {
  if (!Number.isFinite(budget) || budget <= 0) return null;
  // Round upward: a nonstandard budget must never masquerade as a lower tier.
  return ['medium', 'xhigh', 'max'].find(level => budget <= thinkingBudgetForEffort(model, level)) || 'ultra';
}

/** Normalize retired tiers after extraBody, without mutating caller-owned objects. */
export function normalizeEffortPayload(body, protocol) {
  if (protocol === 'openai-chat-completions') {
    const effort = normalizeOpenAIReasoningEffort(body.reasoning_effort);
    if (effort) body.reasoning_effort = effort;
    return;
  }
  const key = protocol === 'anthropic' ? 'output_config' : 'reasoning';
  const effort = protocol === 'openai-responses' ? normalizeOpenAIReasoningEffort(body[key]?.effort) : normalizeEffort(body[key]?.effort);
  if (effort && effort !== body[key].effort) body[key] = { ...body[key], effort };
}

/**
 * Read the FINAL wire payload. requested is observability only, not effective.
 * Call after all extraBody/feature-flag/mapping changes, before serialization.
 */
export function captureEffortDecision({ body = {}, model, protocol, effortContext = {}, requested = null, source = 'scenario' } = {}) {
  const context = capabilityContext(protocol, effortContext);
  const capability = getThinkingCapability(model, context);
  const base = { requested, source, model, cap: null, thinkingEnabled: false };
  if (!capability.supportsThinking || capability.thinkingProtocol === 'none') {
    return snapshotEffortDecision({ ...base, effective: null, wireMode: 'unsupported' });
  }
  if (protocol === 'openai-responses') {
    const effective = normalizeOpenAIReasoningEffort(body.reasoning?.effort);
    if (effective) return snapshotEffortDecision({ ...base, effective, wireMode: 'reasoning-effort', thinkingEnabled: true });
  } else if (protocol === 'openai-chat-completions') {
    const effective = normalizeOpenAIReasoningEffort(body.reasoning_effort);
    if (effective) return snapshotEffortDecision({ ...base, effective, wireMode: 'reasoning-effort', thinkingEnabled: true });
  } else if (body.thinking?.type === 'enabled') {
    const budgetTokens = body.thinking.budget_tokens;
    return snapshotEffortDecision({ ...base, effective: manualEffortForBudget(model, budgetTokens), wireMode: 'manual', thinkingEnabled: true, budgetTokens });
  } else if (body.thinking?.type === 'adaptive') {
    const effective = normalizeEffort(body.output_config?.effort);
    if (effective) return snapshotEffortDecision({ ...base, effective, wireMode: 'adaptive', thinkingEnabled: true });
  }
  const modelDefault = body.thinking?.type === 'disabled' ? null : capability.defaultEffort;
  return snapshotEffortDecision({ ...base, effective: modelDefault, source: modelDefault ? 'model-default' : source, wireMode: 'omitted' });
}

function removeEffortField(body, key) {
  if (!body[key] || typeof body[key] !== 'object' || Array.isArray(body[key])) {
    delete body[key];
    return;
  }
  const { effort: _effort, ...rest } = body[key];
  if (Object.keys(rest).length) body[key] = rest;
  else delete body[key];
}

/**
 * Mutate the FINAL provider body in place and return its immutable child decision.
 * The router must preserve effortConstraint even when YEAFT_THINKING_V1 is off.
 * All adapter stream/call paths invoke this AFTER extraBody, BEFORE fetch, and
 * must not subsequently rewrite reasoning/thinking/output_config/max_tokens.
 * @param {object} body Final body owned by the adapter (never caller config).
 * @param {{ model: string, protocol: string, effortContext?: object,
 *   effortConstraint: { parentDecision: object|null } }} options
 */
export function enforceSubAgentEffortPayload(body, { model, protocol, effortContext = {}, effortConstraint } = {}) {
  if (!effortConstraint) return captureEffortDecision({ body, model, protocol, effortContext });
  const decision = resolveSubAgentEffort({
    parentDecision: effortConstraint.parentDecision,
    targetEffort: effortConstraint.targetEffort ?? null,
    model, protocol, effortContext,
  });
  if (decision.wireMode === 'unsupported') {
    removeEffortField(body, 'reasoning');
    removeEffortField(body, 'output_config');
    delete body.reasoning_effort;
    delete body.thinking;
    return decision;
  }
  const context = capabilityContext(protocol, effortContext);
  const options = getModelEffortOptions(model, context);
  const wireEffort = protocol === 'openai-responses'
    ? body.reasoning?.effort
    : protocol === 'openai-chat-completions'
      ? body.reasoning_effort
      : body.output_config?.effort;
  const effective = options.includes(wireEffort) && atMost(wireEffort, decision.effective)
    ? wireEffort : decision.effective;
  // Display controls observability, not effort; retain it when enforcing the cap.
  const display = body.thinking?.display;
  if (protocol === 'openai-responses') {
    body.reasoning = { ...(body.reasoning && typeof body.reasoning === 'object' && !Array.isArray(body.reasoning) ? body.reasoning : {}), effort: effective };
    delete body.reasoning_effort;
    delete body.thinking;
    removeEffortField(body, 'output_config');
  } else if (protocol === 'openai-chat-completions') {
    body.reasoning_effort = effective;
    removeEffortField(body, 'reasoning');
    delete body.thinking;
    removeEffortField(body, 'output_config');
  } else if (decision.wireMode === 'adaptive') {
    body.thinking = { type: 'adaptive', ...(display !== undefined ? { display } : {}) };
    body.output_config = { ...(body.output_config && typeof body.output_config === 'object' && !Array.isArray(body.output_config) ? body.output_config : {}), effort: effective };
    removeEffortField(body, 'reasoning');
    delete body.reasoning_effort;
  } else {
    const capability = getThinkingCapability(model, context);
    let budget = thinkingBudgetForEffort(model, effective);
    if (!budget) throw effortError(model, decision.cap, 'no manual thinking budget');
    if (Number.isFinite(capability.maxBudgetTokens)) budget = Math.min(budget, capability.maxBudgetTokens);
    const supplied = body.thinking?.type === 'enabled' ? body.thinking.budget_tokens : null;
    if (Number.isInteger(supplied) && supplied >= 1024) budget = Math.min(budget, supplied);
    if (Number.isFinite(body.max_tokens)) budget = Math.min(budget, Math.floor(body.max_tokens) - 1);
    if (budget < 1024) throw effortError(model, decision.cap, 'max_tokens must allow at least 1024 thinking tokens');
    body.thinking = { type: 'enabled', budget_tokens: budget, ...(display !== undefined ? { display } : {}) };
    removeEffortField(body, 'output_config');
    removeEffortField(body, 'reasoning');
    delete body.reasoning_effort;
    return snapshotEffortDecision({ ...decision, effective: manualEffortForBudget(model, budget), budgetTokens: budget });
  }
  return snapshotEffortDecision({ ...decision, effective });
}
