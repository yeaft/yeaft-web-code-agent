const emptyCounts = () => ({ callCount: 0, errorCount: 0, errorRate: null, skippedCount: 0 });

export function hasDateWindows(stats) {
  return Object.values(stats?.snapshot || {}).some(row => row?.windows?.[7] && row.windows[30]);
}

export function rankedToolStatRows(stats, period) {
  const rows = Object.entries(stats?.snapshot || {}).map(([name, rec]) => ({
    name, ...rec,
    // Missing windows/skips from an older Agent aren't zeroes.
    ...(period === 'lifetime' ? {} : (rec.windows?.[period] || {
      callCount: null, errorCount: null, errorRate: null, skippedCount: null,
    })),
  }));
  const seen = new Set(rows.map(row => row.name));
  const classified = hasDateWindows(stats);
  for (const name of Array.isArray(stats?.registered) ? stats.registered : []) {
    if (typeof name !== 'string' || !name || seen.has(name)) continue;
    rows.push({ name, ...emptyCounts(), skippedCount: classified ? 0 : null });
    seen.add(name);
  }
  const attempts = row => (row.callCount || 0) + (row.skippedCount || 0);
  return rows.sort((a, b) => attempts(b) - attempts(a) || a.name.localeCompare(b.name));
}
