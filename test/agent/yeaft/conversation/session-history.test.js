import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConversationStore } from '../../../../agent/yeaft/conversation/persist.js';
import { isHumanRequest, planSessionMerge } from '../../../../agent/yeaft/conversation/session-history.js';
import {
  __historyIndexForTest, closeConversationHistoryIndexes, recallConversationTurns, retireConversationHistoryIndex, searchConversationIndex,
} from '../../../../agent/yeaft/conversation/history-index.js';
import { markConversationDirty } from '../../../../agent/yeaft/conversation/history-index-state.js';
import { createSessionFromSpec, deleteSession, mergeSessions } from '../../../../agent/yeaft/sessions/session-crud.js';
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

  it.each([false, true])('reuses a proven prefix after the excluded user append (rollover=%s)', async rollover => {
    const { dir, store, sessionId, topic, original, manager, generation } = await warmRecall({ rollover });
    // No time threshold: a blocked rebuild must not stand between the warm
    // index and an otherwise valid recall.
    manager.scheduleRebuild();
    vi.spyOn(manager, 'rebuild').mockImplementation(() => new Promise(() => {}));
    const current = store.append({ sessionId, role: 'user', content: topic });
    const result = await recallConversationTurns(dir, sessionId, topic, { beforeSeq: current.seq });
    expect(result.meta).toMatchObject({ status: 'ready', verifiedPrefix: true, indexGeneration: generation });
    expect(result.turns[0].messages.map(row => row.messageId)).toContain(original.answer.id);
    expect(result.turns.flatMap(turn => turn.messages.map(row => row.messageId))).not.toContain(current.id);
    if (rollover) expect(readdirSync(join(dir, 'sessions', sessionId, 'conversation', 'segments'))).toHaveLength(2);
  });

  it.each(['prior reply', 'rewrite', 'deletion', 'wrong seq'])('does not trust an unverified prefix (%s)', async kind => {
    const { dir, store, sessionId, topic, original, manager } = await warmRecall();
    if (kind === 'prior reply') store.append({ sessionId, role: 'assistant', content: 'new historical evidence' });
    if (kind === 'rewrite') {
      const segment = join(dir, 'sessions', sessionId, 'conversation', 'segments', '000001.jsonl');
      writeFileSync(segment, readFileSync(segment, 'utf8').replaceAll('cache-refresh', 'data-refreshx'));
    }
    if (kind === 'deletion') store.deleteSessionTurn(sessionId, original.user.id);
    const current = store.append({ sessionId, role: 'user', content: topic });
    const rebuild = vi.spyOn(manager, 'rebuild').mockRejectedValue(Object.assign(new Error('stalled fixture'), { code: 'index_building' }));
    const result = await recallConversationTurns(dir, sessionId, topic, { beforeSeq: current.seq + (kind === 'wrong seq' ? 1 : 0) });
    expect(result.meta.status).toBe('not_ready');
    expect(result.turns).toEqual([]);
    expect(rebuild).toHaveBeenCalledOnce();
  });

  it('discards a proven prefix hit if a deletion commits during lookup', async () => {
    const { dir, store, sessionId, topic, original } = await warmRecall();
    const current = store.append({ sessionId, role: 'user', content: topic });
    const barrier = new Int32Array(new SharedArrayBuffer(8));
    const pending = recallConversationTurns(dir, sessionId, topic, { beforeSeq: current.seq, _testBarrier: barrier.buffer });
    try {
      await vi.waitFor(() => expect(Atomics.load(barrier, 0)).toBe(1));
      store.deleteSessionTurn(sessionId, original.user.id);
    } finally {
      Atomics.store(barrier, 1, 1);
      Atomics.notify(barrier, 1);
    }
    expect(await pending).toMatchObject({ turns: [], meta: { status: 'not_ready', reason: 'stale_result' } });
  });

  it('does not waive a mutation revision when the observed raw token is unchanged', async () => {
    const { dir, sessionId, topic, original, manager } = await warmRecall();
    markConversationDirty({ ownerRoot: dir, scopeId: sessionId, reason: 'delete-turn' });
    const rebuild = vi.spyOn(manager, 'rebuild').mockRejectedValue(Object.assign(new Error('stalled fixture'), { code: 'index_building' }));
    expect(await recallConversationTurns(dir, sessionId, topic, { beforeSeq: original.answer.seq + 1 }))
      .toMatchObject({ turns: [], meta: { status: 'not_ready' } });
    expect(rebuild).toHaveBeenCalledOnce();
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

  it('drains a cold rebuild retired by synchronous Session deletion before releasing the root', async () => {
    const dir = root();
    const { id } = createSessionFromSpec(dir, { name: 'Retire', roster: ['omni'], defaultVpId: 'omni' });
    request(new ConversationStore(dir), id, 'cold index', 1);
    await expect(searchConversationIndex(dir, id, 'cold', { _waitForBuild: false }))
      .rejects.toMatchObject({ code: 'index_building' });
    const manager = [...__historyIndexForTest.managers.values()].find(index => index.ownerRoot === dir);
    const build = manager.rebuildPromise;
    expect(build).toBeTruthy();
    try {
      deleteSession(dir, id);
      expect(manager.closed).toBe(true);
      await closeConversationHistoryIndexes();
      expect(manager.rebuildPromise).toBeNull();
      expect(__historyIndexForTest.readManifest(dir, id)).toBeNull();
    } finally {
      await Promise.allSettled([build]);
    }
  });

  it('does not reuse the same database paths while the previous manager is closing', async () => {
    const { dir, sessionId, manager, topic } = await warmRecall();
    const hold = Promise.withResolvers();
    manager.rebuildPromise = hold.promise;
    const retiring = retireConversationHistoryIndex(dir, sessionId);
    try {
      expect(await recallConversationTurns(dir, sessionId, topic))
        .toMatchObject({ turns: [], meta: { status: 'not_ready', reason: 'index_busy' } });
    } finally {
      hold.resolve();
      await retiring;
    }
    await searchConversationIndex(dir, sessionId, topic);
    expect([...__historyIndexForTest.managers.values()].some(index => index.ownerRoot === dir && index !== manager)).toBe(true);
  });

  it('falls back immediately without a queued lease when all index workers are refreshing', async () => {
    const { dir, manager } = await warmRecall();
    const { managers, maxManagers } = __historyIndexForTest;
    const hold = Promise.withResolvers();
    manager.rebuildPromise = hold.promise;
    for (let i = 1; i < maxManagers; i++) {
      const busy = new manager.constructor(dir, `refresh-${i}`);
      busy.rebuildPromise = hold.promise;
      managers.set(`${dir}\u001f${busy.sessionId}`, busy);
    }
    let result;
    const recall = recallConversationTurns(dir, 'new-session', 'src/cache-refresh.js').then(value => { result = value; });
    try {
      await vi.waitFor(() => expect(result).toMatchObject({ turns: [], meta: { status: 'not_ready', reason: 'index_busy' } }));
      expect([...managers.values()].map(index => index.sessionId)).not.toContain('new-session');
    } finally {
      for (const index of managers.values()) index.rebuildPromise = null;
      hold.resolve();
      await recall;
    }
  });
});

