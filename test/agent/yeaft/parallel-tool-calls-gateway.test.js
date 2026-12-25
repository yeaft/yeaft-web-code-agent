import { describe, it, expect, vi, afterEach } from 'vitest';
import { OpenAIResponsesAdapter } from '../../../agent/yeaft/llm/openai-responses.js';
import { OpenAIChatCompletionsAdapter } from '../../../agent/yeaft/llm/openai-chat-completions.js';
import { createBashTool, runShellCommand } from '../../../agent/yeaft/tools/bash.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

describe('provider-state parallelToolCalls default on custom gateways', () => {
  it('retries once without auto-added parallel_tool_calls when a custom gateway rejects it with HTTP 400', async () => {
    const tools = [{ name: 'FileRead', description: 'Read file', parameters: { type: 'object', properties: {} } }];
    const messages = [{ role: 'user', content: 'hello' }];
    const rejectParallel = () => jsonResponse({
      error: { message: 'Unknown parameter: parallel_tool_calls', code: 'unknown_parameter', param: 'parallel_tool_calls' },
    }, 400);

    // 1. OpenAI Responses adapter
    const responsesFetch = vi.fn()
      .mockResolvedValueOnce(rejectParallel())
      .mockResolvedValueOnce(jsonResponse({ id: 'resp_1', status: 'completed', output_text: 'ok', output: [] }));
    vi.stubGlobal('fetch', responsesFetch);
    const responsesAdapter = new OpenAIResponsesAdapter({ apiKey: 'test-key', baseUrl: 'https://gateway.invalid/v1' });
    await responsesAdapter.call({ model: 'gpt-5', system: 'sys', messages, tools });
    expect(responsesFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(responsesFetch.mock.calls[0][1].body).parallel_tool_calls).toBe(true);
    expect(JSON.parse(responsesFetch.mock.calls[1][1].body).parallel_tool_calls).toBeUndefined();

    // 2. OpenAI Chat Completions adapter
    const chatFetch = vi.fn()
      .mockResolvedValueOnce(rejectParallel())
      .mockResolvedValueOnce(jsonResponse({
        id: 'chatcmpl_1',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }));
    vi.stubGlobal('fetch', chatFetch);
    const chatAdapter = new OpenAIChatCompletionsAdapter({ apiKey: 'test-key', baseUrl: 'https://gateway.invalid/v1' });
    await chatAdapter.call({ model: 'gpt-5', system: 'sys', messages, tools });
    expect(chatFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(chatFetch.mock.calls[0][1].body).parallel_tool_calls).toBe(true);
    expect(JSON.parse(chatFetch.mock.calls[1][1].body).parallel_tool_calls).toBeUndefined();
  });

});

describe('Bash concurrent foreground safety invariants', () => {
  it('suggests a combined capability check only for actual missing dependencies, never replaying a command', async () => {
    const runProcessImpl = vi.fn();
    const bash = createBashTool({ runProcessImpl });
    const run = async (code, stderr, extra = {}) => {
      runProcessImpl.mockResolvedValueOnce({ code, stdout: 'partial progress', stderr, ...extra });
      return JSON.parse(await bash.execute({ command: 'app --check' }, {
        cwd: process.cwd(), runtimePlatform: { platform: 'darwin', defaultShell: '/bin/sh', shellFamily: 'posix' },
      }));
    };
    const missing = '/bin/bash: line 1: identify: command not found';
    expect(await run(127, missing)).toMatchObject({ exitCode: 127, replaySafe: false, hint: expect.stringContaining('command -v') });
    expect(await run(1, "ModuleNotFoundError: No module named 'example'")).toMatchObject({ hint: expect.stringContaining('find_spec') });
    expect(await run(1, 'AssertionError: command not found')).not.toHaveProperty('hint');
    expect(await run(127, missing, { timedOut: true })).not.toHaveProperty('hint');
    const colored = "\x1b[1;35mModuleNotFoundError\x1b[0m: \x1b[35mNo module named 'requests'\x1b[0m\r\n";
    expect(await run(1, colored)).toMatchObject({
      hint: expect.stringContaining('find_spec'), output: expect.stringContaining(colored), replaySafe: false,
    });
    expect(await run(127, '/bin/sh: 1: \x1b[31midentify\x1b[0m: not found')).toMatchObject({ hint: expect.stringContaining('command -v') });
    expect(await run(1, `AssertionError: ${colored}`)).not.toHaveProperty('hint');
    expect(await run(1, colored, { timedOut: true })).not.toHaveProperty('hint');
    expect(runProcessImpl).toHaveBeenCalledTimes(8);
  });

  it('assigns distinct systemd scope/service unit names to same-millisecond concurrent foreground calls', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const seenOptions = [];
    const stubRunProcess = async (command, args, options) => {
      seenOptions.push({ command, args, unit: options?.systemdScope?.unit || null });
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
    expect(seenOptions).toHaveLength(2);
    const units = seenOptions.map(c => c.unit).filter(Boolean);
    if (units.length === 2) {
      expect(units[0]).not.toBe(units[1]);
    }
  });

});
