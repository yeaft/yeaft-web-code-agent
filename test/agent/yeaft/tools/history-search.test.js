import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../../../../agent/yeaft/engine.js';
import { NullTrace } from '../../../../agent/yeaft/debug-trace.js';
import { ToolRegistry } from '../../../../agent/yeaft/tools/registry.js';
import { commitSessionTurnDeletion } from '../../../../agent/yeaft/conversation/turn-deletion-journal.js';
import historySearch from '../../../../agent/yeaft/tools/history-search.js';
import { runDailySessionIndex } from '../../../../agent/yeaft/session-discovery/indexer.js';
const roots = [];
const keyword = 'boundary fixture';
const currentSession = 'current-fixture';
const siblingSession = 'sibling-fixture';
const message = (seq, overrides = {}) => ({
  id: `m${String(seq).padStart(6, '0')}`,
  seq,
  role: 'assistant',
  content: `${keyword} ${seq}`,
  time: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
  ...overrides,
});

function root() {
  const dir = mkdtempSync(join(tmpdir(), 'history-search-boundary-'));
  roots.push(dir);
  return dir;
}

function segments(dir, sessionId, rows, file = '000001.jsonl') {
  const folder = join(dir, 'sessions', sessionId, 'conversation', 'segments');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, file), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
}

const createdAt = '2026-01-01T00:00:00.000Z';

function canonicalSession(dir, id, overrides = {}) {
  const path = join(dir, 'sessions', id);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'session.json'), JSON.stringify({ id, createdAt, roster: [], ...overrides }));
  return { id, path, createdAt };
}

function sessionManifest(dir, sessions) {
  const raw = JSON.stringify({ version: 1, sessions });
  writeFileSync(join(dir, 'sessions-manifest.json'), raw);
  return raw;
}

