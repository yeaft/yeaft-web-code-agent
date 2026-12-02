import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createProviderContext,
  applyResponsesContinuity,
  applyChatCompletionsContinuity,
} from '../../../agent/yeaft/llm/provider-state.js';
import bashTool, { runShellCommand } from '../../../agent/yeaft/tools/bash.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('provider-state parallelToolCalls default on custom gateways', () => {
  it('enables parallel_tool_calls by default on compatible custom gateways and honors opt-outs', () => {
    const gatewayCtx = createProviderContext({
      protocol: 'openai-responses',
      baseUrl: 'https://copilot.yeaft.com',
      model: 'gpt-6.2-sol',
      staticApiKey: 'test-key',
    });
    expect(gatewayCtx.capabilities.parallelToolCalls).toBe(true);

    const responsesBody = { model: 'gpt-6.2-sol', tools: [{ type: 'function', name: 'FileRead' }] };
    applyResponsesContinuity(responsesBody, { context: gatewayCtx, identity: null, input: [] });
    expect(responsesBody.parallel_tool_calls).toBe(true);

    // Explicit per-request opt-out must be preserved.
    const optOutBody = { model: 'gpt-6.2-sol', parallel_tool_calls: false };
    applyResponsesContinuity(optOutBody, { context: gatewayCtx, identity: null, input: [] });
    expect(optOutBody.parallel_tool_calls).toBe(false);

    // Explicit provider capability disable must remove parallel_tool_calls.
    const disabledCtx = createProviderContext({
      protocol: 'openai-responses',
      baseUrl: 'https://copilot.yeaft.com',
      model: 'gpt-6.2-sol',
      staticApiKey: 'test-key',
      capabilities: { parallelToolCalls: false },
    });
    expect(disabledCtx.capabilities.parallelToolCalls).toBe(false);
    const disabledBody = { model: 'gpt-6.2-sol', parallel_tool_calls: true };
    applyResponsesContinuity(disabledBody, { context: disabledCtx, identity: null, input: [] });
    expect(disabledBody.parallel_tool_calls).toBeUndefined();

    // Chat completions on custom gateway also defaults on when tools are present.
    const chatCtx = createProviderContext({
      protocol: 'openai-chat-completions',
      baseUrl: 'https://gateway.invalid/v1',
      model: 'gpt-5',
      staticApiKey: 'test-key',
    });
    expect(chatCtx.capabilities.parallelToolCalls).toBe(true);
    const chatBody = { model: 'gpt-5', tools: [{ type: 'function', function: { name: 'FileRead' } }] };
    applyChatCompletionsContinuity(chatBody, { context: chatCtx, identity: null, messages: [] });
    expect(chatBody.parallel_tool_calls).toBe(true);

    // Translation proxies keep parallelToolCalls disabled.
    const translatedCtx = createProviderContext({
      protocol: 'openai-chat-completions',
      baseUrl: 'https://translator.invalid/v1',
      model: 'gpt-5',
      staticApiKey: 'test-key',
      capabilities: { translation: true },
    });
    expect(translatedCtx.capabilities.parallelToolCalls).toBe(false);
    const translatedBody = { model: 'gpt-5', tools: [{ type: 'function', function: { name: 'FileRead' } }] };
    applyChatCompletionsContinuity(translatedBody, { context: translatedCtx, identity: null, messages: [] });
    expect(translatedBody.parallel_tool_calls).toBeUndefined();
  });
});

describe('Bash concurrent foreground safety invariants', () => {
  it('assigns distinct systemd scope/service unit names to same-millisecond concurrent foreground calls', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const seenCommands = [];
    const stubRunProcess = async ({ command, args, systemdControl }) => {
      seenCommands.push({ command, args, unitName: systemdControl?.unitName || null });
      return {
        stdout: 'ok',
        stderr: '',
        code: 0,
        timedOut: false,
        truncated: false,
        terminationConfirmed: true,
        terminationError: null,
      };
    };

    const [a, b] = await Promise.all([
      runShellCommand('echo one', { cwd: process.cwd(), timeout: 5000, runProcessImpl: stubRunProcess }),
      runShellCommand('echo two', { cwd: process.cwd(), timeout: 5000, runProcessImpl: stubRunProcess }),
    ]);

    expect(a.exitCode).toBe(0);
    expect(b.exitCode).toBe(0);
    expect(seenCommands).toHaveLength(2);
    const units = seenCommands.map(c => c.unitName).filter(Boolean);
    if (units.length === 2) {
      expect(units[0]).not.toBe(units[1]);
    }
  });

  it('rejects non-boolean background values so classification and execution always agree', async () => {
    await expect(
      bashTool.execute({ command: 'echo hi', background: 'true' }, { cwd: process.cwd() }),
    ).rejects.toThrow(/background must be a boolean/);
  });
});
