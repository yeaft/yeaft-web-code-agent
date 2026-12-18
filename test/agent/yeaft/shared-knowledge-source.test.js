import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listDigestSessions, readDigestSource } from '../../../agent/yeaft/shared-knowledge/source.js';
const createdAt = '2025-01-01T00:00:00.000Z';
const options = { bootstrapSince: 100, cutoff: 200 };
const msg = (seq, role, ts, extra) => ({ id: `m${seq}`, seq, role, ts, sessionId: 's', content: `${role} ${seq}`, ...extra });
const jsonl = rows => rows.map(row => JSON.stringify(row) + '\n').join('');

describe('daily shared knowledge digest source', () => {
  let root, dir, conversation, segments, first;
  const read = extra => readDigestSource(root, 's', { ...options, ...extra });
  function putMeta(id, extra = {}) {
    mkdirSync(join(root, 'sessions', id), { recursive: true });
    writeFileSync(join(root, 'sessions', id, 'session.json'), JSON.stringify({ id, createdAt, workDir: 'workspace', ...extra }));
  }
  function manifest(...ids) {
    writeFileSync(join(root, 'sessions-manifest.json'), JSON.stringify({ version: 1, sessions: ids.map(id => ({ id, path: join(root, 'sessions', id), createdAt })) }));
  }
  const lineage = (path, streamId) => writeFileSync(join(path, 'lineage.json'), JSON.stringify({ streamId }));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'digest-source-'));
    dir = join(root, 'sessions', 's');
    conversation = join(dir, 'conversation');
    segments = join(conversation, 'segments');
    first = join(segments, '000001.jsonl');
    mkdirSync(segments, { recursive: true });
    putMeta('s');
    manifest('s');
    lineage(conversation, 'stream');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('supplies standalone user text, never advances on ignored rows, and reads a later final response', () => {
    writeFileSync(first, jsonl([
      msg(0, 'user', 99), msg(1, 'user', 100, { content: 'Use UTC.' }),
      msg(2, 'assistant', 110, { responseKind: 'progress', turnId: 'one' }),
      msg(3, 'tool', 150), msg(4, 'user', 151, { userAuthored: false }),
    ]));
    const before = read();
    expect(before).toMatchObject({ lastSeq: 1, messages: [{ seq: 1, role: 'user', messageId: 'm1', createdAt: 100, text: 'Use UTC.' }] });
    appendFileSync(first, jsonl([msg(5, 'assistant', 200, { responseKind: 'result', turnId: 'one', content: [{ type: 'text', text: 'Final' }, { type: 'toolCall', text: 'Hidden' }] })]));
    const after = read({ watermark: before });
    expect(after).toMatchObject({ lastSeq: 5, messages: [{ seq: 5, role: 'assistant', messageId: 'm5', createdAt: 200, text: 'Final' }] });
    expect(read({ watermark: after })).toMatchObject({ lastSeq: 5, messages: [] });
  });

  it('scrubs deleted turns without resetting the cursor; replacement lineage bootstraps again', () => {
    writeFileSync(first, jsonl([msg(1, 'user', 150), msg(2, 'user', 150)]));
    const before = read();
    appendFileSync(first, jsonl([msg(3, 'assistant', 90), msg(4, 'user', 150)]));
    writeFileSync(join(conversation, 'deleted-turns.jsonl'), jsonl([{
      version: 1, sessionId: 's', turnId: 't', deletionId: 'deleted', messageIds: ['m4'],
      anchorMessageIds: [], clientMessageIds: [], executionIds: [], referenceIds: [],
    }]));
    const after = read({ watermark: before });
    expect(after.identity).toBe(before.identity);
    expect(after.generation).not.toBe(before.generation);
    expect(after.messages).toEqual([]);
    expect(after.lastSeq).toBe(3);
    lineage(conversation, 'new-stream');
    const replacement = read({ watermark: after });
    expect(replacement.identity).not.toBe(after.identity);
    expect(replacement.messages.map(m => m.seq)).toEqual([1, 2]);
  });

  it('throws on incomplete JSONL, an unreadable manifest and cancellation', () => {
    writeFileSync(first, jsonl([msg(1, 'user', 150)]) + '{');
    expect(() => read()).toThrow(/Incomplete digest segment/);
    const signal = AbortSignal.abort();
    expect(() => read({ signal })).toThrow(/abort/i);
    expect(() => listDigestSessions(root, { signal })).toThrow(/abort/i);
    writeFileSync(join(root, 'sessions-manifest.json'), '{}');
    expect(() => listDigestSessions(root)).toThrow(/manifest/i);
  });

});
