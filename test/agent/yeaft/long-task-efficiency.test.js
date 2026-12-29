import { describe, expect, it, vi, afterEach } from 'vitest';
import { Engine } from '../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { ToolRegistry } from '../../../agent/yeaft/tools/registry.js';
import { fileEditMutationInput } from '../../../agent/yeaft/tools/file-edit.js';
import discovery from '../../../agent/yeaft/tools/discover-tools.js';
import { renderSessionScene } from '../../../agent/yeaft/sessions/scene-prompts.js';

const probe = name => ({ name, description: `${name} helper`, parameters: { type: 'object', properties: {} }, execute: async () => 'ok' });
const find = (query, rest) => ({ name: 'DiscoverTools', input: { query, ...rest } });
const shell = command => ({ name: 'Bash', input: { command } });

async function run(batches, { plugins, extras = [] } = {}) {
  const requests = [], events = [], commands = [];
  const registry = new ToolRegistry();
  registry.registerAll([discovery, probe('WaitTask'), probe('DiskUsage'), probe('GitRead'), probe('SessionCollaborate'),
    { ...probe('Bash'), execute: async ({ command }) => { commands.push(command); return 'done'; } }, ...extras]);
  const engine = new Engine({ toolRegistry: registry, trace: new NullTrace(),
    config: { model: 'gpt-5', language: 'en', maxOutputTokens: 1024, projectDocMaxBytes: 0, plugins },
    adapter: { async *stream(req) {
      const batch = batches[requests.length];
      requests.push(structuredClone({ tools: req.tools, messages: req.messages }));
      if (batch) {
        for (const [i, call] of batch.entries()) yield { type: 'tool_call', id: `c${requests.length}-${i}`, ...call };
        yield { type: 'stop', stopReason: 'tool_use' };
      } else {
        yield { type: 'text_delta', text: 'Complete.' };
        yield { type: 'stop', stopReason: 'end_turn' };
      }
    } },
  });
  for await (const event of engine.query({ prompt: 'Investigate performance.' })) events.push(event);
  return { requests, events, commands, pages: events.filter(e => e.type === 'tool_end' && e.name === 'DiscoverTools').map(e => JSON.parse(e.output)) };
}

const description = req => req.tools.find(t => t.name === 'DiscoverTools').description;
const names = req => req.tools.map(t => t.name);
const notes = req => req.messages.filter(m => m.role === 'user' && String(m.content).includes('parameterized helper'));

