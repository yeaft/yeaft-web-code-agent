// Sub-agent ownership, driver cleanup, and collectable follow-up replies.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { STATUS } from '../../../agent/yeaft/sub-agent/status.js';
import { _resetNotifications, enqueueTerminalNotification, peekPendingNotifications } from '../../../agent/yeaft/sub-agent/notifications.js';
import { makeLiveness } from '../../../agent/yeaft/sub-agent/liveness.js';
import { _resetAgentRegistry, getAgentRegistry } from '../../../agent/yeaft/tools/agent.js';

import agentTool from '../../../agent/yeaft/tools/agent.js';
import sendMessage from '../../../agent/yeaft/tools/send-message.js';
import waitAgent from '../../../agent/yeaft/tools/wait-agent.js';
import closeAgent from '../../../agent/yeaft/tools/close-agent.js';
import listAgents from '../../../agent/yeaft/tools/list-agents.js';
import { ToolRegistry, isToolErrorOutput } from '../../../agent/yeaft/tools/registry.js';
import { defineTool } from '../../../agent/yeaft/tools/types.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { Engine } from '../../../agent/yeaft/engine.js';

const echoTool = defineTool({
  name: 'echo',
  description: 'echo input',
  parameters: { type: 'object', properties: {} },
  async execute(input) { return JSON.stringify({ echo: input }); },
});

function mkParentRegistry() {
  const reg = new ToolRegistry();
  reg.registerAll([echoTool, agentTool, sendMessage, waitAgent, closeAgent, listAgents]);
  return reg;
}

function mkDeps(adapter, overrides = {}) {
  return {
    adapter,
    trace: new NullTrace(),
    config: { model: 'test-model', maxOutputTokens: 1024, _readOnly: true, language: 'en' },
    parentToolRegistry: mkParentRegistry(),
    parentName: 'TestParent',
    parentVpId: 'vp-test',
    parentVpPersona: { vpId: 'vp-test', persona: 'You are TestPersona.' },
    ...overrides,
  };
}


