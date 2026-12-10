import { existsSync, promises as fsp, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ToolUsageStats } from '../../../agent/yeaft/stats/tool-usage.js';

it('keeps explicit skips out of error rates and latency across persistence and UTC expiry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tool-usage-metrics-'));
  const path = join(root, 'stats.json');
  const now = vi.spyOn(Date, 'now');
  try {
    const stats = new ToolUsageStats({ path });
    now.mockReturnValue(Date.UTC(2026, 8, 1, 23, 59));
    stats.record({ name: 'Bash', outcome: 'failed', durationMs: 15, errorMessage: 'Timeout: private shell output' });
    stats.record({ name: 'Bash', outcome: 'skipped', durationMs: 9999, isError: true, errorMessage: 'Private gate output' });
    stats.record({ name: 'RouteForward', outcome: 'skipped', isError: true });
    now.mockReturnValue(Date.UTC(2026, 8, 7));
    stats.record({ name: 'Bash', outcome: 'succeeded', durationMs: 5 });
    expect(stats.snapshot().Bash).toMatchObject({ callCount: 2, errorCount: 1, skippedCount: 1, errorRate: 0.5,
      avgMs: 10, p95Ms: 15, recent: { callCount: 2, errorReasons: { timeout: 1 } },
      windows: { 7: { callCount: 2, errorCount: 1, skippedCount: 1, errorRate: 0.5 } } });
    expect(stats.snapshot().RouteForward.windows[7]).toEqual({ callCount: 0, errorCount: 0, skippedCount: 1, errorRate: null });
    expect(stats.getRegisteredButUncalled(['Bash', 'RouteForward', 'Unseen'])).toEqual(['Unseen']);
    await stats.flush();
    expect(readFileSync(stats.path, 'utf8')).not.toMatch(/private/i);
    const reloaded = new ToolUsageStats({ path });
    await reloaded.load();
    expect(reloaded.snapshot()).toEqual(stats.snapshot());
    now.mockReturnValue(Date.UTC(2026, 8, 8));
    expect(reloaded.snapshot().Bash.windows).toEqual({
      7: { callCount: 1, errorCount: 0, skippedCount: 0, errorRate: 0 },
      30: { callCount: 2, errorCount: 1, skippedCount: 1, errorRate: 0.5 },
    });
    now.mockReturnValue(Date.UTC(2026, 9, 1));
    expect(reloaded.snapshot().Bash.windows[30]).toEqual({ callCount: 1, errorCount: 0, skippedCount: 0, errorRate: 0 });
    expect(reloaded.snapshot().Bash.skippedCount).toBe(1);
  } finally {
    now.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it('keeps old totals, without guessing skips or dates from old errors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tool-usage-legacy-'));
  const path = join(root, 'stats.json');
  const stats = new ToolUsageStats({ path });
  try {
    writeFileSync(path, JSON.stringify({ schema: 1, tools: { Bash: {
      callCount: 2, errorCount: 1, totalDurationMs: 16, durations: [7, 9],
      lastCalledAt: new Date().toISOString(), lastError: 'Project rules reloaded; this call was not executed',
      recentOutcomes: ['other', null],
    } } }));
    writeFileSync(stats.path, '{');
    stats.loadSync();
    expect(stats.snapshot().Bash).toMatchObject({ callCount: 2, errorCount: 1, avgMs: 8, skippedCount: 0,
      legacyCallCount: 2, windows: { 7: { callCount: 0, skippedCount: 0, errorRate: null } },
      recent: { callCount: 2, errorCount: 1 } });
    stats.record({ name: 'Bash', isError: true, errorMessage: 'Not executed' });
    stats.record({ name: 'Bash', outcome: 'skipped', isError: true });
    const detail = { callCount: 3, errorCount: 2, legacyCallCount: 3, skippedCount: 1,
      windows: { 7: { callCount: 0, errorCount: 0, skippedCount: 1 } } };
    expect(stats.snapshot().Bash).toMatchObject(detail);
    await stats.flush();
    const reloaded = new ToolUsageStats({ path });
    reloaded.loadSync();
    expect(reloaded.snapshot().Bash).toMatchObject(detail);
    expect(readFileSync(stats.path, 'utf8')).not.toContain('not executed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Disk behavior of 59009a05a's loadSync -> record -> flush. The old reader
// projects every row onto its known fields, even when recording another tool.
function writeWithSchema1(path, name, durationMs, isError = false) {
  const prior = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).tools : {};
  const tools = Object.fromEntries(Object.entries(prior).map(([key, row]) => [key, {
    callCount: row.callCount || 0,
    errorCount: row.errorCount || 0,
    totalDurationMs: row.totalDurationMs || 0,
    durations: row.durations?.slice(-100) ?? [],
    lastCalledAt: row.lastCalledAt ?? null,
    lastError: row.lastError ?? null,
    recentOutcomes: row.recentOutcomes?.slice(-100) ?? [],
  }]));
  const row = tools[name] ??= { callCount: 0, errorCount: 0, totalDurationMs: 0, durations: [], lastError: null, recentOutcomes: [] };
  row.callCount++;
  row.errorCount += Number(isError);
  row.totalDurationMs += durationMs;
  row.durations = [...row.durations, durationMs].slice(-100);
  row.recentOutcomes = [...row.recentOutcomes, isError ? 'other' : null].slice(-100);
  row.lastCalledAt = new Date().toISOString();
  writeFileSync(`${path}.tmp`, JSON.stringify({ schema: 1, tools }));
  renameSync(`${path}.tmp`, path);
}

it('survives sequential downgrades in the same instance and imports old increments once', async () => {
  const yeaftDir = mkdtempSync(join(tmpdir(), 'tool-usage-rollback-'));
  const legacyPath = join(yeaftDir, 'stats', 'tool-usage.json');
  try {
    mkdirSync(join(yeaftDir, 'stats'));
    writeWithSchema1(legacyPath, 'Bash', 4, true);
    // The pre-fix harness also wrote schema 1, but had already classified a call and a skip.
    const legacy = JSON.parse(readFileSync(legacyPath, 'utf8'));
    const day = Math.floor(Date.now() / 86_400_000);
    Object.assign(legacy.tools.Bash, { callCount: 2, totalDurationMs: 6, durations: [4, 2], recentOutcomes: ['other', null],
      legacyCallCount: 1, skippedCount: 1,
      days: { [day]: { callCount: 1, errorCount: 0, skippedCount: 1 } } });
    writeFileSync(legacyPath, JSON.stringify(legacy));
    const original = readFileSync(legacyPath, 'utf8');

    const first = new ToolUsageStats({ yeaftDir });
    expect(first.path).toBe(join(yeaftDir, 'stats', 'tool-usage.v2.json'));
    first.loadSync();
    expect(existsSync(first.path)).toBe(false);
    first.record({ name: 'Bash', outcome: 'failed', durationMs: 6, errorCode: 'timeout' });
    first.record({ name: 'Bash', outcome: 'skipped' });
    await first.flush();
    expect(readFileSync(legacyPath, 'utf8')).toBe(original);
    const bash = first.snapshot().Bash;
    expect(bash).toMatchObject({ callCount: 3, errorCount: 2, legacyCallCount: 1, skippedCount: 2,
      windows: { 7: { callCount: 2, errorCount: 1, skippedCount: 2 } } });

    writeWithSchema1(legacyPath, 'Grep', 12);
    expect(JSON.parse(readFileSync(legacyPath, 'utf8')).tools.Bash).not.toHaveProperty('days');
    const second = new ToolUsageStats({ path: legacyPath });
    const committed = readFileSync(second.path, 'utf8');
    await second.load();
    second.loadSync();
    expect(readFileSync(second.path, 'utf8')).toBe(committed);
    expect(second.snapshot().Bash).toEqual(bash);
    expect(second.snapshot().Grep).toMatchObject({ callCount: 1, legacyCallCount: 1 });
    const rename = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('write interrupted'));
    try {
      await second.flush();
      expect(rename).toHaveBeenCalledOnce();
      expect(readFileSync(second.path, 'utf8')).toBe(committed);
      expect(readdirSync(join(yeaftDir, 'stats')).sort()).toEqual(['tool-usage.json', 'tool-usage.v2.json']);
    } finally {
      rename.mockRestore();
    }
    await second.flush();

    writeWithSchema1(legacyPath, 'Bash', 8);
    writeWithSchema1(legacyPath, 'Grep', 18, true);
    const third = new ToolUsageStats({ yeaftDir });
    third.loadSync();
    expect(third.snapshot().Bash).toMatchObject({ callCount: 4, errorCount: 2, legacyCallCount: 2, skippedCount: 2,
      avgMs: 5, windows: bash.windows, recent: { callCount: bash.recent.callCount + 1 } });
    expect(third.snapshot().Grep).toMatchObject({ callCount: 2, errorCount: 1, legacyCallCount: 2,
      avgMs: 15, windows: { 7: { callCount: 0, errorCount: 0, skippedCount: 0 } } });
    await third.flush();
    const restarted = new ToolUsageStats({ yeaftDir });
    await restarted.load();
    expect(restarted.snapshot()).toEqual(third.snapshot());
  } finally {
    rmSync(yeaftDir, { recursive: true, force: true });
  }
});

