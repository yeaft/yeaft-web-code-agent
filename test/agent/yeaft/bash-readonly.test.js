import { describe, it, expect } from 'vitest';
import { isSafeReadOnlyBashCommand } from '../../../agent/yeaft/tools/bash-readonly.js';
import bashTool from '../../../agent/yeaft/tools/bash.js';
import { defineTool } from '../../../agent/yeaft/tools/types.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import {
  createProviderContext,
  applyResponsesContinuity,
  applyChatCompletionsContinuity,
} from '../../../agent/yeaft/llm/provider-state.js';

describe('isSafeReadOnlyBashCommand', () => {
  it('allows provably read-only inspection commands, pipelines, and harmless stderr redirects', () => {
    const allowed = [
      'ls -la',
      'pwd && ls -la /app',
      'ps -eo pid,ppid,args && ss -ltnp',
      'file kv-server && readelf -hW kv-server && nm -n kv-server | rg -i server',
      'git status',
      'git -C /app --no-pager log -n 5 --oneline',
      'git diff --stat HEAD~1',
      'git branch --show-current',
      'find . -maxdepth 2 -name "*.js"',
      'fd "*.js" src',
      'LANG=C sort file.txt | uniq -c | head -n 20',
      'sed -n "1,40p" package.json',
      'command -v gcc python3 gdb',
      'ls /nonexistent 2>/dev/null || true',
      'rg -n "pattern" src 2>&1 | wc -l',
      'env | rg PATH',
      'date -u',
      'echo "hello > not-a-redirect $(not-eval)"',
      "echo 'single > $(quoted) `safe`'",
    ];

    // Note: double-quoted `$(...)` is conservatively rejected by shell expansion rules.
    for (const cmd of allowed) {
      if (cmd.includes('"hello > not-a-redirect $(not-eval)"')) {
        expect(isSafeReadOnlyBashCommand(cmd), cmd).toBe(false);
      } else {
        expect(isSafeReadOnlyBashCommand(cmd), cmd).toBe(true);
      }
    }
    expect(isSafeReadOnlyBashCommand('echo "hello > literal"')).toBe(true);
  });

  it('rejects mutating commands, redirections, substitutions, subshells, and unsafe flags', () => {
    const rejected = [
      '',
      '   ',
      null,
      undefined,
      'ls\nrm -rf /tmp/x',
      'echo hi > out.txt',
      'cat a >> b',
      'ls &> log.txt',
      'cat 3<>file',
      'echo $(whoami)',
      'echo "$(id)"',
      'echo `id`',
      'diff <(ls a) <(ls b)',
      '(ls -la)',
      '{ ls -la; }',
      'ls -la &',
      "ls 'unterminated",
      'rm -f foo',
      'mv a b',
      'cp a b',
      'mkdir -p dir',
      'touch file',
      'chmod +x script.sh',
      'node -e "console.log(1)"',
      'python3 -c "print(1)"',
      'npm test',
      'make',
      'gcc main.c -o main',
      'curl https://example.com',
      'sh -c "ls"',
      'bash -lc "ls"',
      'git commit -m test',
      'git checkout main',
      'git -c core.pager=sh log',
      'git diff --output=/tmp/d.patch',
      'git diff -o /tmp/d.patch',
      'git branch new-branch',
      'git branch -D old',
      'find . -delete',
      'find . -exec rm {} +',
      'fd -x rm',
      'fd --exec echo',
      'sort -o out.txt in.txt',
      'sort -uo out.txt in.txt',
      'tail -f app.log',
      'sed -i "s/a/b/" file.txt',
      'sed "s/a/b/w out.txt" file.txt',
      'env rm -rf /tmp/x',
      'date -s "2020-01-01"',
      'xxd in.bin out.txt',
      'command ls',
    ];

    for (const cmd of rejected) {
      expect(isSafeReadOnlyBashCommand(cmd), String(cmd)).toBe(false);
    }
  });
});

