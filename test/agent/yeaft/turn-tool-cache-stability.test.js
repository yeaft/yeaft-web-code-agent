import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import { ALWAYS_VISIBLE_TOOL_NAMES, resolveActiveToolNames } from '../../../agent/yeaft/tools/activation.js';
import { parseSkill, SkillManager } from '../../../agent/yeaft/skills.js';

async function collect(gen) {
  const events = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

function makeRegistry(names) {
  const registry = new ToolRegistry();
  for (const name of names) {
    registry.register({
      name,
      description: name,
      parameters: { type: 'object', properties: { step: { type: 'number' } } },
      execute: async () => `ok:${name}`,
    });
  }
  return registry;
}

describe('Engine turn tool-list cache stability', () => {
  it('exposes ApplyPatch by default without keyword triggers while keeping JsRepl and Worktree tools conditional', () => {
    expect(ALWAYS_VISIBLE_TOOL_NAMES).toContain('ApplyPatch');
    expect(ALWAYS_VISIBLE_TOOL_NAMES).not.toContain('JsRepl');
    expect(ALWAYS_VISIBLE_TOOL_NAMES).not.toContain('EnterWorktree');
    expect(ALWAYS_VISIBLE_TOOL_NAMES).not.toContain('ExitWorktree');

    const active = resolveActiveToolNames({
      toolNames: ['Bash', 'FileRead', 'FileEdit', 'ApplyPatch', 'JsRepl', 'GitRead', 'EnterWorktree', 'ExitWorktree'],
      prompt: 'The service is slow under load',
      messages: [],
    });
    expect(active.has('ApplyPatch')).toBe(true);
    expect(active.has('JsRepl')).toBe(false);
    expect(active.has('GitRead')).toBe(false);
    expect(active.has('EnterWorktree')).toBe(false);
    expect(active.has('ExitWorktree')).toBe(false);

    const gitActive = resolveActiveToolNames({
      toolNames: ['Bash', 'FileRead', 'GitRead', 'EnterWorktree', 'ExitWorktree'],
      prompt: 'Create a worktree and inspect the branch diff',
      messages: [],
    });
    expect(gitActive.has('GitRead')).toBe(true);
    expect(gitActive.has('EnterWorktree')).toBe(true);
    expect(gitActive.has('ExitWorktree')).toBe(true);
  });

  it('retains stable tools across turns only in the same live conversation scope', async () => {
    const requests = [];
    const engine = new Engine({
      adapter: {
        async *stream(req) {
          requests.push(req.tools.map(t => t.name));
          yield { type: 'text_delta', text: 'done' };
          yield { type: 'stop', stopReason: 'end_turn' };
        },
      },
      trace: new NullTrace(),
      toolRegistry: makeRegistry(['Bash', 'GitRead', 'HistorySearch', 'EnterWorktree', 'ExitWorktree', 'WaitTask']),
      config: { model: 'gpt-5', maxOutputTokens: 1024, projectDocMaxBytes: 0 },
    });

    const query = (prompt, sessionId, threadId = 'main') => collect(engine.query({ prompt, sessionId, threadId, messages: [] }));
    await query('Inspect the git diff and a background task', 'session-a');
    await query('What did we decide?', 'session-a');
    await query('Continue', 'session-a');
    await query('Start here', 'session-a', 'another-thread');
    await query('Inspect the branch', 'session-a', 'another-thread');
    await query('Start here', 'session-b', 'another-thread');

    expect(requests).toEqual([
      ['Bash', 'GitRead', 'WaitTask'],
      ['Bash', 'GitRead', 'HistorySearch'],
      ['Bash', 'GitRead', 'HistorySearch'],
      ['Bash'],
      ['Bash', 'GitRead'],
      ['Bash'],
    ]);
  });

  it('keeps background task tools sticky for the rest of the turn after tasks finish, then resets on the next turn', async () => {
    let activeTasks = [];
    const requests = [];
    let callIdx = 0;

    const registry = makeRegistry([
      'Bash',
      'FileRead',
      'ListTasks',
      'ReadTaskLog',
      'WaitTask',
      'CancelTask',
    ]);

    const engine = new Engine({
      adapter: {
        async *stream(req) {
          requests.push(req.tools.map(t => t.name));
          callIdx += 1;
          if (callIdx === 1) {
            // Simulate Bash starting a background task.
            activeTasks = [{ id: 'task_1', status: 'running', kind: 'bash' }];
            yield { type: 'tool_call', id: 'tc-1', name: 'Bash', input: { step: 1 } };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          if (callIdx === 2) {
            // Simulate WaitTask observing task completion; activeTasks becomes empty.
            activeTasks = [];
            yield { type: 'tool_call', id: 'tc-2', name: 'WaitTask', input: { step: 2 } };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          yield { type: 'text_delta', text: 'done' };
          yield { type: 'stop', stopReason: 'end_turn' };
        },
      },
      trace: new NullTrace(),
      toolRegistry: registry,
      taskManager: {
        listActiveTasks: () => activeTasks,
      },
      config: { model: 'gpt-5', maxOutputTokens: 1024, projectDocMaxBytes: 0 },
    });

    await collect(engine.query({ prompt: 'Run a quick check', messages: [] }));

    expect(requests).toHaveLength(3);
    // Loop 1: no active tasks yet.
    expect(requests[0]).toEqual(['Bash', 'FileRead']);
    // Loop 2: background task active -> task tools added.
    expect(requests[1]).toEqual(['Bash', 'FileRead', 'ListTasks', 'ReadTaskLog', 'WaitTask', 'CancelTask']);
    // Loop 3: background task finished -> task tools stay sticky within the turn to preserve KV cache.
    expect(requests[2]).toEqual(requests[1]);

    // Next user turn starts fresh without active tasks -> task tools are omitted again.
    await collect(engine.query({ prompt: 'Say hello', messages: [] }));
    expect(requests).toHaveLength(4);
    expect(requests[3]).toEqual(['Bash', 'FileRead']);
  });

  it('does not mutate the active tool list mid-turn when assistant text mentions conditional tool keywords', async () => {
    const requests = [];
    let callIdx = 0;

    const registry = makeRegistry([
      'Bash',
      'FileRead',
      'GitRead',
      'DiskUsage',
      'HistorySearch',
      'SpawnAgent',
    ]);

    const engine = new Engine({
      adapter: {
        async *stream(req) {
          requests.push(req.tools.map(t => t.name));
          callIdx += 1;
          if (callIdx === 1) {
            yield {
              type: 'text_delta',
              text: 'Next I will check git diff, disk usage, prior conversation history, and consider a sub-agent.',
            };
            yield { type: 'tool_call', id: 'tc-1', name: 'FileRead', input: { step: 1 } };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          yield { type: 'text_delta', text: 'finished' };
          yield { type: 'stop', stopReason: 'end_turn' };
        },
      },
      trace: new NullTrace(),
      toolRegistry: registry,
      config: { model: 'gpt-5', maxOutputTokens: 1024, projectDocMaxBytes: 0 },
    });

    await collect(engine.query({ prompt: 'Inspect the config file', messages: [] }));

    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual(['Bash', 'FileRead']);
    expect(requests[1]).toEqual(requests[0]);
  });

  it('retains prompt-activated conditional tools across long tool loops (>6 assistant steps)', async () => {
    const requests = [];
    let callIdx = 0;

    const registry = makeRegistry(['Bash', 'FileRead', 'GitRead']);

    const engine = new Engine({
      adapter: {
        async *stream(req) {
          requests.push(req.tools.map(t => t.name));
          callIdx += 1;
          if (callIdx <= 8) {
            yield { type: 'text_delta', text: `step ${callIdx} progress` };
            yield { type: 'tool_call', id: `tc-${callIdx}`, name: 'Bash', input: { step: callIdx } };
            yield { type: 'stop', stopReason: 'tool_use' };
            return;
          }
          yield { type: 'text_delta', text: 'all done' };
          yield { type: 'stop', stopReason: 'end_turn' };
        },
      },
      trace: new NullTrace(),
      toolRegistry: registry,
      config: { model: 'gpt-5', maxOutputTokens: 1024, projectDocMaxBytes: 0 },
    });

    await collect(engine.query({ prompt: 'Inspect the git diff and resolve the issue', messages: [] }));

    expect(requests).toHaveLength(9);
    for (const toolNames of requests) {
      expect(toolNames).toEqual(['Bash', 'FileRead', 'GitRead']);
    }
  });
});

describe('Skill frontmatter YAML block scalars and relevant-skill matching', () => {
  const tmpDirs = [];
  afterEach(() => {
    while (tmpDirs.length) rmSync(tmpDirs.pop(), { recursive: true, force: true });
  });

  it('parses YAML literal (|) and folded (>) block scalars without returning bare indicator symbols', () => {
    const literalSkill = parseSkill([
      '---',
      'name: ceo-review',
      'description: |',
      '  Founder-mode plan review.',
      '  Rethink the problem from first principles.',
      'metadata:',
      '  name: nested-must-not-override',
      'category: planning',
      '---',
      'Body instructions',
    ].join('\n'));
    expect(literalSkill.name).toBe('ceo-review');
    expect(literalSkill.description).toBe('Founder-mode plan review.\nRethink the problem from first principles.');
    expect(literalSkill.category).toBe('planning');

    const foldedSkill = parseSkill([
      '---',
      'name: folded-skill',
      'description: >-',
      '  Optimize graph matching',
      '  using pruned candidate sets.',
      '',
      '  Second paragraph.',
      '---',
      'Body',
    ].join('\r\n'));
    expect(foldedSkill.description).toBe('Optimize graph matching using pruned candidate sets.\nSecond paragraph.');

    const emptyBlockSkill = parseSkill([
      '---',
      'name: empty-block',
      'description: |',
      'category: misc',
      '---',
      'Body',
    ].join('\n'));
    expect(emptyBlockSkill.description).toBe('');
    expect(emptyBlockSkill.category).toBe('misc');
  });

  it('does not mass-match unrelated skills when a prompt contains pipe or punctuation characters', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yeaft-skills-match-'));
    tmpDirs.push(dir);

    mkdirSync(join(dir, 'ceo-review'));
    writeFileSync(join(dir, 'ceo-review', 'SKILL.md'), [
      '---',
      'name: ceo-review',
      'description: |',
      '  Founder-mode plan review for product strategy.',
      '---',
      '# CEO Review',
    ].join('\n'));

    writeFileSync(join(dir, 'punct-desc.md'), [
      '---',
      'name: punct-desc',
      'description: |',
      '---',
      '# Punct',
    ].join('\n'));

    writeFileSync(join(dir, 'symbol-desc.md'), [
      '---',
      'name: symbol-desc',
      'description: |!?',
      '---',
      '# Symbol',
    ].join('\n'));

    const mgr = new SkillManager(dir);
    mgr.load();

    // Prompt containing markdown table / shell pipe / symbols must NOT match unrelated skills.
    const matched = mgr.findRelevant('Run `pytest | tee out.log` and inspect |A| <= |B| bounds |!?');
    expect(matched).toEqual([]);
  });

  it('preserves name, block-scalar description, and platform restrictions for indented root frontmatter mappings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yeaft-skills-indented-'));
    tmpDirs.push(dir);

    const otherPlatform = process.platform === 'win32' ? 'linux' : 'windows';
    writeFileSync(join(dir, 'fallback-filename.md'), [
      '---',
      '  name: deploy-win',
      '  description: |',
      '    Deploy service on target host.',
      '    Handles rollback.',
      '  metadata:',
      '    name: nested-must-not-override',
      `  platforms: [${otherPlatform}]`,
      '---',
      '# Deploy',
    ].join('\n'));

    const parsed = parseSkill([
      '---',
      '  name: deploy-win',
      '  description: |',
      '    Deploy service on target host.',
      '    Handles rollback.',
      '  metadata:',
      '    name: nested-must-not-override',
      `  platforms: [${otherPlatform}]`,
      '---',
      '# Deploy',
    ].join('\n'), 'fallback-filename.md');

    expect(parsed.name).toBe('deploy-win');
    expect(parsed.description).toBe('Deploy service on target host.\nHandles rollback.');
    expect(parsed.platforms).toEqual([otherPlatform]);

    const mgr = new SkillManager(dir);
    mgr.load();
    // Skill restricted to another platform must be filtered out on current host.
    expect(mgr.get('deploy-win')).toBeNull();
    expect(mgr.get('fallback-filename')).toBeNull();
  });
});