it('keeps committed history through corrupt or rewound legacy files and resets both sources explicitly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tool-usage-rewind-'));
  const path = join(root, 'custom.stats.json');
  const reload = async () => {
    const stats = new ToolUsageStats({ path });
    await stats.load();
    return stats;
  };
  try {
    writeWithSchema1(path, 'Bash', 4, true);
    writeWithSchema1(path, 'Bash', 11);
    const saved = await reload();
    expect(saved.path).toBe(join(root, 'custom.stats.v2.json'));
    saved.record({ name: 'Bash', outcome: 'skipped' });
    await saved.flush();
    const expected = saved.snapshot();

    writeFileSync(path, '{');
    expect((await reload()).snapshot()).toEqual(expected);
    writeFileSync(path, JSON.stringify({ schema: 1, tools: { Bash: { callCount: -1 } } }));
    expect((await reload()).snapshot()).toEqual(expected);
    rmSync(path);
    expect((await reload()).snapshot()).toEqual(expected);

    writeWithSchema1(path, 'Bash', 1);
    const rewound = await reload();
    expect(rewound.snapshot()).toEqual(expected);
    await rewound.flush();
    for (let i = 0; i < 3; i++) writeWithSchema1(path, 'Bash', 20, true);
    const afterRewind = await reload();
    expect(afterRewind.snapshot()).toEqual(expected);

    await afterRewind.reset();
    expect(existsSync(path)).toBe(false);
    expect(existsSync(afterRewind.path)).toBe(false);
    expect((await reload()).snapshot()).toEqual({});
    writeWithSchema1(path, 'Bash', 1);
    expect((await reload()).snapshot().Bash).toMatchObject({ callCount: 1, legacyCallCount: 1, skippedCount: 0 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