describe('bashTool concurrency metadata', () => {
  it('keeps isReadOnly false for policy gates while enabling parallel lane for safe foreground commands', () => {
    expect(bashTool.isReadOnly({ command: 'ls -la' })).toBe(false);
    expect(bashTool.parallelExecutionPolicy).toBe('read-only-verified');
    if (process.platform !== 'win32') {
      expect(bashTool.isConcurrencySafe({ command: 'ls -la' })).toBe(true);
      expect(bashTool.isConcurrencySafe({ command: 'ls -la', background: true })).toBe(false);
      expect(bashTool.isConcurrencySafe({ command: 'npm test' })).toBe(false);
    }
  });
});

describe('Engine parallel execution with read-only-verified tools', () => {
  it('runs read-only-verified calls concurrently and keeps unsafe calls as serial barriers', async () => {
    let active = 0;
    let maxActive = 0;
    const order = [];

    const verifiedShell = defineTool({
      name: 'VerifiedShell',
      description: 'test tool',
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
      isReadOnly: () => false,
      parallelExecutionPolicy: 'read-only-verified',
      isConcurrencySafe: (input) => isSafeReadOnlyBashCommand(input?.command),
      async execute(input) {
        order.push(`start:${input.command}`);
        active += 1;
        if (active > maxActive) maxActive = active;
        await new Promise(resolve => setTimeout(resolve, 40));
        active -= 1;
        order.push(`end:${input.command}`);
        return JSON.stringify({ ok: true, command: input.command });
      },
    });

    let callNum = 0;
    const adapter = {
      async *stream() {
        callNum += 1;
        if (callNum === 1) {
          yield { type: 'tool_call', id: 'c1', name: 'VerifiedShell', input: { command: 'ls -la' } };
          yield { type: 'tool_call', id: 'c2', name: 'VerifiedShell', input: { command: 'pwd' } };
          yield { type: 'tool_call', id: 'c3', name: 'VerifiedShell', input: { command: 'touch marker' } };
          yield { type: 'tool_call', id: 'c4', name: 'VerifiedShell', input: { command: 'whoami' } };
          yield { type: 'stop', stopReason: 'tool_use' };
        } else {
          yield { type: 'text_delta', text: 'done' };
          yield { type: 'stop', stopReason: 'end_turn' };
        }
      },
    };

    const registry = new ToolRegistry();
    registry.register(verifiedShell);

    const engine = new Engine({
      adapter,
      trace: new NullTrace(),
      config: { model: 'test-model', maxOutputTokens: 1024 },
      toolRegistry: registry,
    });

    const events = [];
    for await (const ev of engine.query({ prompt: 'inspect' })) {
      events.push(ev);
    }

    expect(maxActive).toBe(2);
    // Barrier invariant: `touch marker` must not start until both preceding reads finish,
    // and `whoami` must not start until `touch marker` finishes.
    const idxTouchStart = order.indexOf('start:touch marker');
    const idxTouchEnd = order.indexOf('end:touch marker');
    expect(order.indexOf('end:ls -la')).toBeLessThan(idxTouchStart);
    expect(order.indexOf('end:pwd')).toBeLessThan(idxTouchStart);
    expect(idxTouchEnd).toBeLessThan(order.indexOf('start:whoami'));
  });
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

    const responsesBody = { model: 'gpt-6.2-sol', tools: [{ type: 'function', name: 'Bash' }] };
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

    // Translation proxies keep parallelToolCalls disabled.
    const translatedCtx = createProviderContext({
      protocol: 'openai-chat-completions',
      baseUrl: 'https://translator.invalid/v1',
      model: 'gpt-5',
      staticApiKey: 'test-key',
      capabilities: { translation: true },
    });
    expect(translatedCtx.capabilities.parallelToolCalls).toBe(false);
    const chatBody = { model: 'gpt-5', tools: [{ type: 'function', function: { name: 'Bash' } }] };
    applyChatCompletionsContinuity(chatBody, { context: translatedCtx, identity: null, messages: [] });
    expect(chatBody.parallel_tool_calls).toBeUndefined();
  });
});
