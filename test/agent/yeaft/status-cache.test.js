import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ctx from '../../../agent/context.js';
import { sendToServer } from '../../../agent/connection/buffer.js';
import { getLlmConfig } from '../../../agent/yeaft/config-api.js';
import { createYeaftStatusCache } from '../../../agent/yeaft/status-cache.js';

let dir;
let cache;
let emit;
let configPath;

function writeModel(id, { atomic = true, apiKey = 'test-key' } = {}) {
  const file = atomic ? `${configPath}.next` : configPath;
  writeFileSync(file, JSON.stringify({ providers: [{ name: 'sandbox', apiKey, models: [id] }] }));
  if (atomic) renameSync(file, configPath);
}

function refs(event) {
  return event.availableModels.map(model => model.ref);
}

function latest() {
  return emit.mock.lastCall?.[0];
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yeaft-model-catalog-'));
  configPath = join(dir, 'config.json');
  emit = vi.fn();
  cache = createYeaftStatusCache({ getYeaftDir: () => dir, emit, debounceMs: 30 });
});

afterEach(() => {
  cache.stop();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe('Agent model catalog', () => {
  it('converges after repeated atomic replacement, an in-place write and delete/recreate', async () => {
    writeModel('initial');
    await cache.start();
    expect(refs(latest())).toEqual(['sandbox/initial']);

    for (const model of ['second', 'third', 'in-place']) {
      writeModel(model, { atomic: model !== 'in-place' });
      await vi.waitFor(() => expect(refs(latest())).toEqual([`sandbox/${model}`]));
    }
    expect(emit).toHaveBeenCalledTimes(4);
    rmSync(configPath);
    await vi.waitFor(() => expect(refs(latest())).toEqual([]));
    writeModel('recreated');
    await vi.waitFor(() => expect(refs(latest())).toEqual(['sandbox/recreated']));
    expect(emit.mock.calls.map(([event]) => event.catalogRevision)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(emit.mock.calls.some(([event]) => event.refreshing)).toBe(false);
  });

  it('coalesces a burst, does not broadcast credentials or unrelated changes, and deduplicates saves', async () => {
    writeModel('initial');
    await cache.start();
    writeModel('superseded');
    writeModel('latest');
    await vi.waitFor(() => expect(refs(latest())).toEqual(['sandbox/latest']));
    expect(emit).toHaveBeenCalledTimes(2);

    writeFileSync(join(dir, 'sessions-manifest.json'), '{}');
    writeModel('latest', { apiKey: 'another-secret' });
    await cache.refresh({ reason: 'llm_config_updated' });
    writeModel('saved');
    await cache.refresh({ reason: 'llm_config_updated' });
    expect(refs(latest())).toEqual(['sandbox/saved']);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(emit).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(emit.mock.calls)).not.toMatch(/test-key|another-secret/);
  });

  it('keeps the last valid catalog across a malformed write and recovers', async () => {
    writeModel('initial');
    await cache.start();
    writeFileSync(configPath, '{"providers": ["must-not-leak"');
    await vi.waitFor(() => expect(latest()?.refreshError).toBeTruthy());
    expect(refs(latest())).toEqual(['sandbox/initial']);
    expect(latest().catalogRevision).toBe(1);
    expect(latest().refreshError).not.toContain('must-not-leak');
    writeModel('repaired');
    await vi.waitFor(() => expect(refs(latest())).toEqual(['sandbox/repaired']));
    expect(latest().refreshError).toBeNull();
  });

  it('has no periodic reads and replays the current catalog on reconnect when watch is unavailable', async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockReturnValue({ availableModels: ['initial'] });
    const failWatch = vi.fn(() => { throw Object.assign(new Error('Not supported'), { code: 'ENOSYS' }); });
    cache = createYeaftStatusCache({ getYeaftDir: () => dir, emit, loadConfig: read, watch: failWatch });
    await cache.start();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);

    await cache.start();
    expect(latest().catalogRevision).toBe(1);
    expect(emit).toHaveBeenCalledTimes(2);
    read.mockReturnValue({ availableModels: ['changed-while-disconnected'] });
    await cache.start();
    expect(latest().availableModels).toEqual([{ id: 'changed-while-disconnected', label: 'changed-while-disconnected' }]);
  });

  it('reuses the Settings read when watch is unavailable and keeps old status out of the reconnect buffer', async () => {
    writeModel('initial');
    expect(refs(cache.refresh())).toEqual(['sandbox/initial']);
    writeModel('settings-fallback');
    const onReadConfig = vi.fn();
    const config = getLlmConfig(dir, { onReadConfig });
    expect(refs(config)).toEqual(['sandbox/settings-fallback']);
    // No second read of config.json, even if the file has changed between
    // preparing the Settings response and publishing the catalog.
    writeModel('after-read');
    expect(refs(cache.refresh({ jsonConfig: onReadConfig.mock.lastCall[0] }))).toEqual(refs(config));
    const previousSocket = ctx.ws;
    ctx.ws = null;
    try {
      const buffered = ctx.messageBuffer.length;
      expect(await sendToServer({ type: 'yeaft_output', event: latest() })).toBe('dropped');
      expect(ctx.messageBuffer).toHaveLength(buffered);
    } finally {
      ctx.ws = previousSocket;
    }
  });

  it('publishes a catalog read by Session boot without another disk read or leaking Session overrides', async () => {
    const read = vi.fn().mockReturnValue({ dir, model: 'defaults/a', availableModels: ['a'] });
    cache = createYeaftStatusCache({ getYeaftDir: () => dir, emit, loadConfig: read });
    await cache.start();
    cache.observeConfig({ dir, model: 'defaults/b', availableModels: ['b'] }, { reason: 'session_config_read' });
    cache.hydrateFromSession({ config: { model: 'overridden', availableModels: ['old'] }, status: { tools: ['Bash'] } });
    expect(read).toHaveBeenCalledTimes(1);
    expect(latest()).toMatchObject({ model: 'defaults/b', availableModels: [{ id: 'b' }], tools: ['Bash'], catalogRevision: 2 });
  });
});
