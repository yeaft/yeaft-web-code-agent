import { describe, it, expect } from 'vitest';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';

class MockChatAdapter {
  constructor(responses) {
    this.protocol = 'openai-chat-completions';
    this.responses = [...responses];
    this.callLog = [];
  }

  async *stream(params) {
    this.callLog.push({
      model: params.model,
      effort: params.effort,
      effortSource: params.effortSource,
      messages: structuredClone(params.messages),
    });
    params.onEffortResolved?.({
      requested: params.effort,
      effective: params.effort,
      source: params.effortSource || 'user',
      model: params.model,
      wireMode: 'reasoning-effort',
      thinkingEnabled: Boolean(params.effort),
      cap: null,
    });
    const events = this.responses.shift();
    if (!events) throw new Error('MockChatAdapter: no more responses queued');
    for (const event of events) yield event;
  }
}

function makeEngine(adapter, modelEffort = 'high') {
  return new Engine({
    adapter,
    trace: new NullTrace(),
    toolRegistry: new ToolRegistry(),
    config: {
      adapter: 'openai-chat-completions',
      model: 'gemini-4-neon',
      modelEffort,
      projectDocMaxBytes: 0,
      maxOutputTokens: 65536,
    },
  });
}

async function collectEvents(engine, prompt = 'Fix the bug') {
  const events = [];
  for await (const event of engine.query({ prompt })) {
    events.push(event);
  }
  return events;
}

describe('Engine max_tokens empty-output continuation recovery', () => {
  it('steps down effort and sends concise-action guidance after empty max_tokens, then completes', async () => {
    const adapter = new MockChatAdapter([
      [
        { type: 'thinking_delta', text: 'long reasoning loop...' },
        { type: 'usage', inputTokens: 1000, outputTokens: 65536 },
        { type: 'stop', stopReason: 'max_tokens' },
      ],
      [
        { type: 'text_delta', text: 'Here is the concrete fix.' },
        { type: 'usage', inputTokens: 1050, outputTokens: 120 },
        { type: 'stop', stopReason: 'end_turn' },
      ],
    ]);

    const events = await collectEvents(makeEngine(adapter, 'high'));

    expect(adapter.callLog).toHaveLength(2);
    expect(adapter.callLog[0].effort).toBe('high');
    expect(adapter.callLog[1].effort).toBe('medium');

    const lastUserMsg = adapter.callLog[1].messages.at(-1);
    expect(lastUserMsg.role).toBe('user');
    expect(lastUserMsg.content).toContain('max_output_tokens');
    expect(lastUserMsg.content).not.toBe('Continue');

    const continueEnd = events.find(e => e.type === 'turn_end' && e.stopReason === 'max_tokens_continue');
    expect(continueEnd).toMatchObject({ effortFrom: 'high', effortTo: 'medium' });

    const terminalEnd = events.find(e => e.type === 'turn_end' && e.terminal);
    expect(terminalEnd?.stopReason).toBe('end_turn');
    expect(events.some(e => e.type === 'error')).toBe(false);
  });

  it('stops after stepping down to floor instead of looping when empty max_tokens repeats at medium', async () => {
    const emptyMaxTokens = [
      { type: 'thinking_delta', text: 'looping thoughts...' },
      { type: 'usage', inputTokens: 1000, outputTokens: 65536 },
      { type: 'stop', stopReason: 'max_tokens' },
    ];
    const adapter = new MockChatAdapter([emptyMaxTokens, emptyMaxTokens, emptyMaxTokens, emptyMaxTokens]);

    const events = await collectEvents(makeEngine(adapter, 'high'));

    // Loop 1 (high) -> step down to medium -> Loop 2 (medium) -> already at floor, stop!
    expect(adapter.callLog.map(c => c.effort)).toEqual(['high', 'medium']);

    const errEvent = events.find(e => e.type === 'error');
    expect(errEvent).toMatchObject({ code: 'max_tokens_empty_output', retryable: false });

    const terminalEnd = events.find(e => e.type === 'turn_end' && e.terminal);
    expect(terminalEnd?.stopReason).toBe('max_tokens');
  });

  it('caps consecutive empty max_tokens continuations at two steps from xhigh (xhigh -> high -> medium)', async () => {
    const emptyMaxTokens = [
      { type: 'thinking_delta', text: 'overthinking...' },
      { type: 'usage', inputTokens: 1000, outputTokens: 65536 },
      { type: 'stop', stopReason: 'max_tokens' },
    ];
    const adapter = new MockChatAdapter([emptyMaxTokens, emptyMaxTokens, emptyMaxTokens, emptyMaxTokens]);

    const events = await collectEvents(makeEngine(adapter, 'xhigh'));

    expect(adapter.callLog.map(c => c.effort)).toEqual(['xhigh', 'high', 'medium']);

    const errEvent = events.find(e => e.type === 'error');
    expect(errEvent).toMatchObject({ code: 'max_tokens_empty_output', retryable: false });

    const terminalEnd = events.find(e => e.type === 'turn_end' && e.terminal);
    expect(terminalEnd?.stopReason).toBe('max_tokens');
  });

  it('allows one recovery attempt at medium effort and stops if it repeats empty max_tokens', async () => {
    const emptyMaxTokens = [
      { type: 'thinking_delta', text: 'still overthinking...' },
      { type: 'usage', inputTokens: 1000, outputTokens: 65536 },
      { type: 'stop', stopReason: 'max_tokens' },
    ];
    const adapter = new MockChatAdapter([emptyMaxTokens, emptyMaxTokens, emptyMaxTokens]);

    const events = await collectEvents(makeEngine(adapter, 'medium'));

    expect(adapter.callLog.map(c => c.effort)).toEqual(['medium', 'medium']);
    expect(adapter.callLog[1].messages.at(-1).content).toContain('max_output_tokens');

    const errEvent = events.find(e => e.type === 'error');
    expect(errEvent).toMatchObject({ code: 'max_tokens_empty_output', retryable: false });

    const terminalEnd = events.find(e => e.type === 'turn_end' && e.terminal);
    expect(terminalEnd?.stopReason).toBe('max_tokens');
  });

  it('preserves standard Continue and effort when max_tokens produced partial visible text', async () => {
    const adapter = new MockChatAdapter([
      [
        { type: 'text_delta', text: 'Part 1 of the answer...' },
        { type: 'usage', inputTokens: 1000, outputTokens: 4096 },
        { type: 'stop', stopReason: 'max_tokens' },
      ],
      [
        { type: 'text_delta', text: ' Part 2 completed.' },
        { type: 'usage', inputTokens: 1200, outputTokens: 500 },
        { type: 'stop', stopReason: 'end_turn' },
      ],
    ]);

    const events = await collectEvents(makeEngine(adapter, 'high'));

    expect(adapter.callLog.map(c => c.effort)).toEqual(['high', 'high']);
    expect(adapter.callLog[1].messages.at(-1)).toEqual({ role: 'user', content: 'Continue' });

    const terminalEnd = events.find(e => e.type === 'turn_end' && e.terminal);
    expect(terminalEnd?.stopReason).toBe('end_turn');
    expect(events.some(e => e.type === 'error')).toBe(false);
  });
});