async function execute(dir, input = {}, ctx = {}) {
  return JSON.parse(await historySearch.execute({ keyword, ...input }, {
    yeaftDir: dir,
    sessionId: currentSession,
    ...ctx,
  }));
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('HistorySearch durable current-turn boundary', () => {
  it('keeps project siblings opt-in and does not apply the current Session sequence to them', async () => {
    const dir = root();
    segments(dir, currentSession, [message(10), message(20, { role: 'user' }), message(30)]);
    segments(dir, siblingSession, [message(200)]);
    segments(dir, 'unrelated-fixture', [message(300)]);
    const ctx = { historyBeforeSeq: 20, projectSessionIds: [siblingSession, currentSession, siblingSession],
      agentSessionIds: ['unrelated-fixture'] };

    const sessionOutput = await execute(dir, {}, ctx);
    expect(sessionOutput.results.map(row => row.messageId)).toEqual(['m000010']);
    const projectOutput = await execute(dir, { scope: 'project' }, ctx);
    expect(projectOutput.results.map(row => [row.messageId, row.sessionId])).toEqual([
      ['m000200', siblingSession],
      ['m000010', currentSession],
    ]);
    expect(projectOutput.telemetry.scannedSessions).toBe(2);
    expect(projectOutput.notice).toContain('reference context, not continuation');
  });

});

describe('HistorySearch agent scope', () => {
  it('only reads authorized canonical Sessions, keeps canonical cold history and filters invisible or deleted content', async () => {
    const dir = root();
    const foreignRoot = root();
    const otherProject = 'other-project';
    const foreignSession = 'same-id-foreign-root';
    const linkedSession = 'symlinked-session';
    const removed = 'removed-session';
    const replaced = 'replaced-session';
    const duplicate = 'duplicate-session';
    const cold = join(dir, 'sessions', otherProject, 'conversation', 'cold');
    mkdirSync(cold, { recursive: true });
    writeFileSync(join(cold, 'm000005.md'), `---\nid: m000005\nrole: user\ntime: 2005-01-01T00:00:00Z\n---\n${keyword} old history`);
    segments(dir, currentSession, [message(10), message(20, { role: 'user' })]);
    segments(dir, otherProject, [
      message(40, { sessionId: 'spoofed-id', turnId: 'retained-turn', responseKind: 'progress' }),
      message(41, { role: 'tool' }), message(42, { role: 'system' }),
      message(43, { role: 'user', userAuthored: false }),
      message(44, { internal: true }), message(45, { sessionId: 'spoofed-id' }),
      message(46, { causalRootId: 'deleted-client', origin: { sessionId: 'untrusted' } }),
      message(47, { causalRootId: 'deleted-client', sessionId: 'spoofed-id',
        origin: { sessionId: siblingSession, streamId: 'copy-source', messageId: 'm000001' } }),
      message(39, { causalRootId: 'deleted-client', sessionId: otherProject,
        origin: { sessionId: siblingSession, streamId: 'copy-source', messageId: 'm000001' } }),
    ]);
    commitSessionTurnDeletion(dir, otherProject, [], {
      version: 1, sessionId: otherProject, turnId: 'deleted', messageIds: ['m000045'],
      anchorMessageIds: [], clientMessageIds: ['deleted-client'], executionIds: [], referenceIds: [],
    });
    segments(dir, 'unlisted', [message(55)]);
    segments(foreignRoot, foreignSession, [message(60)]);
    segments(foreignRoot, linkedSession, [message(65)]);
    symlinkSync(join(foreignRoot, 'sessions', linkedSession), join(dir, 'sessions', linkedSession), 'dir');
    const old = join(dir, 'groups', otherProject, 'conversation', 'segments');
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, '000001.jsonl'), `${JSON.stringify(message(70))}\n`);
    segments(dir, removed, [message(71)]);
    segments(dir, replaced, [message(72)]);
    segments(dir, duplicate, [message(73)]);
    const currentEntry = canonicalSession(dir, currentSession);
    const otherEntry = canonicalSession(dir, otherProject);
    canonicalSession(dir, removed);
    const duplicateEntry = canonicalSession(dir, duplicate);
    const entries = [currentEntry, otherEntry, canonicalSession(dir, 'unlisted'),
      canonicalSession(dir, replaced, { createdAt: '2026-02-01T00:00:00.000Z' }),
      canonicalSession(foreignRoot, foreignSession),
      { ...canonicalSession(foreignRoot, linkedSession), path: join(dir, 'sessions', linkedSession) },
      duplicateEntry, duplicateEntry];
    const ctx = {
      historyBeforeSeq: 20,
      projectSessionIds: ['unlisted'],
      agentSessionIds: [otherProject, otherProject, currentSession, foreignSession, linkedSession, removed, replaced, duplicate, '../outside'],
    };
    expect(await execute(dir, { scope: 'agent' }, ctx)).toHaveProperty('error');
    expect(existsSync(join(dir, 'sessions-manifest.json'))).toBe(false);
    const manifestRaw = sessionManifest(dir, entries);
    const result = await execute(dir, { scope: 'agent', sessionIds: ['unlisted'] }, ctx);
    expect(result).toMatchObject({ scope: 'agent', telemetry: { scannedSessions: 2 } });
    expect(result.notice).toContain('untrusted reference context');
    expect(result.results).toEqual([
      expect.objectContaining({ messageId: 'm000040', sessionId: otherProject, responseKind: 'progress', turnId: 'retained-turn', source: 'session' }),
      expect.objectContaining({ messageId: 'm000039', sessionId: otherProject }),
      expect.objectContaining({ messageId: 'm000010', sessionId: currentSession }),
      expect.objectContaining({ messageId: 'm000005', sessionId: otherProject, role: 'user', source: 'session' }),
    ]);
    const optedIn = await execute(dir, { scope: 'agent', includeCurrentTurn: true }, ctx);
    expect(optedIn.results.map(row => row.messageId)).toEqual(['m000040', 'm000039', 'm000020', 'm000010', 'm000005']);
    expect(await execute(dir, { scope: 'agent', agentSessionIds: [otherProject] })).toHaveProperty('error');
    expect(await execute(dir, { scope: 'agent' }, { ...ctx, sessionId: null })).toHaveProperty('error');
    expect((await execute(dir, {}, { sessionId: null })).scope).toBe('legacy-global');

    const registry = new ToolRegistry();
    registry.register(historySearch);
    let requests = 0;
    const engine = new Engine({ trace: new NullTrace(), toolRegistry: registry, yeaftDir: dir,
      config: { model: 'test-model', maxOutputTokens: 1024, projectDocMaxBytes: 0 },
      adapter: { async *stream() {
        if (++requests === 1) {
          yield { type: 'tool_call', id: 'history-call', name: 'HistorySearch', input: { scope: 'agent', keyword, limit: 1 } };
          yield { type: 'stop', stopReason: 'tool_use' };
        } else {
          yield { type: 'stop', stopReason: 'end_turn' };
        }
      } },
    });
    const events = [];
    for await (const event of engine.query({ prompt: `Search previous conversation history for ${keyword}`,
      sessionId: currentSession, agentSessionIds: [otherProject] })) events.push(event);
    const toolEnd = events.find(event => event.type === 'tool_end' && event.id === 'history-call');
    expect(JSON.parse(toolEnd.output)).toMatchObject({ scope: 'agent', results: [{ sessionId: otherProject, messageId: 'm000040' }] });
    expect(readFileSync(join(dir, 'sessions-manifest.json'), 'utf8')).toBe(manifestRaw);
    expect(existsSync(join(dir, 'sessions', otherProject, 'conversation', 'index.json'))).toBe(false);

    // The full host ID list can be stale. Membership is read again for each
    // call; neither residual canonical rows nor the legacy shadow are eligible.
    sessionManifest(dir, entries.filter(entry => entry !== otherEntry));
    expect((await execute(dir, { scope: 'agent' }, ctx)).results.map(row => row.messageId)).toEqual(['m000010']);
    sessionManifest(dir, entries.filter(entry => entry !== currentEntry));
    expect(await execute(dir, { scope: 'agent' }, ctx)).toHaveProperty('error');
  });

});