describe('long task efficiency', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('never dispatches the full form of a draft after an uncertain write', async () => {
    const first = { old_string: 'one', new_string: 'two' };
    const fix = { old_string: 'abc', new_string: 'xyz' };
    const call = (edits, draft_id) => ({ name: 'FileEdit', input: { file_path: 'source', edits, draft_id } });
    const execute = vi.fn(async (input, { turnTools }) => {
      if (!turnTools.editDrafts) {
        turnTools.editDrafts = new Map([['probe', { edits: Buffer.from(JSON.stringify(input.edits)) }]]);
        return JSON.stringify({ error: 'ambiguous', draft_id: 'probe', errorEffect: 'none' });
      }
      turnTools.editDrafts.delete(input.draft_id);
      return JSON.stringify({ error: 'write failed', errorEffect: 'unknown' });
    });
    const { events } = await run([[call([first, { ...fix, old_string: 'a' }])],
      [call([{ ...fix, index: 1 }], 'probe')], [call([first, fix])]],
    { extras: [{ ...probe('FileEdit'), errorOutput: 'json-error-envelope', execute }] });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(events.filter(e => e.type === 'tool_end').at(-1).output).toContain('NOT executed');
  });

  it('keeps new explicit snapshot versions distinct in completed mutation keys', () => {
    const input = { file_path: 'source', edits: [{ old_string: 'a', new_string: 'ab' }] };
    expect(fileEditMutationInput({ ...input, expected_version: '1111111111111111' }, {}))
      .not.toEqual(fileEditMutationInput({ ...input, expected_version: '2222222222222222' }, {}));
  });

  it('does not count fresh draft ids as different failures', async () => {
    let id = 0;
    const execute = vi.fn(async () => JSON.stringify({ error: 'ambiguous', draft_id: String(++id), errorEffect: 'none' }));
    const batches = Array.from({ length: 4 }, () => [{ name: 'FileEdit', input: { file_path: 'x' } }]);
    const { events } = await run(batches, { extras: [{ ...probe('FileEdit'), errorOutput: 'json-error-envelope', execute }] });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(events.filter(e => e.type === 'tool_end').at(-1).output).toContain('NOT executed');
  });

  it('budgets the echoed UTF-8 query before committing activation', async () => {
    const extras = Array.from({ length: 40 }, (_, i) => ({ ...probe('mcp__test__' + i), mcpServer: 'test', description: '语'.repeat(320) }));
    const { requests, pages, events } = await run([[find('查'.repeat(500))]], { extras });
    expect(events.find(e => e.type === 'tool_end').isError).toBe(false);
    expect(pages[0].activated).toBeGreaterThan(0);
    expect(names(requests[1])).toEqual(expect.arrayContaining(pages[0].tools.map(t => t.name)));
  });

  it('previews without changing any provider schema, then activates by explicit name', async () => {
    const { requests, pages } = await run([[find('GitRead', { preview: true })], [find('GitRead')]]);
    expect(pages[0]).toMatchObject({ activated: 0, preview: true, tools: [{ name: 'GitRead', parameters: [] }] });
    expect(requests[1].tools).toEqual(requests[0].tools);
    expect(names(requests[2])).toEqual([...names(requests[0]), 'GitRead']);
  });

  it('keeps experimental fuzzy pages preview-only, including pagination; exact names still activate', async () => {
    vi.stubEnv('YEAFT_EXPERIMENTAL_TOOL_PREVIEW', '1');
    const { requests, pages } = await run([[find('unknown', { max_results: 1 })], [find('unknown', { cursor: 1 })], [find('DiskUsage')]]);
    expect(pages.map(p => p.activated)).toEqual([0, 0, 1]);
    expect(requests[2].tools).toEqual(requests[0].tools);
    expect(names(requests[3]).at(-1)).toBe('DiskUsage');
  });

  it('can report elapsed query time without a clock command or changing tool results', async () => {
    vi.stubEnv('YEAFT_EXPERIMENTAL_ELAPSED', '1');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const extras = [{ ...probe('ClockProbe'), execute: async () => { now += 62000; return 'ok'; } }];
    const { requests, events } = await run([[{ name: 'ClockProbe', input: {} }], [shell('work')]], { extras });
    expect(events.find(e => e.type === 'tool_end').output).toBe('ok');
    expect(requests[2].messages.filter(m => String(m.content).includes('Query elapsed: 62s.'))).toHaveLength(1);
  });
  it('advertises only permitted conditional built-ins and activates only the exact target by default', async () => {
    const { requests, pages } = await run([[find('GitRead')], [find('GitRead', { cursor: 1 })]]);
    expect(description(requests[0])).toContain('DiskUsage');
    expect(description(requests[0])).toContain('GitRead');
    expect(description(requests[0])).not.toMatch(/SessionCollaborate|WaitTask/);
    expect(description(requests[1])).toBe(description(requests[0]));
    expect(pages.map(p => p.tools.map(t => t.name))).toEqual([['GitRead'], ['DiskUsage']]);
    expect(names(requests[1])).toEqual([...names(requests[0]), 'GitRead']);
    expect(requests[2].tools.slice(0, -1)).toEqual(requests[1].tools);
    expect(names(requests[2]).at(-1)).toBe('DiskUsage');
  });

  it('does not activate unrelated tools when an exact name is already active', async () => {
    const { requests, pages } = await run([[find('GitRead')], [find('GitRead')]]);
    expect(pages[1]).toMatchObject({ activated: 0, tools: [], next_cursor: null });
    expect(requests[2].tools).toEqual(requests[1].tools);
  });

  it('keeps low-ranked built-ins reachable without padding the top matches with unrelated schemas', async () => {
    const { pages } = await run([[find('inspect diskusage', { max_results: 6 })], [find('inspect diskusage', { cursor: 1 })]]);
    expect(pages[0]).toMatchObject({ activated: 1, total: 2, next_cursor: 1 });
    expect(pages[0].tools[0].name).toBe('DiskUsage');
    expect(pages[1].tools.map(t => t.name)).toEqual(['GitRead']);
  });

  it('does not advertise filtered tools, leak MCP names, or narrow fuzzy pages', async () => {
    const extras = [{ ...probe('mcp__office__report'), mcpServer: 'office' }];
    const { requests, pages } = await run([[find('generate quarterly report')]], { extras,
      plugins: { tools: ['Bash', 'DiscoverTools', 'DiskUsage'], mcpServers: ['office'] } });
    expect(description(requests[0])).not.toMatch(/GitRead|mcp__office|SessionCollaborate/);
    expect(pages[0].tools.map(t => t.name)).toEqual(['mcp__office__report', 'DiskUsage']);
  });

  it('respects explicit page size, fresh directories exclude active tools, stale traversal requests restart', async () => {
    const { pages } = await run([[find('GitRead', { max_results: 2 })], [find('other')], [find('other', { cursor: 2 })]]);
    expect(pages[0].activated).toBe(2);
    expect(pages[1].tools).toEqual([]);
    expect(pages[2].restart_required).toBe(true);
  });

  it('hints once after repeated long script fragments, never rewrites, redispatches or disrupts pairing', async () => {
    const common = 'sensitive-probe '.repeat(60);
    const scripts = [1, 2, 3].map(n => `run-${n} ${common} --case ${n}`);
    const { requests, commands, events } = await run([[shell(scripts[0])], [shell(scripts[1]), shell('status')], [shell(scripts[2])]]);
    expect(commands).toEqual([scripts[0], scripts[1], 'status', scripts[2]]);
    expect(requests.map(r => notes(r).length)).toEqual([0, 0, 1, 1]);
    expect(notes(requests[2])[0].content).not.toContain('sensitive-probe');
    expect(requests[2].messages.slice(-3).map(m => m.role)).toEqual(['tool', 'tool', 'user']);
    expect(events.filter(e => e.type === 'tool_end').every(e => e.output === 'done')).toBe(true);
  });

  it('leaves short checks and unrelated long commands alone', async () => {
    const { requests } = await run([[shell('time')], [shell('time')], [shell('a'.repeat(2048))], [shell('b'.repeat(2048))]]);
    expect(requests.flatMap(notes)).toEqual([]);
  });

  it('guides incremental, contract-focused validation without removing dependency checks', () => {
    expect(renderSessionScene('software', 'en')).toMatch(/derive test expectations from the original spec.*validation order/);
    expect(renderSessionScene('software', 'zh')).toContain('不从新实现反推');
    expect(renderSessionScene('software', 'zh')).toMatch(/校验顺序.*来源实体和字段.*联动 DOM.*只读值.*必需依赖与启动命令/);
    expect(renderSessionScene('software', 'en')).toMatch(/dependent DOM fields by source entity.*read-only values.*required dependencies and launch commands/);
    expect(renderSessionScene('software', 'en')).toContain('standard library');
  });
});
