import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAIChatCompletionsAdapter } from '../../../agent/yeaft/llm/openai-chat-completions.js';
import { AdapterRouter } from '../../../agent/yeaft/llm/router.js';
import { createLLMAdapter } from '../../../agent/yeaft/llm/adapter.js';
import {
  createProviderContext,
  createProviderState,
  replayProviderState,
  bindProviderState,
} from '../../../agent/yeaft/llm/provider-state.js';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ConversationStore } from '../../../agent/yeaft/conversation/persist.js';
import { closeConversationHistoryIndexes } from '../../../agent/yeaft/conversation/history-index.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import { defineTool } from '../../../agent/yeaft/tools/types.js';
const identity = {
  instanceScope: 'fixture-instance',
  ownerScope: 'fixture-owner',
  sessionId: 'session_chat_comp',
  vpId: 'vp',
  threadId: 'main',
};

const json = body => new Response(JSON.stringify(body), {
  headers: { 'content-type': 'application/json' },
});

function sse(events) {
  const text = events
    .map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`)
    .join('');
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 17) controller.enqueue(bytes.slice(i, i + 17));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

async function collect(stream) {
  const out = [];
  for await (const event of stream) out.push(event);
  return out;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('OpenAI Chat Completions protocol adapter & continuity', () => {
  it('keeps surviving ViewImage slot labels next to their images in the follow-up user message', async () => {
    const model = 'gpt-4.1';
    const fetch = vi.fn(async () => json({ id: 'chatcmpl-1', model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
    vi.stubGlobal('fetch', fetch);
    const text = value => ({ type: 'text', text: value });
    const image = data => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
    await new OpenAIChatCompletionsAdapter({ apiKey: 'fixture', baseUrl: 'https://chat.invalid/v1' }).call({ model, messages: [
      { role: 'user', content: 'Compare screenshots' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'batch', name: 'ViewImage', input: {} }] },
      { role: 'tool', toolCallId: 'batch', content: [text('metadata'), text('ViewImage batch item 1: "omitted.png"'),
        text('[Image not sent]'), text('ViewImage batch item 3: "a.png"'), text('[Preview]'), image('YWJj'),
        text('ViewImage batch item 4: "b.png"'), image('ZGVm')] },
    ] });
    const wire = JSON.parse(fetch.mock.lastCall[1].body).messages;
    expect(wire.at(-2)).toMatchObject({ role: 'tool', tool_call_id: 'batch', content: expect.stringContaining('omitted.png') });
    expect(wire.at(-1)).toEqual({ role: 'user', content: [text('[Attached media from tool result batch]'),
      text('ViewImage batch item 3: "a.png"'), expect.objectContaining({ type: 'image_url', image_url: expect.objectContaining({ url: 'data:image/png;base64,YWJj' }) }),
      text('ViewImage batch item 4: "b.png"'), expect.objectContaining({ type: 'image_url', image_url: expect.objectContaining({ url: 'data:image/png;base64,ZGVm' }) }),
    ] });
  });

  it('routes explicit openai-chat-completions (including Gemini/Claude models) and normalizes legacy aliases', async () => {
    const requests = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      requests.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
      return json({
        id: 'chatcmpl-1',
        model: 'gemini-4-neon',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16, prompt_tokens_details: { cached_tokens: 8 }, completion_tokens_details: { reasoning_tokens: 2 } },
      });
    }));

    const router = new AdapterRouter({
      providers: [
        {
          name: 'copilot',
          baseUrl: 'https://copilot.invalid/v1',
          apiKey: 'secret-key',
          protocol: 'openai-chat-completions',
          models: ['gemini-4-neon', 'claude-sonnet-4'],
        },
        {
          name: 'legacy',
          baseUrl: 'https://legacy.invalid/v1',
          apiKey: 'legacy-key',
          protocol: 'chat-completions',
          models: ['custom-model'],
        },
      ],
    });

    const geminiResult = await router.call({
      model: 'copilot/gemini-4-neon',
      system: 'Be concise.',
      messages: [{ role: 'user', content: 'hi' }],
      effort: 'xhigh',
      effortSource: 'user',
      requestIdentity: identity,
    });
    expect(geminiResult).toMatchObject({
      text: 'ok',
      stopReason: 'end_turn',
      usage: {
        inputTokens: 12,
        outputTokens: 4,
        cacheReadTokens: 8,
        reasoningTokens: 2,
        cacheTokensAreIncludedInInput: true,
      },
    });
    expect(requests[0].url).toBe('https://copilot.invalid/v1/chat/completions');
    expect(requests[0].body).toMatchObject({
      model: 'gemini-4-neon',
      max_completion_tokens: 4096,
      reasoning_effort: 'xhigh',
      messages: [
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: 'hi' },
      ],
    });
    expect(requests[0].body.prompt_cache_key).toMatch(/^yeaft:[a-f0-9]{48}$/);

    // Explicit openai-chat-completions also works for Claude models and legacy alias
    await router.call({ model: 'copilot/claude-sonnet-4', messages: [{ role: 'user', content: 'hi' }] });
    expect(requests[1].url).toBe('https://copilot.invalid/v1/chat/completions');

    await router.call({ model: 'legacy/custom-model', messages: [{ role: 'user', content: 'hi' }] });
    expect(requests[2].url).toBe('https://legacy.invalid/v1/chat/completions');

    // Direct factory supports openai-chat-completions
    const direct = await createLLMAdapter({ adapter: 'openai-chat-completions', apiKey: 'k', baseUrl: 'https://direct.invalid/v1' });
    expect(direct).toBeInstanceOf(OpenAIChatCompletionsAdapter);
  });

  it('streams reasoning_text and reasoning_opaque, persists signed providerState, and replays them verbatim across Engine tool loops', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yeaft-chat-comp-loop-'));
    try {
      const requests = [];
      const execute = vi.fn(async () => 'file-content-ok');
      const registry = new ToolRegistry();
      registry.register(defineTool({
        name: 'Read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        readOnly: true,
        execute,
      }));

      let callNum = 0;
      vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
        callNum += 1;
        requests.push(JSON.parse(init.body));
        if (callNum === 1) {
          return sse([
            {
              id: 'chatcmpl-turn1',
              model: 'gemini-4-neon',
              choices: [{ index: 0, delta: { role: 'assistant', reasoning_text: 'Checking file first.' }, finish_reason: null }],
            },
            {
              id: 'chatcmpl-turn1',
              model: 'gemini-4-neon',
              choices: [{
                index: 0,
                delta: {
                  reasoning_opaque: 'OPAQUE-GEMINI-THOUGHT-SIGNATURE-1',
                  tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"path":' } }],
                },
                finish_reason: null,
              }],
            },
            {
              id: 'chatcmpl-turn1',
              model: 'gemini-4-neon',
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }],
                },
                finish_reason: 'tool_calls',
              }],
            },
            {
              id: 'chatcmpl-turn1',
              model: 'gemini-4-neon',
              choices: [],
              usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125, completion_tokens_details: { reasoning_tokens: 10 } },
            },
            '[DONE]',
          ]);
        }
        return sse([
          {
            id: 'chatcmpl-turn2',
            model: 'gemini-4-neon',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'Done reading.' }, finish_reason: 'stop' }],
          },
          {
            id: 'chatcmpl-turn2',
            model: 'gemini-4-neon',
            choices: [],
            usage: { prompt_tokens: 140, completion_tokens: 10, total_tokens: 150, prompt_tokens_details: { cached_tokens: 95 } },
          },
          '[DONE]',
        ]);
      }));

      const provider = {
        name: 'copilot',
        baseUrl: 'https://copilot.invalid/v1',
        apiKey: 'PRIVATE-COPILOT-KEY',
        protocol: 'openai-chat-completions',
        models: ['gemini-4-neon'],
      };
      const store = new ConversationStore(dir);
      const engine = new Engine({
        adapter: new AdapterRouter({ providers: [provider] }),
        trace: new NullTrace(),
        toolRegistry: registry,
        conversationStore: store,
        yeaftDir: dir,
        vpId: 'vp',
        config: {
          model: 'copilot/gemini-4-neon',
          providers: [provider],
          maxOutputTokens: 4096,
          modelEffort: 'xhigh',
          projectDocMaxBytes: 0,
          llmRetry: { maxRetries: 0 },
        },
      });

      const events = await collect(engine.query({ prompt: 'Read README.md', sessionId: 'session_chat_comp', workDir: dir }));
      expect(events.filter(e => e.type === 'error')).toEqual([]);
      expect(events.some(e => e.type === 'thinking_delta' && e.text === 'Checking file first.')).toBe(true);
      expect(events.some(e => e.type === 'provider_activity')).toBe(true);
      expect(events.filter(e => e.type === 'text_delta').map(e => e.text).join('')).toBe('Done reading.');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledWith({ path: 'README.md' }, expect.anything());

      // Second request MUST replay reasoning_opaque & reasoning_text verbatim on the assistant message
      expect(requests).toHaveLength(2);
      const replayedAssistant = requests[1].messages.find(m => m.role === 'assistant');
      expect(replayedAssistant).toMatchObject({
        role: 'assistant',
        reasoning_opaque: 'OPAQUE-GEMINI-THOUGHT-SIGNATURE-1',
        reasoning_text: 'Checking file first.',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"path":"README.md"}' } }],
      });
      const toolMsg = requests[1].messages.find(m => m.role === 'tool');
      expect(toolMsg).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
      expect(toolMsg.content).toContain('file-content-ok');

      // Persisted state survives restart and stays fenced to the owning VP
      const restarted = new ConversationStore(dir);
      const ownHistory = restarted.loadSessionHistoryForVp('session_chat_comp', 'vp');
      expect(ownHistory.some(row => row.providerState?.protocol === 'openai-chat-completions')).toBe(true);
      const otherVpHistory = restarted.loadSessionHistoryForVp('session_chat_comp', 'other-vp');
      expect(otherVpHistory.every(row => row.providerState === undefined)).toBe(true);
    } finally {
      await closeConversationHistoryIndexes();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fences signed Chat Completions providerState by owner, origin and projection', () => {
    const ctx = (overrides = {}) => createProviderContext({
      protocol: 'openai-chat-completions',
      baseUrl: 'https://copilot.invalid/v1',
      providerId: 'copilot',
      staticApiKey: 'key-1',
      model: 'gemini-4-neon',
      ...overrides,
    });
    const items = [{
      type: 'assistant_message',
      content: 'checking',
      reasoning_opaque: 'OPAQUE-SIG',
      reasoning_text: 'thought',
      tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'Read', arguments: '{"path":"a"}' } }],
    }];
    const msg = {
      role: 'assistant',
      content: 'checking',
      toolCalls: [{ id: 'tc1', name: 'Read', input: { path: 'a' } }],
    };
    msg.providerState = bindProviderState(createProviderState({ context: ctx(), identity, items }), msg);

    expect(replayProviderState(msg, ctx(), identity)).toEqual(items);
    expect(() => replayProviderState(msg, ctx({ model: 'gemini-4-carbon' }), identity)).toThrow(/origin changed/);
    expect(() => replayProviderState(msg, ctx(), { ...identity, sessionId: 'other' })).toThrow(/owner changed/);
    expect(() => replayProviderState({ ...msg, content: 'tampered' }, ctx(), identity)).toThrow(/projection changed/);
    expect(() => createProviderState({ context: ctx(), items })).toThrow(/request identity/);
  });

});