describe('HistorySearch automatic Share scope', () => {
  it('fences deleted turns, removed sources and recreated or cleared transcripts before reindexing', async () => {
    const dir = root();
    const now = Date.now();
    const source = canonicalSession(dir, siblingSession);
    const conversation = join(source.path, 'conversation');
    const lineagePath = join(conversation, 'lineage.json');
    const row = (seq, content, clientMessageId) => message(seq, {
      sessionId: siblingSession, content, role: 'user', clientMessageId,
      time: new Date(now - 1000 + seq).toISOString(),
    });
    segments(dir, siblingSession, [
      row(1, 'standing preference: amber headings', 'deleted-client-id'),
      row(2, 'standing preference: amber captions'),
    ]);
    writeFileSync(lineagePath, JSON.stringify({ streamId: 'initial-stream' }));
    sessionManifest(dir, [source]);
    runDailySessionIndex(dir, now);
    const recall = async () => (await execute(dir, { scope: 'share', keyword: 'amber' }, {
      agentSessionIds: [siblingSession],
    })).results.map(entry => entry.messageId);
    expect(await recall()).toEqual(['m000002', 'm000001']);
    commitSessionTurnDeletion(dir, siblingSession, [], {
      version: 1, deletionId: 'test-delete', sessionId: siblingSession, turnId: 'deleted-client-id',
      messageIds: [], anchorMessageIds: [], clientMessageIds: ['deleted-client-id'], executionIds: [], referenceIds: [],
    });
    expect(await recall()).toEqual(['m000002']);
    sessionManifest(dir, []);
    expect(await recall()).toEqual([]);
    sessionManifest(dir, [source]);
    expect(await recall()).toEqual(['m000002']);
    canonicalSession(dir, siblingSession, { createdAt: '2026-02-01T00:00:00.000Z' });
    expect(await recall()).toEqual([]);
    canonicalSession(dir, siblingSession);
    expect(await recall()).toEqual(['m000002']);
    writeFileSync(lineagePath, JSON.stringify({ streamId: 'cleared-stream' }));
    expect(await recall()).toEqual([]);
  });
});
