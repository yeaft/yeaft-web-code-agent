import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationStore } from '../../../agent/yeaft/conversation/persist.js';
import { AdapterRouter } from '../../../agent/yeaft/llm/router.js';
import { commitSessionTurnDeletion } from '../../../agent/yeaft/conversation/turn-deletion-journal.js';
import { createSessionFromSpec } from '../../../agent/yeaft/sessions/session-crud.js';
import { runDailySharedKnowledge } from '../../../agent/yeaft/shared-knowledge/flow.js';
import { openKnowledgeSourceWorker } from '../../../agent/yeaft/shared-knowledge/scheduler.js';
import { openKnowledgeWriter, readKnowledgeWatermark, searchSharedKnowledge } from '../../../agent/yeaft/shared-knowledge/store.js';

const day = 86_400_000;
const at = new Date(2026, 10, 26, 1).getTime();
const slot = 20261126;
const text = '以后默认应用 PR 校验。';
let root, history, a, b;

function append(session, content, createdAt = at - 20, role = 'user') {
  return history.append({ role, content, sessionId: session.id, ts: new Date(createdAt).toISOString(),
    ...(role === 'assistant' ? { responseKind: 'result' } : {}) });
}

const note = { title: '发布校验', body: '发布必须经 PR 校验。', tags: ['发布校验', 'PR'] };
const item = (seq, overrides = {}) => ({ ...note, dimension: 'preference_rule', scope: 'agent', evidenceSeqs: [seq], ...overrides });
function model(extract = messages => messages.map(row => item(row.seq)), merge = (candidates, existing) => [{
  action: existing.length ? 'update' : 'add', candidateIds: candidates.map(c => c.id), targetId: existing[0]?.id, ...note,
}]) {
  const call = vi.fn(async ({ system, messages }) => {
    const payload = JSON.parse(messages[0].content);
    const result = system.startsWith('Extract')
      ? { items: await extract(payload.messages) } : { actions: await merge(payload.candidates, payload.existing) };
    return { text: JSON.stringify(result) };
  });
  return { open: async () => ({ adapter: { call }, config: { primaryModel: 'fake' } }), call };
}

function run(fake, overrides = {}) {
  return runDailySharedKnowledge({ root, slot, cutoff: at, clock: () => at,
    openSource: signal => openKnowledgeSourceWorker(root, signal), openModel: fake.open, ...overrides });
}

function lookup(ids = [a.id, b.id], options = {}) {
  return searchSharedKnowledge(root, ids, { query: '发布校验', ...options });
}
function cursor(session) {
  const db = openKnowledgeWriter(root);
  try { return readKnowledgeWatermark(db, session.id); } finally { db.close(); }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'daily-knowledge-'));
  history = new ConversationStore(root);
  a = createSessionFromSpec(root, { name: 'Fixture A' });
  b = createSessionFromSpec(root, { name: 'Fixture B' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

describe('one daily shared knowledge flow', () => {
  it('bootstraps five days, merges across Sessions, enforces scope, and only processes later rows', async () => {
    append(a, '超出回溯窗口', at - 5 * day - 1);
    const r1 = append(a, text, at - 5 * day);
    const r2 = append(b, '发布统一走 PR。');
    expect(lookup()).toEqual([]); // Not an initialized knowledge schema.
    const initial = model();
    expect(await run(initial)).toMatchObject({ status: 'ok', sessions: 2, messages: 2, notes: 1, modelCalls: 3 });
    const [first] = lookup();
    expect(first).toMatchObject({ ...note, sources: expect.arrayContaining([
      { sessionId: a.id, messageId: r1.id, seq: r1.seq }, { sessionId: b.id, messageId: r2.id, seq: r2.seq },
    ]) });
    expect(lookup([a.id])).toEqual([]);
    expect(lookup([a.id, b.id], { sessionId: b.id, beforeSeq: r2.seq })).toEqual([]);
    expect(lookup([a.id, b.id], { query: '" OR *' })).toEqual([]);
    const later = append(a, '这也适用于补丁发布。', at + 1);
    expect(await run(initial)).toMatchObject({ status: 'done', modelCalls: 0 });
    const next = model();
    expect(await run(next, { slot: 20261205, cutoff: at + 9 * day })).toMatchObject({ status: 'ok', messages: 1, notes: 1, modelCalls: 2 });
    expect(lookup()[0].id).toBe(first.id);
    expect(cursor(a).lastSeq).toBe(later.seq);
    const path = join(root, 'sessions', a.id, 'session.json');
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path)), archivedAt: new Date(at).toISOString() }));
    expect(lookup()).toEqual([]);
  });

  it('does not send recognizable credentials to the provider or permit invented evidence', async () => {
    append(a, 'Standing release policy.\napi_key: test-not-a-real-secret\n-----BEGIN RSA PRIVATE KEY-----\nsynthetic-private-pem-body\n-----END RSA PRIVATE KEY-----');
    const fake = model(rows => {
      expect(rows[0].text).toContain('[private content removed]');
      expect(rows[0].text).not.toContain('test-not-a-real-secret');
      expect(rows[0].text).not.toContain('synthetic-private-pem-body');
      return [item(999_999)];
    });
    expect(await run(fake)).toMatchObject({ status: 'partial', failedSessions: 1 });
    expect(cursor(a)).toBeNull();
    expect(fake.call).toHaveBeenCalledTimes(1);
  });

  it('revalidates source authority inside a real Anthropic cache retry before any second HTTP dispatch', async () => {
    const source = append(a, 'sensitive-deletion-fixture');
    const modelRef = 'fixture/claude-opus-4.8';
    const adapter = new AdapterRouter({ providers: [{ name: 'fixture', protocol: 'anthropic',
      baseUrl: 'https://test.invalid', apiKey: 'fake', models: ['claude-opus-4.8'] }] });
    const fetch = vi.fn(async () => {
      commitSessionTurnDeletion(root, a.id, [], { version: 1, sessionId: a.id, turnId: 'deleted', deletionId: 'd',
        messageIds: [source.id], anchorMessageIds: [source.id], clientMessageIds: [], executionIds: [], referenceIds: [] });
      return new Response(JSON.stringify({ error: { message: 'Unknown field: cache_control' } }), { status: 400 });
    });
    vi.stubGlobal('fetch', fetch);
    expect(await run({ open: async () => ({ adapter, config: { primaryModel: modelRef } }) }))
      .toMatchObject({ status: 'partial', failedSessions: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const init = fetch.mock.calls[0][1];
    const body = await new Response(init.body).text();
    expect(body).toContain('sensitive-deletion-fixture');
    expect(body).toContain('cache_control');
    expect(init.headers.get('content-length')).toBe(String(Buffer.byteLength(body)));
    expect(init.redirect).toBe('error');
    expect(cursor(a)).toBeNull();
  });

  it('a concurrent job cannot run the same scheduled slot', async () => {
    append(a, text);
    let release, started;
    const wait = new Promise(resolve => { release = resolve; });
    const ready = new Promise(resolve => { started = resolve; });
    const first = run(model(async rows => { started(); await wait; return rows.map(row => item(row.seq)); }));
    try {
      await Promise.race([ready, first]);
      expect(await run(model())).toMatchObject({ status: 'busy', modelCalls: 0 });
    } finally { release(); await first; }
    expect(lookup()).toHaveLength(1);
  });
});