describe('wait-agent envelope shape', () => {
  beforeEach(() => {
    _resetAgentRegistry();
    _resetNotifications();
  });

  it('reports a completed but budget-limited child as a retrieved reply, not a tool failure', async () => {
    const sessionId = 'wait-budget-session';
    const id = 'child-budget';
    const budget = {
      status: 'budget_exceeded', reason: 'max_tool_calls', partial_output: 'partial evidence',
      final_report: { text: 'partial evidence', truncated: true }, usage: { turns: 1 },
    };
    const agent = {
      id, name: 'budget child', parentSessionId: sessionId, status: STATUS.COMPLETED,
      error: budget.reason, result: budget, resultRevision: 2, promptReplyPending: true,
      outputFile: '/logs/child-budget.jsonl', liveness: { ...makeLiveness(), toolUseCount: 1 },
    };
    getAgentRegistry().set(id, agent);

    const requests = [];
    let pendingAfterWait;
    const adapter = { async *stream(input) {
      requests.push(input);
      if (requests.length === 1) {
        // Queue after the engine snapshots pre-existing notifications at turn entry.
        const notification = enqueueTerminalNotification({ agentId: id, status: agent.status, parentSessionId: sessionId });
        expect(peekPendingNotifications({ sessionId })).toContain(notification);
        yield { type: 'tool_call', id: 'collected', name: 'WaitAgent', input: { agent_id: id } };
        yield { type: 'tool_call', id: 'missing', name: 'WaitAgent', input: { agent_id: 'unknown-child' } };
        yield { type: 'stop', stopReason: 'tool_use' };
      } else {
        pendingAfterWait = peekPendingNotifications({ sessionId });
        yield { type: 'text_delta', text: 'The child returned partial evidence.' };
        yield { type: 'stop', stopReason: 'end_turn' };
      }
    } };
    const engine = new Engine({ adapter, trace: new NullTrace(), toolRegistry: mkParentRegistry(),
      config: { model: 'test-model', maxOutputTokens: 1024 } });
    const events = [];
    for await (const event of engine.query({ prompt: 'Wait for the child agent', sessionId })) events.push(event);

    const collected = events.find(event => event.type === 'tool_end' && event.id === 'collected');
    const missing = events.find(event => event.type === 'tool_end' && event.id === 'missing');
    expect(collected.isError).toBe(false);
    expect(missing.isError).toBe(true);
    expect(JSON.parse(missing.output).error).toBe('Agent not found: unknown-child');
    const envelope = JSON.parse(collected.output);
    expect(envelope).toMatchObject({
      status: STATUS.COMPLETED, lifecycle: { terminal: true }, agentError: budget.reason,
      budgetExceeded: true, outcome: { status: 'incomplete', complete: false, reason: 'budget_exceeded' },
      result: budget.partial_output, partial_output: budget.partial_output, final_report: budget.final_report,
      budget_reason: budget.reason, budget_usage: budget.usage, truncated: true, outputFile: agent.outputFile,
      liveness: { toolUseCount: 1 }, mustCollectReply: false, resultRef: expect.stringMatching(/^child-budget:2:/),
    });
    expect(envelope).not.toHaveProperty('error');
    expect(requests).toHaveLength(2);
    expect(requests[1].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', toolCallId: 'collected', isError: false }),
      expect.objectContaining({ role: 'tool', toolCallId: 'missing', isError: true }),
    ]));
    expect(pendingAfterWait).toEqual([]);
    const repeat = JSON.parse(await waitAgent.execute({ agent_id: id }, { sessionId }));
    expect(repeat).toMatchObject({ alreadyCollected: true, resultRef: envelope.resultRef, agentError: budget.reason });
    for (const prop of ['result', 'partial_output', 'final_report', 'error']) expect(repeat).not.toHaveProperty(prop);
  });

  it('scoped tools reject agents owned by another session', async () => {
    const agents = getAgentRegistry();
    agents.set('agent-owned-a', {
      id: 'agent-owned-a', name: 'owned-a', status: STATUS.IDLE,
      result: 'secret result', lastResult: '', error: null, messages: [],
      usage: { turns: 1 }, outputFile: '/tmp/secret.log', liveness: makeLiveness(),
      parentSessionId: 'session-a', parentVpId: 'vp-a',
      pendingPrompts: [],
    });
    agents.set('agent-owned-b', {
      id: 'agent-owned-b', name: 'owned-b', status: STATUS.IDLE,
      result: 'visible result', lastResult: '', error: null, messages: [],
      usage: { turns: 1 }, outputFile: '/tmp/visible.log', liveness: makeLiveness(),
      parentSessionId: 'session-b', parentVpId: 'vp-b',
      pendingPrompts: [],
    });
    const ctxB = { parentEngineDeps: { parentSessionId: 'session-b', parentVpId: 'vp-b' } };

    const deniedWait = JSON.parse(await waitAgent.execute({ agent_id: 'agent-owned-a' }, ctxB));
    expect(deniedWait.error).toMatch(/not found/i);
    const deniedPrompt = JSON.parse(await sendMessage.execute({ agent_id: 'agent-owned-a', message: 'steal' }, ctxB));
    expect(deniedPrompt.error).toMatch(/not found/i);
    const deniedClose = JSON.parse(await closeAgent.execute({ agent_id: 'agent-owned-a' }, ctxB));
    expect(deniedClose.error).toMatch(/not found/i);

    const listed = JSON.parse(await listAgents.execute({}, ctxB));
    expect(listed.agents.map(a => a.id)).toEqual(['agent-owned-b']);
    const ownWait = JSON.parse(await waitAgent.execute({ agent_id: 'agent-owned-b' }, ctxB));
    expect(ownWait.result).toBe('visible result');
  });

  it('collects PromptAgent revisions once each without reusing continuation evidence for the original delegation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'child-reply-revision-'));
    let calls = 0;
    let releaseFollowUp;
    const followUpGate = new Promise(resolve => { releaseFollowUp = resolve; });
    const reply = 'evidence '.repeat(3000);
    const continuationReply = 'Task B evidence';
    const adapter = { async *stream() {
      const call = calls++;
      if (call > 0) await followUpGate;
      // Task C fails persistently: the Engine retries it once, then gives up.
      if (call >= 3) {
        yield { type: 'error', error: 'Task C failed', retryable: false };
        return;
      }
      yield { type: 'text_delta', text: call === 2 ? continuationReply : reply };
      yield { type: 'stop', stopReason: 'end_turn' };
    } };
    const deps = mkDeps(adapter, { subAgentLogDir: dir });
    deps.config = { ...deps.config, llmRetry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 } };
    const ctx = { cwd: dir, queryTurnId: 'reply-query', sessionId: 'ctx-session', senderVpId: 'vp-test', parentEngineDeps: deps };
    const spec = { name: 'revisions', mission: 'Return evidence' };
    const assertRetryRejected = async () => {
      const retry = JSON.parse(await agentTool.execute({ ...spec, name: 'original-retry' }, ctx));
      expect(retry).toMatchObject({ agentId: agent.id, error: expect.stringMatching(/Delegation evidence superseded/) });
      for (const key of ['success', 'reused', 'result', 'resultRef', 'outputFile', 'taskId']) expect(retry).not.toHaveProperty(key);
      expect(getAgentRegistry().size).toBe(1);
    };
    let agent;
    try {
      const spawned = JSON.parse(await agentTool.execute(spec, ctx));
      agent = getAgentRegistry().get(spawned.agentId);
      // The runner must not discard ctx ownership when deps omit the session.
      expect(agent.parentSessionId).toBe('ctx-session');
      const first = JSON.parse(await waitAgent.execute({ agent_id: agent.id, timeout_ms: 2000 }, ctx));
      expect(first.result).toBe(reply);
      expect(first.status).toBe(STATUS.IDLE);
      const repeated = JSON.parse(await waitAgent.execute({ agent_id: agent.id }, ctx));
      expect(repeated).toMatchObject({ alreadyCollected: true, resultRef: first.resultRef });
      expect(repeated).not.toHaveProperty('result');
      expect(JSON.stringify(repeated).length).toBeLessThan(2500);
      expect(JSON.parse(await agentTool.execute(spec, ctx))).toMatchObject({ reused: true, resultRef: first.resultRef });
      // Retry synchronously at acceptance, before the driver can start B or
      // increment resultRevision. The queue itself must reserve ownership.
      const promptPromise = sendMessage.execute({ agent_id: agent.id, message: 'Return identical evidence again' }, ctx);
      const queuedRetryPromise = assertRetryRejected();
      expect(JSON.parse(await promptPromise).success).toBe(true);
      await queuedRetryPromise;
      expect(agent.collectedResultRef).toBe(first.resultRef);
      const live = JSON.parse(await waitAgent.execute({ agent_id: agent.id, timeout_ms: 10 }, ctx));
      expect(live).toMatchObject({ status: STATUS.RUNNING, timedOut: true, mustCollectReply: true, stale: false });
      expect(live).not.toHaveProperty('alreadyCollected');
      expect(live.next_steps).toMatch(/must be collected/i);
      expect(live.next_steps).toMatch(/Call WaitAgent again/i);
      expect(agent.promptReplyPending).toBe(true);
      await assertRetryRejected();
      expect(agent.promptReplyPending).toBe(true);
      const abort = new AbortController();
      abort.abort();
      const cancelled = await waitAgent.execute({ agent_id: agent.id }, { ...ctx, signal: abort.signal });
      expect(isToolErrorOutput(cancelled)).toBe(true);
      expect(JSON.parse(cancelled).error).toBe('Wait cancelled');
      expect(agent.abortController.signal.aborted).toBe(false);
      releaseFollowUp();
      await vi.waitFor(() => expect(agent.status).toBe(STATUS.IDLE));
      await assertRetryRejected();
      expect(agent.collectedResultRef).toBe(first.resultRef);
      const second = JSON.parse(await waitAgent.execute({ agent_id: agent.id, timeout_ms: 2000 }, ctx));
      expect(second).toMatchObject({ status: STATUS.IDLE, result: reply, mustCollectReply: false });
      expect(second.resultRef).not.toBe(first.resultRef);
      expect(agent.resultRevision).toBe(2);
      expect(agent.promptReplyPending).toBe(false);
      expect(agent.promptReplyPendingAt).toBeNull();
      expect(JSON.parse(await waitAgent.execute({ agent_id: agent.id }, ctx))).toMatchObject({ alreadyCollected: true, resultRef: second.resultRef });
      await assertRetryRejected();
      expect(JSON.parse(await sendMessage.execute({ agent_id: agent.id, message: 'Task B: return different evidence' }, ctx)).success).toBe(true);
      const third = JSON.parse(await waitAgent.execute({ agent_id: agent.id, timeout_ms: 2000 }, ctx));
      expect(third).toMatchObject({ status: STATUS.IDLE, result: continuationReply });
      expect(third.resultRef).not.toBe(first.resultRef);
      await assertRetryRejected();
      expect(agent.collectedResultRef).toBe(third.resultRef);
      expect(JSON.parse(await waitAgent.execute({ agent_id: agent.id }, ctx))).toMatchObject({ alreadyCollected: true, resultRef: third.resultRef });
      expect(JSON.parse(await sendMessage.execute({ agent_id: agent.id, message: 'Task C: fail without a result' }, ctx)).success).toBe(true);
      const failedOutput = await waitAgent.execute({ agent_id: agent.id, timeout_ms: 2000 }, ctx);
      expect(isToolErrorOutput(failedOutput)).toBe(false);
      const failed = JSON.parse(failedOutput);
      expect(failed).toMatchObject({ status: STATUS.FAILED, agentError: 'Task C failed', result: '' });
      expect(failed.next_steps).toContain('agentError');
      expect(failed.resultRef).not.toBe(third.resultRef);
      expect(agent.resultRevision).toBe(4);
      await assertRetryRejected();
      expect(agent.collectedResultRef).toBe(failed.resultRef);
      expect(JSON.parse(await waitAgent.execute({ agent_id: agent.id }, ctx))).toMatchObject({ alreadyCollected: true, resultRef: failed.resultRef });
      const closed = JSON.parse(await closeAgent.execute({ agent_id: agent.id }, ctx));
      expect(closed.status).toBe(STATUS.FAILED);
      expect(agent.abortController.signal.aborted).toBe(true);
      await agent.driverPromise;
      expect(calls).toBe(5);
    } finally {
      releaseFollowUp();
      if (agent) {
        await closeAgent.execute({ agent_id: agent.id }, ctx);
        await agent.driverPromise;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
