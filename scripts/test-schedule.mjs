import { availableParallelism, freemem } from 'node:os';
import { CORE_TEST_FILES } from './test-suite-manifest.mjs';

const MiB = 1024 ** 2;

/** Size the pool once at startup. availableMemory also accounts for container limits. */
export function workerBudget({
  cpus = availableParallelism(),
  bytes = Math.min(freemem(), process.availableMemory()),
  limit = process.env.YEAFT_TEST_WORKERS,
} = {}) {
  // Leave room for the coordinator and child processes spawned by fixtures.
  const memorySlots = Math.floor((bytes / MiB - 768) / 512);
  const ceiling = /^[1-9]\d*$/.test(limit) ? Number(limit) : Infinity;
  return Math.max(1, Math.min(6, cpus, memorySlots, ceiling));
}

// Cold Vitest caches sort by file size, leaving small but slow CLI and gate
// fixtures until the end. Hints affect scheduling only, never membership.
const slowFiles = [
  'test/agent/yeaft/engine.test.js',
  'test/test-suite-gate.test.js',
  'test/agent/yeaft/cli-model-effort.test.js',
  'test/web/cosmos-creations.test.js',
  'test/agent/yeaft/session-concurrent-turns.test.js',
  'test/server/cosmic-web.test.js',
  'test/agent/yeaft/tools/history-search.test.js',
  'test/agent/yeaft/creations/store-and-service.test.js',
];

export function testPriority(file) {
  const rank = slowFiles.indexOf(file);
  return rank === -1 ? slowFiles.length : rank;
}

/** GitHub strategy.job-index is zero-based; every file has exactly one owner. */
export function partitionTests(index, total) {
  if (!Number.isInteger(total) || total < 1 || total > CORE_TEST_FILES.length
    || !Number.isInteger(index) || index < 0 || index >= total) {
    throw new Error('Invalid test partition');
  }
  return [...CORE_TEST_FILES].sort((a, b) => testPriority(a) - testPriority(b))
    .filter((_, position) => position % total === index);
}
