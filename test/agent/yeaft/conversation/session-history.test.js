import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { ConversationStore } from '../../../../agent/yeaft/conversation/persist.js';
import { __historyIndexForTest, closeConversationHistoryIndexes, recallConversationTurns, searchConversationIndex } from '../../../../agent/yeaft/conversation/history-index.js';
import { createSessionFromSpec, mergeSessions } from '../../../../agent/yeaft/sessions/session-crud.js';
import { persistYeaftAttachments } from '../../../../agent/yeaft/attachments.js';
import { readSessionAttachmentChunk } from '../../../../agent/yeaft/session-attachment-read.js';

const roots = [];
function root() {
  const dir = mkdtempSync(join(tmpdir(), 'yeaft-session-history-'));
  roots.push(dir);
  return dir;
}
function raw(dir, sessionId) {
  const segments = join(dir, 'sessions', sessionId, 'conversation', 'segments');
  if (!existsSync(segments)) return [];
  return readdirSync(segments).filter(name => name.endsWith('.jsonl')).sort()
    .flatMap(name => readFileSync(join(segments, name), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse));
}

const at = seconds => `2026-10-27T00:00:${String(seconds).padStart(2, '0')}.000Z`;
function request(store, sessionId, label, seconds, extra = {}) {
  const user = store.append({ role: 'user', content: label, time: at(seconds), sessionId, ...extra });
  const answer = store.append({ role: 'assistant', content: `${label} answer`, time: at(seconds), sessionId,
    causalRootId: user.id, turnId: `turn-${label}-${seconds}`, speakerVpId: 'omni' });
  return { user, answer };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await closeConversationHistoryIndexes();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Session history recall latency', () => {
  async function warmRecall({ rollover = false } = {}) {
    const dir = root();
    const store = new ConversationStore(dir);
    const sessionId = 'recall';
    const topic = 'src/cache-refresh.js';
    const original = request(store, sessionId, topic, 1);
    if (rollover) store.append({ sessionId, role: 'user', content: 'x'.repeat(1024 * 1024) });
    await searchConversationIndex(dir, sessionId, topic);
    const manager = [...__historyIndexForTest.managers.values()].find(index => index.ownerRoot === dir);
    return { dir, store, sessionId, topic, original, manager, generation: manager.activeManifest.generation };
  }

  it('lets a one-shot process exit even when the cold recall worker cannot finish', async () => {
    const dir = root();
    const moduleUrl = new URL('../../../../agent/yeaft/conversation/history-index.js', import.meta.url).href;
    writeFileSync(join(dir, 'hold.mjs'), `
      import { workerData } from 'node:worker_threads';
      if (workerData?.mode === 'rebuild') await new Promise(resolve => setTimeout(resolve, 30000));
    `);
    writeFileSync(join(dir, 'query.mjs'), `
      import { recallConversationTurns, __historyIndexForTest } from ${JSON.stringify(moduleUrl)};
      const result = await recallConversationTurns(process.cwd(), 'cold', 'src/archive.js', { beforeSeq: 99 });
      if (![...__historyIndexForTest.managers.values()][0]?.rebuildPromise) throw new Error('expected cold build');
      console.log(result.meta.reason);
    `);
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', './hold.mjs', 'query.mjs'], {
      cwd: dir, timeout: 8000,
    });
    expect(stdout.trim()).toBe('index_building');
  });

  it('only reuses an appended reply when its opening user is covered, and never serves stale search', async () => {
    const { dir, store, sessionId, topic, original, manager, generation } = await warmRecall();
    const recent = store.append({ sessionId, role: 'user', content: 'Planning' });
    await searchConversationIndex(dir, sessionId, topic);
    const partialGeneration = manager.activeManifest.generation;
    expect(partialGeneration).toBeGreaterThan(generation);
    store.append({ sessionId, role: 'assistant', content: 'fresh-marker' });
    const current = store.append({ sessionId, role: 'user', content: topic });
    const hit = await recallConversationTurns(dir, sessionId, topic, { beforeSeq: current.seq, recentStartSeq: recent.seq });
    expect(hit.meta).toMatchObject({ verifiedPrefix: true, indexGeneration: partialGeneration });
    expect(hit.turns.map(turn => turn.userSeq)).toEqual([original.user.seq]);
    expect((await searchConversationIndex(dir, sessionId, 'fresh-marker')).results).toHaveLength(1);
    expect(manager.activeManifest.generation).toBeGreaterThan(partialGeneration);
  });

  it('discards a proven prefix hit if a deletion commits during lookup', async () => {
    const { dir, store, sessionId, topic, original } = await warmRecall();
    const recent = request(store, sessionId, 'weather', 2);
    const current = store.append({ sessionId, role: 'user', content: topic });
    const barrier = new Int32Array(new SharedArrayBuffer(8));
    const pending = recallConversationTurns(dir, sessionId, topic, {
      beforeSeq: current.seq, recentStartSeq: recent.user.seq, _testBarrier: barrier.buffer,
    });
    try {
      await vi.waitFor(() => expect(Atomics.load(barrier, 0)).toBe(1));
      store.deleteSessionTurn(sessionId, original.user.id);
    } finally {
      Atomics.store(barrier, 1, 1);
      Atomics.notify(barrier, 1);
    }
    expect(await pending).toMatchObject({ turns: [], meta: { status: 'not_ready', reason: 'stale_result' } });
  });

  it.skipIf(process.platform !== 'linux' || process.getuid() === 0)('refuses recall if an unreadable source directory can hide a committed deletion', async () => {
    const dir = root();
    const sessionId = 'acl';
    const topic = 'src/cache-refresh.js';
    const store = new ConversationStore(dir);
    const original = request(store, sessionId, topic, 1);
    const primary = join(dir, 'sessions', sessionId, 'conversation');
    const legacy = join(dir, 'groups', sessionId, 'conversation');
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, 'fingerprint-only.jsonl'), '\n');
    // Known children remain accessible, but listing no longer proves which
    // files, including the deletion journal, exist.
    chmodSync(primary, 0o300);
    try {
      await searchConversationIndex(dir, sessionId, topic).catch(error => {
        expect(error.code).toBe('source_unavailable');
      });
      store.deleteSessionTurn(sessionId, original.user.id);
      const current = store.append({ sessionId, role: 'user', content: topic });
      expect(await recallConversationTurns(dir, sessionId, topic, { beforeSeq: current.seq }))
        .toMatchObject({ turns: [], meta: { status: 'not_ready' } });
    } finally {
      chmodSync(primary, 0o700);
    }
  });

});

