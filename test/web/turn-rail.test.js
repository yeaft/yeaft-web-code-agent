import { describe, expect, it } from 'vitest';
import { buildTurnRail, railWindow, turnViewport } from '../../web/utils/turn-rail.js';

const user = (id, seq, extra) => ({ type: 'user', id: `row-${id}`, message: { id, seq, content: 'same question', ...extra } });
const record = seq => ({ role: 'user', messageId: `m${seq}`, entryId: `entry-${seq}`, entryStartSeq: seq, indexGeneration: 1, seq, snippet: 'same question' });

describe('question rail', () => {
  it('joins live and indexed questions by persisted identity, never by prompt, execution or position', () => {
    const blocks = [{ items: [user('m4', 4), { type: 'assistant-turn' }, { type: 'tool' }] },
      { items: [user('client', null, { dbMessageId: 'm8' })] }, { items: [user('optimistic')] }];
    const entries = buildTurnRail(blocks, [record(8), record(2), record(2), record(4), record(6),
      { ...record(3), role: 'assistant' }, { ...record(1), indexGeneration: null }]);
    expect(entries.map(entry => entry.key)).toEqual(['m2', 'm4', 'm6', 'm8', 'optimistic']);
    expect(entries.filter(entry => entry.result).map(entry => entry.seq)).toEqual([2, 6]);
    expect(entries[3].rowId).toBe('row-client');
  });

  it('keeps projected order for parallel questions and bounds plain-text snippets', () => {
    const entries = buildTurnRail([{ items: [user('m3', 3), user('m1', 1, { content: '<b>\n   ' + 'x'.repeat(5000) })] }]);
    expect(entries.map(row => row.key)).toEqual(['m3', 'm1']);
    expect(entries[1].snippet).toBe('<b> ' + 'x'.repeat(176));
  });

  it('tracks long responses, clamped last questions and explicit clicks independently of overscan', () => {
    const rows = [-900, -20, 67, 490].map((top, index) => ({ dataset: { msgId: String(index) }, getBoundingClientRect: () => ({ top }) }));
    expect(turnViewport(rows, 10, 300, false)).toEqual({ active: '1', mounted: ['0', '1', '2', '3'] });
    expect(turnViewport(rows, 10, 300, true).active).toBe('2');
    expect(turnViewport(rows, 10, 300, true, '1').active).toBe('1');
    expect(turnViewport([], 10, 300, false).mounted).toEqual([]);
  });

  it('keeps end ticks reachable without shrinking hit targets or mounting all 10k rows', () => {
    const end = railWindow(10000, 18, 360, 1e6);
    expect(end.end).toBe(10000);
    expect(end.thumbTop + end.thumb).toBe(360);
    expect(end.end - end.start).toBeLessThanOrEqual(22);
    expect(railWindow(4, 18, 72, -10)).toMatchObject({ start: 0, end: 4, offset: 0, max: 0, thumb: 0 });
  });
});