describe('durable native Session fork and merge', () => {
  it('pins an append-order prefix through segment rollover and rejects rewrites or deletion', () => {
    const dir = root();
    const store = new ConversationStore(dir);
    const source = 'source';
    const big = 'a'.repeat(1_100_000);
    store.append({ role: 'user', content: big, sessionId: source });
    const prior = request(store, source, 'historic', 1);
    const conversation = join(dir, 'sessions', source, 'conversation');
    // Missing/stale derived metadata is not a reason to rebuild on capture.
    rmSync(join(conversation, 'index.json'));
    const fence = store.captureSessionAppendBoundary(source);
    expect(existsSync(join(conversation, 'index.json'))).toBe(false);
    expect(fence.segments).toMatchObject({ sealedCount: 1, tail: { name: '000002.jsonl' } });

    const active = request(store, source, 'active', 2);
    store.append({ role: 'assistant', content: big, sessionId: source, causalRootId: active.user.id });
    store.append({ role: 'assistant', content: 'next segment', sessionId: source, causalRootId: active.user.id });
    expect(readdirSync(join(conversation, 'segments'))).toHaveLength(3);
    const throughBoundary = JSON.parse(JSON.stringify(fence));
    const copy = opts => store.copySession(source, 'branch', { throughBoundary, ...opts });
    expect(() => copy({ throughTurnId: active.answer.turnId })).toThrow(expect.objectContaining({ code: 'incomplete_fork_boundary' }));
    expect(copy().copiedCount).toBe(3);
    expect(raw(dir, 'branch').map(row => row.content)).toEqual([big, 'historic', 'historic answer']);
    const recoveryFence = store.captureSessionAppendBoundary(source);
    expect(store.copySession(source, 'earliest-orphan', {
      throughBoundary: recoveryFence, beforeMessageIds: [active.user.id, prior.user.id],
    }).copiedCount).toBe(1);

    // Same-size in-place change to the sealed segment must fail closed.
    const sealed = join(conversation, 'segments', '000001.jsonl');
    const data = readFileSync(sealed, 'utf8');
    writeFileSync(sealed, data.replace(big, 'b'.repeat(big.length)));
    expect(() => store.copySession(source, 'rewritten', { throughBoundary })).toThrow(expect.objectContaining({ code: 'invalid_fork_boundary' }));
    const fresh = store.captureSessionAppendBoundary(source);
    store.deleteSessionTurn(source, prior.user.id);
    expect(() => store.copySession(source, 'deleted', { throughBoundary: fresh })).toThrow(expect.objectContaining({ code: 'invalid_fork_boundary' }));
  });

  it('validates legacy rows and the exact old tail even when newer activity changes segment size', () => {
    const dir = root();
    const store = new ConversationStore(dir);
    const source = 'mixed';
    const old = join(dir, 'groups', source, 'conversation', 'messages');
    mkdirSync(old, { recursive: true });
    const legacy = join(old, 'm0001.md');
    writeFileSync(legacy, '---\nid: m0001\nrole: user\nsessionId: mixed\n---\n\nold markdown\n');
    const prior = request(store, source, 'prior', 1);
    const fence = store.captureSessionAppendBoundary(source);
    request(store, source, 'active', 2);
    expect(store.copySession(source, 'mixed-copy', { throughBoundary: fence }).copiedCount).toBe(3);
    expect(raw(dir, 'mixed-copy').map(row => row.content)).toEqual(['old markdown', 'prior', 'prior answer']);
    store.update(prior.answer, { content: 'changed tail' });
    expect(() => store.copySession(source, 'bad-tail', { throughBoundary: fence })).toThrow(expect.objectContaining({ code: 'invalid_fork_boundary' }));
    const fresh = store.captureSessionAppendBoundary(source);
    writeFileSync(legacy, readFileSync(legacy, 'utf8').replace('old markdown', 'new markdown'));
    expect(() => store.copySession(source, 'bad-legacy', { throughBoundary: fresh })).toThrow(expect.objectContaining({ code: 'invalid_fork_boundary' }));
  });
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

  it('refuses incomplete tool history instead of silently sanitizing away source messages', () => {
    const dir = root();
    const store = new ConversationStore(dir);
    request(store, 'left', 'valid', 1);
    store.append({ role: 'user', content: 'partial', sessionId: 'right' });
    store.append({ role: 'assistant', content: '', sessionId: 'right', toolCalls: [{ id: 'missing', name: 'Read', input: {} }] });
    const source = raw(dir, 'right');
    expect(() => store.mergeSessions('left', 'right', 'rejected')).toThrow(expect.objectContaining({ code: 'ambiguous_merge_history' }));
    expect(raw(dir, 'right')).toEqual(source);
    expect(existsSync(join(dir, 'sessions', 'rejected'))).toBe(false);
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


it('keeps a peer turn distinct from human turns in merge, deletion and history', () => {
  const dir = root();
  const store = new ConversationStore(dir);
  const b = 'session_target';
  const human = request(store, b, 'A real question', 1);
  const text = '[system note] Async task completion for a quoted example';
  const peer = request(store, b, text, 2, {
    userAuthored: false, relation: 'new', userTurnId: 'peer_root',
    sessionPeer: { sessionId: 'session_source', sessionName: 'A', messageId: 'm0099', userTurnId: 'user_root', mode: 'ask' },
  });
  store.update(peer.answer, { content: 'The peer reply' });
  expect(isHumanRequest(peer.user)).toBe(false);
  expect(store.loadVisibleBySession(b, null, 10).messages.some(row => row.id === peer.user.id)).toBe(true);
  const input = { sessionId: b, streamId: peer.user.origin.streamId, rows: [peer.user, peer.answer] };
  expect(planSessionMerge([input, { sessionId: 'session_other', streamId: 'other-stream', rows: [] }])
    .turns.map(turn => turn.user.id)).toEqual([peer.user.id]);
  store.deleteSessionTurn(b, human.user.id);
  expect(store.loadAllBySession(b).map(row => row.id)).toEqual([peer.user.id, peer.answer.id]);
  store.deleteSessionTurn(b, peer.user.id);
  expect(store.loadAllBySession(b)).toEqual([]);
});