describe('durable native Session fork and merge', () => {
  it('keeps explicit concurrent roots and supplements atomic through forks, colliding streams and nested merges', () => {
    const dir = root();
    const store = new ConversationStore(dir);
    const append = (sessionId, row) => store.append({ sessionId, ...row });
    const human = (content, clientMessageId, userTurnId, seconds, relation = 'new') =>
      append('source', { role: 'user', content, clientMessageId, userTurnId, relation, time: at(seconds) });
    const answer = (content, userTurnId, causalRootId, turnId) => append('source', {
      role: 'assistant', content, userTurnId, causalRootId, turnId, speakerVpId: 'omni',
    });
    human('A', 'client-A', 'client-A', 1);
    answer('A start', 'client-A', 'client-A', 'vp-A');
    human('B', 'client-B', 'client-B', 3);
    answer('B start', 'client-B', 'client-B', 'vp-B');
    const supplement = human('A supplement', 'client-A-extra', 'client-A', 4, 'supplement');
    // The active engine retains its original causal root, while a later query
    // can use the supplement as causal root. Both executions belong to A.
    answer('A continued', 'client-A', 'client-A', 'vp-A');
    human('A supplement 2', 'client-A-extra-2', 'client-A', 5, 'supplement');
    answer('A final', 'client-A', supplement.clientMessageId, 'vp-A-followup');
    answer('B final', 'client-B', 'client-B', 'vp-B');
    append('other', { role: 'user', content: 'unrelated A', clientMessageId: 'client-A',
      userTurnId: 'client-A', relation: 'new', time: at(2) });
    append('other', { role: 'assistant', content: 'unrelated answer', userTurnId: 'client-A',
      causalRootId: 'client-A', speakerVpId: 'omni', turnId: 'vp-A' });
    const before = raw(dir, 'source');
    const otherBefore = raw(dir, 'other');
    store.copySession('source', 'branch');
    const fork = raw(dir, 'branch');
    expect(fork[0].clientMessageId).toBe(fork[0].id);
    expect(fork.filter(row => row.userTurnId === fork[0].id).map(row => row.content))
      .toEqual(['A', 'A start', 'A supplement', 'A continued', 'A supplement 2', 'A final']);
    expect(fork.find(row => row.content === 'A final').causalRootId)
      .toBe(fork.find(row => row.content === 'A supplement').clientMessageId);
    expect(store.mergeSessions('source', 'branch', 'shared').sharedTurnCount).toBe(2);
    expect(store.mergeSessions('source', 'other', 'merged').sharedTurnCount).toBe(0);
    const merged = raw(dir, 'merged');
    expect(merged.map(row => row.content)).toEqual([
      'A', 'A start', 'A supplement', 'A continued', 'A supplement 2', 'A final',
      'unrelated A', 'unrelated answer', 'B', 'B start', 'B final',
    ]);
    const users = merged.filter(row => row.role === 'user' && row.relation === 'new');
    expect(new Set(users.map(row => row.userTurnId)).size).toBe(3);
    expect(users.every(row => row.userTurnId === row.clientMessageId && row.userTurnId === row.id)).toBe(true);
    expect(merged.slice(0, 6).every(row => row.userTurnId === users[0].id)).toBe(true);
    store.copySession('merged', 'nested');
    expect(store.mergeSessions('merged', 'nested', 'joined').sharedTurnCount).toBe(3);
    expect(raw(dir, 'joined').map(row => row.content)).toEqual(merged.map(row => row.content));
    expect(raw(dir, 'source')).toEqual(before);
    expect(raw(dir, 'other')).toEqual(otherBefore);
    expect(raw(dir, 'branch')).toEqual(fork);
    // Explicit ownership must not turn a reused client identity into a valid
    // alias, even when both human rows claim the same root.
    append('source', { role: 'user', content: 'reused supplement identity', clientMessageId: supplement.clientMessageId,
      userTurnId: 'client-A', relation: 'supplement', time: at(6) });
    expect(() => store.mergeSessions('source', 'other', 'ambiguous-client'))
      .toThrow(expect.objectContaining({ code: 'ambiguous_merge_history' }));
    expect(existsSync(join(dir, 'sessions', 'ambiguous-client'))).toBe(false);
  });

  it('rolls back newly-created metadata, manifest, transcript and attachments on merge write failure', () => {
    const dir = root();
    const options = { libDir: join(dir, 'no-vp-library') };
    const source = createSessionFromSpec(dir, { name: 'source', roster: [] }, options);
    const other = createSessionFromSpec(dir, { name: 'other', roster: [] }, options);
    const store = new ConversationStore(dir);
    const asset = persistYeaftAttachments([{ name: 'asset.txt', data: Buffer.from('asset').toString('base64') }],
      { yeaftDir: dir, sessionId: source.id }).promptAttachments[0];
    const { user } = request(store, source.id, 'source', 1, { attachments: [asset] });
    request(store, other.id, 'other', 2);
    const { user: misplaced } = request(store, 'session_misplaced', 'misplaced', 3, { attachments: [asset] });
    const read = (sessionId, messageId) => readSessionAttachmentChunk({ sessionId, attachmentId: `${messageId}.0`, offset: 0, download: true }, dir);
    expect(read(source.id, user.id)).toMatchObject({ size: 5, filename: 'asset.txt', content: 'YXNzZXQ=' });
    expect(read(other.id, user.id)).toEqual({ error: 'not_found' });
    expect(read('session_misplaced', misplaced.id)).toEqual({ error: 'not_found' });
    const before = readdirSync(join(dir, 'sessions')).sort();
    const existingManifest = JSON.parse(readFileSync(join(dir, 'sessions-manifest.json'), 'utf8')).sessions.map(row => row.id).sort();
    // Fail after target-owned assets and transcript have been published.
    const original = ConversationStore.prototype.mergeSessions;
    vi.spyOn(ConversationStore.prototype, 'mergeSessions').mockImplementation(function (...args) {
      original.apply(this, args);
      throw new Error('injected finalization failure');
    });
    expect(() => mergeSessions(dir, source.id, other.id, options)).toThrow('injected finalization failure');
    expect(readdirSync(join(dir, 'sessions')).sort()).toEqual(before);
    expect(JSON.parse(readFileSync(join(dir, 'sessions-manifest.json'), 'utf8')).sessions.map(row => row.id).sort()).toEqual(existingManifest);
    expect(readFileSync(asset.path, 'utf8')).toBe('asset');
    expect(raw(dir, source.id)).toHaveLength(2);
    expect(raw(dir, other.id)).toHaveLength(2);
  });
});
