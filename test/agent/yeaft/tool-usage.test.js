import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    expect(readFileSync(path, 'utf8')).not.toMatch(/private/i);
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
    expect(readFileSync(path, 'utf8')).not.toContain('not executed');
  } finally {
    await stats.flush();
    rmSync(root, { recursive: true, force: true });
  }
});
