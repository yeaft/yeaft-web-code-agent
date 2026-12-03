import { agents } from './context.js';
import { agentInventoryDb } from './db/agent-inventory-db.js';

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const RETENTION_MS = 30 * 24 * SWEEP_INTERVAL_MS;

/** Start a best-effort inventory sweep now and hourly; return its shutdown hook. */
export function startAgentInventoryRetention() {
  let pendingBatch;

  function sweep() {
    if (pendingBatch) return;
    const cutoff = Date.now() - RETENTION_MS;
    let cursor = null;

    function pruneBatch() {
      pendingBatch = undefined;
      try {
        cursor = agentInventoryDb.pruneExpiredBatch(cutoff, agents, cursor);
        // Yield between bounded SQLite batches so connections can make progress.
        if (cursor) pendingBatch = setImmediate(pruneBatch).unref();
      } catch (error) {
        console.error('[AgentInventory] Retention sweep failed:', error.message);
        // A later sweep retries from the start; completed deletes are idempotent.
      }
    }

    pruneBatch();
  }

  const timer = setInterval(sweep, SWEEP_INTERVAL_MS).unref();
  sweep();
  return () => {
    clearInterval(timer);
    clearImmediate(pendingBatch);
    pendingBatch = undefined;
  };
}
