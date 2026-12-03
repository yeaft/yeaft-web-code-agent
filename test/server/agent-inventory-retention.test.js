import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { MockWebSocket, WS_CLOSED } from '../helpers/mockWs.js';

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 1);
const CUTOFF = NOW - 30 * 24 * HOUR;
const OLD = CUTOFF - 1;
let root, db, closeDb, agents, webClients, inventory, startRetention, handleAgentConnection, handleWebConnection, stopRetention;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'yeaft-inventory-retention-'));
  vi.stubEnv('SERVER_DATA_DIR', root);
  vi.stubEnv('SKIP_AUTH', 'true');
  vi.stubEnv('YEAFT_LOCAL_RUN', 'false');
  ({ default: db, closeDb } = await import('../../server/db/connection.js'));
  ({ agentInventoryDb: inventory } = await import('../../server/db/agent-inventory-db.js'));
  ({ agents, webClients } = await import('../../server/context.js'));
  ({ handleWebConnection } = await import('../../server/ws-client.js'));
  ({ startAgentInventoryRetention: startRetention } = await import('../../server/agent-inventory-retention.js'));
  ({ handleAgentConnection } = await import('../../server/ws-agent.js'));
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  db.exec('DELETE FROM agent_inventory');
});

afterEach(() => {
  stopRetention?.();
  stopRetention = undefined;
  agents.clear();
  for (const client of webClients.values()) client.ws.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(() => {
  closeDb?.();
  vi.unstubAllEnvs();
  rmSync(root, { force: true, recursive: true });
});

function seed(id, overrides) {
  inventory.upsert({ id, name: id, lastSeenAt: OLD, lastConnectedAt: OLD, ...overrides });
}

function reconnect(id) {
  const ws = new MockWebSocket();
  handleAgentConnection(ws, new URL(`ws://localhost/?type=agent&id=${id}&name=Reconnected`));
  ws.simulateMessage({ type: 'auth', tempId: ws.getLastMessage().tempId });
  expect(ws.getSentMessages()).toContainEqual(expect.objectContaining({ type: 'registered', agentId: id }));
  return ws;
}

it('prunes only past the rolling cutoff, keeps recent connectivity and registered Agents, and repopulates on reconnect', () => {
  const staleId = 'expired';
  db.exec(`
    INSERT INTO users (id, username, created_at) VALUES ('owner', 'owner', 1);
    INSERT INTO sessions (id, agent_id, created_at, updated_at) VALUES ('session', 'expired', 1, 1);
    INSERT INTO messages (session_id, role, content, created_at) VALUES ('session', 'user', 'preserve me', 1);
    INSERT INTO yeaft_projects (id, user_id, name, sort_order, created_at, updated_at)
      VALUES ('project', 'owner', 'Project', 0, 1, 1);
    INSERT INTO yeaft_project_sessions (user_id, project_id, agent_id, session_id, created_at)
      VALUES ('owner', 'project', 'expired', 'session', 1);
    INSERT INTO user_stats (user_id, total_tokens) VALUES ('owner', 12);
    INSERT INTO daily_stats (user_id, date, total_tokens) VALUES ('owner', '2026-08-31', 12);
    INSERT INTO agent_metric_watermarks (user_id, agent_instance_id, metric_epoch, total_tokens, updated_at)
      VALUES ('owner', 'expired', 'epoch', 12, 1);
  `);
  const unrelatedTables = ['users', 'sessions', 'messages', 'yeaft_projects', 'yeaft_project_sessions',
    'user_stats', 'daily_stats', 'agent_metric_watermarks'];
  const snapshot = () => unrelatedTables.map(table => db.prepare(`SELECT * FROM ${table}`).all());
  const before = snapshot();
  seed(staleId, { ownerId: 'owner', instanceId: staleId });
  // Recent metrics/metadata alone do not count as connectivity.
  inventory.updateMetrics(staleId, { totalTokens: 12 }, NOW);
  seed('edge', { lastSeenAt: CUTOFF });
  seed('recent-heartbeat');
  inventory.touch('recent-heartbeat', NOW - 1000);
  seed('recent-connect', { lastConnectedAt: NOW - 1000 });
  seed('live');
  seed('registered-closing');
  const live = { ws: new MockWebSocket(), lastSeenAt: OLD, lastConnectedAt: OLD };
  const closing = { ws: new MockWebSocket(WS_CLOSED) };
  agents.set('live', live);
  agents.set('registered-closing', closing);

  stopRetention = startRetention();
  const reopened = new DatabaseSync(join(root, 'webchat.db'), { readOnly: true });
  const ids = () => reopened.prepare('SELECT id FROM agent_inventory ORDER BY id').all().map(row => row.id);
  try {
    expect(ids()).toEqual(['edge', 'live', 'recent-connect', 'recent-heartbeat', 'registered-closing']);
    expect([...agents]).toEqual([['live', live], ['registered-closing', closing]]);
    expect(live.ws.getSentMessages()).toEqual([]);
    expect(snapshot()).toEqual(before);

    vi.advanceTimersByTime(HOUR);
    expect(ids()).toEqual(['live', 'recent-connect', 'recent-heartbeat', 'registered-closing']);

    const ws = reconnect(staleId);
    try {
      expect(inventory.getAll().find(row => row.id === staleId)).toMatchObject({
        name: 'Reconnected', lastConnectedAt: NOW + HOUR, lastSeenAt: NOW + HOUR,
      });
      expect(ids()).toContain(staleId);
      expect(snapshot()).toEqual(before);
    } finally {
      ws.close();
    }
  } finally {
    reopened.close();
  }
});

it('pages past a full batch of equally old registered rows, and stops pending work on shutdown', async () => {
  const timestamp = OLD - 1;
  db.exec('BEGIN');
  try {
    for (let i = 0; i < 450; i++) {
      const id = `a-${String(i).padStart(3, '0')}`;
      seed(id, { lastSeenAt: timestamp, lastConnectedAt: timestamp });
      agents.set(id, {});
    }
    seed('expired-same-timestamp', { lastSeenAt: timestamp, lastConnectedAt: timestamp });
    seed('expired-later');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  seed('registers-between-batches');
  stopRetention = startRetention();
  expect(inventory.getAll()).toHaveLength(453);
  stopRetention();
  await vi.advanceTimersByTimeAsync(HOUR + 10);
  expect(inventory.getAll()).toHaveLength(453);

  stopRetention = startRetention();
  agents.set('registers-between-batches', {});
  await vi.advanceTimersByTimeAsync(10);
  expect(inventory.getAll().map(row => row.id).sort()).toEqual([...agents.keys()]);
});

it('logs a failed sweep and retries on the next hourly tick', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  seed('retry');
  db.exec(`CREATE TEMP TRIGGER fail_prune BEFORE DELETE ON agent_inventory
    BEGIN SELECT RAISE(ABORT, 'fixture delete failure'); END;`);
  try {
    stopRetention = startRetention();
    expect(log).toHaveBeenCalledWith('[AgentInventory] Retention sweep failed:', 'fixture delete failure');
    expect(inventory.getAll().map(row => row.id)).toEqual(['retry']);
  } finally {
    db.exec('DROP TRIGGER fail_prune');
  }
  vi.advanceTimersByTime(HOUR);
  expect(inventory.getAll()).toEqual([]);
});


it('sends inventory once to a request-driven client even when its get_agents arrives after the legacy timer', async () => {
  const url = new URL('ws://localhost/?type=web');
  const connectWeb = (search = '') => {
    const ws = new MockWebSocket();
    const target = new URL(url);
    if (search) target.searchParams.set('inventory', search);
    handleWebConnection(ws, target);
    return ws;
  };
  const inventories = ws => ws.getSentMessages().filter(frame =>
    ['agent_list', 'session_catalog_snapshot'].includes(frame.type));
  const types = ws => inventories(ws).map(frame => frame.type);
  const observer = connectWeb();
  await vi.advanceTimersByTimeAsync(100);
  expect(types(observer)).toEqual(['agent_list', 'session_catalog_snapshot']);
  observer.clearMessages();
  const modern = connectWeb('request');
  await vi.advanceTimersByTimeAsync(200);
  expect(types(modern)).toEqual([]);
  expect(types(observer)).toEqual([]);
  modern.simulateMessage({ type: 'get_agents', requestId: 'modern-inventory' });
  await vi.advanceTimersByTimeAsync(0);
  expect(modern.getSentMessages().map(frame => frame.type)).toEqual([
    'auth_result', 'yeaft_session_hydrate', 'agent_list', 'session_catalog_snapshot', 'yeaft_session_hydrate_complete',
  ]);
  expect(modern.getLastMessage()).toMatchObject({ ok: true, requestId: 'modern-inventory' });
  expect(types(observer)).toEqual(['agent_list', 'session_catalog_snapshot']);
  observer.clearMessages();
  modern.clearMessages();
  const legacy = connectWeb();
  const closed = connectWeb();
  closed.close();
  await vi.advanceTimersByTimeAsync(100);
  expect(types(legacy)).toEqual(['agent_list', 'session_catalog_snapshot']);
  expect(types(closed)).toEqual([]);
  expect(types(modern)).toEqual([]);
  expect(types(observer)).toEqual([]);
});
