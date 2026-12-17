import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBashTool } from '../../../../agent/yeaft/tools/bash.js';
import webFetch from '../../../../agent/yeaft/tools/web-fetch.js';
import { getRuntimePlatformInfo, renderRuntimePlatformPrompt } from '../../../../agent/yeaft/runtime-platform.js';
import { createWebResearchState } from '../../../../agent/yeaft/web-research.js';

const powershell = getRuntimePlatformInfo({ platform: 'win32', env: {} });
const gitPipeline = 'git log --oneline -5 | Select-Object -First 1';

function shellResult(overrides = {}) {
  const run = vi.fn().mockResolvedValue({ code: 1, stdout: '0123456 Recent commit', stderr: '', ...overrides });
  return { tool: createBashTool({ runProcessImpl: run }), run };
}

describe('Bash PowerShell pipeline recovery', () => {
  it('steers shell searches to Grep without turning ambiguous exit codes into success', async () => {
    for (const language of ['zh', 'en']) expect(renderRuntimePlatformPrompt(powershell, language)).toContain('Grep');
    const { tool, run } = shellResult({ stdout: '' });
    const result = JSON.parse(await tool.execute({ command: 'rg -n missing src' }, { runtimePlatform: powershell }));
    expect(result).toMatchObject({ code: 'bash_exit_nonzero', exitCode: 1, replaySafe: false, hint: expect.stringContaining('Grep') });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('suggests PowerShell syntax for parser errors without retrying', async () => {
    const { tool, run } = shellResult({ stdout: '', stderr: 'At line:1 char:7\n+ CategoryInfo : ParserError: (:) [], ParentContainsErrorRecordException' });
    const result = JSON.parse(await tool.execute({ command: 'pwd && git status' }, { runtimePlatform: powershell }));
    expect(result).toMatchObject({ exitCode: 1, replaySafe: false, hint: expect.stringContaining('PowerShell') });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('explains an apparent short pipeline without rewriting or reclassifying the command', async () => {
    const { tool, run } = shellResult();
    const result = JSON.parse(await tool.execute({ command: gitPipeline }, { runtimePlatform: powershell }));
    expect(result).toMatchObject({ error: 'Command exited with code 1.', code: 'bash_exit_nonzero', exitCode: 1, replaySafe: false, hint: expect.stringContaining('-Wait') });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][1].at(-1)).toBe(gitPipeline);
  });

  it.each([
    [gitPipeline + ' -Wait', {}, powershell],
    [gitPipeline, { stderr: 'fatal: not a git repository' }, powershell],
    [gitPipeline, { stdout: '' }, powershell],
    [gitPipeline, { code: 2 }, powershell],
    [gitPipeline, {}, getRuntimePlatformInfo({ platform: 'darwin', env: {} })],
    ['Write-Output "git log | Select-Object -First 1"', {}, powershell],
    ['npm test', {}, powershell],
    ['rg missing src; npm test', { stdout: '' }, powershell],
    ['rg missing src', { stdout: '', stderr: 'path not found' }, powershell],
    ['rg missing src', { stdout: '', timedOut: true }, powershell],
  ])('does not add a guess to unrelated failures (%s)', async (command, result, platform) => {
    const { tool } = shellResult(result);
    expect(JSON.parse(await tool.execute({ command }, { runtimePlatform: platform }))).not.toHaveProperty('hint');
  });
});

describe('WebFetch recovery from confirmed HTTP responses', () => {
  afterEach(() => vi.unstubAllGlobals());
  const url = 'https://example.com/docs?token=not-a-real-secret';
  const execute = async (input, ctx) => JSON.parse(await webFetch.execute({ url, ...input }, ctx));

  it.each([401, 403, 404, 410])('does not re-fetch the same confirmed HTTP %s in a query merely for a new output format', async status => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status })).mockResolvedValueOnce(new Response('updated evidence'));
    vi.stubGlobal('fetch', fetch);
    const ctx = { webResearch: createWebResearchState() };
    const prior = await execute({}, ctx);
    const repeated = await execute({ url: `${url}#section`, raw: true, max_length: 100 }, ctx);
    expect(prior).toMatchObject({ code: 'http_error', status });
    expect(repeated).toMatchObject({ error: prior.error, status, reused: true, reuseReason: expect.stringContaining('No new request') });
    expect(JSON.stringify(repeated)).not.toContain('not-a-real-secret');
    expect(ctx.webResearch.completedCalls).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await execute({}, { webResearch: createWebResearchState() })).toMatchObject({ content: 'updated evidence' });
  });

  it('retries transient failures and preserves explicit polling and different URLs', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response('different URL'))
      .mockResolvedValueOnce(new Response('now accessible'))
      .mockResolvedValueOnce(new Response('raw evidence'));
    vi.stubGlobal('fetch', fetch);
    const ctx = { webResearch: createWebResearchState() };
    expect(await execute({}, ctx)).toMatchObject({ status: 503 });
    expect(await execute({}, ctx)).toMatchObject({ status: 403 });
    expect(await execute({ url: `${url}&page=2` }, ctx)).toMatchObject({ content: 'different URL' });
    expect(await execute({ polling: true }, ctx)).toMatchObject({ content: 'now accessible' });
    expect(await execute({ raw: true }, ctx)).toMatchObject({ content: 'raw evidence' });
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});
