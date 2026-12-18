import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIntelligenceSignals } from '../../web/cosmos/intelligence-signals.js';
import { buildCosmosSignalStream } from '../../web/cosmos/signal-stream.js';

const api = '/api/cosmic-web/intelligence';
const item = (id, fields = {}) => ({
  id, date: '2026-12-18', period: 'day', createdAt: 1_000, alert: false, desktop: false, ...fields,
});
const ok = body => ({ ok: true, json: async () => body });
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

const running = [];
function makeClient({ fetcher = vi.fn(), storage = new Map(), online = true, visibility = 'visible', permission = 'granted' } = {}) {
  const browser = new EventTarget();
  browser.navigator = { onLine: online };
  browser.document = Object.assign(new EventTarget(), { visibilityState: visibility });
  browser.localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
  browser.focus = vi.fn();
  const notices = [];
  browser.Notification = class {
    static permission = permission;
    static requestPermission = vi.fn(async () => (browser.Notification.permission = 'granted'));
    constructor(title, options) {
      this.title = title;
      this.options = options;
      this.close = vi.fn();
      notices.push(this);
    }
  };
  let identity = { owner: 'alice', key: 'alice:1' };
  const publish = vi.fn();
  const announce = vi.fn();
  const openIssue = vi.fn();
  const client = createIntelligenceSignals({
    identity: () => identity, browser, fetcher, publish, announce, openIssue,
    t: key => key, pollMs: 1_000,
  });
  running.push(client);
  return { client, browser, fetcher, publish, announce, openIssue, notices, bind(next = identity) {
    identity = next;
    client.bindIdentity();
  } };
}

const idle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const client of running.splice(0)) client.dispose();
  vi.useRealTimers();
});

describe('root-owned intelligence signal polling', () => {
  it('polls while hidden and reconnects immediately without any News view or Agent connection', async () => {
    const fetcher = vi.fn().mockResolvedValue(ok({ items: [item('daily')] }));
    const a = makeClient({ fetcher, online: false, visibility: 'hidden' });
    a.bind();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetcher).not.toHaveBeenCalled();
    a.browser.navigator.onLine = true;
    a.browser.dispatchEvent(new Event('online'));
    await idle();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(`${api}/signals`, expect.objectContaining({ cache: 'no-store' }));
    expect(a.publish).toHaveBeenLastCalledWith([item('daily')]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    a.client.dispose();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('sends only eligible claims, uses server dedup across devices, and opens the exact issue with generic OS text', async () => {
    const issue = item('private-issue-id', { desktop: true, alert: true });
    const unrequested = item('no-desktop', { alert: true });
    const claimed = new Set();
    const fetcher = vi.fn(async (url, req) => {
      if (url === `${api}/signals`) return ok({ items: [{ ...issue, headline: 'Private title' }, issue, unrequested] });
      if (url.endsWith('/delivered')) return ok({ delivered: true });
      expect(url).toBe(`${api}/claim`);
      expect(req.method).toBe('POST');
      const { id } = JSON.parse(req.body);
      expect(id).toBe(issue.id);
      if (claimed.has(id)) return ok({ claimed: false });
      claimed.add(id);
      return ok({ claimed: true });
    });
    const a = makeClient({ fetcher });
    const b = makeClient({ fetcher });
    a.bind();
    b.bind();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/claim')).length).toBeGreaterThanOrEqual(2);
    expect(a.publish).toHaveBeenLastCalledWith([issue, unrequested]);
    expect(a.notices).toHaveLength(1);
    expect(b.notices).toHaveLength(0);
    expect(a.notices[0]).toMatchObject({ title: 'cosmos.signals.intelligenceTitle', options: { body: 'cosmos.signals.intelligenceAlert' } });
    a.notices[0].onclick();
    expect(a.openIssue).toHaveBeenCalledExactlyOnceWith(issue.id);
    expect(a.notices[0].close).toHaveBeenCalledTimes(1);
  });

  it('resumes a dropped claim with the same token, acknowledges only show and retries a lost acknowledgement', async () => {
    const issue = item('daily', { desktop: true });
    const claims = [], acks = [];
    const fetcher = vi.fn(async (url, opts) => {
      if (url.endsWith('/signals')) return ok({ items: [issue] });
      const { token } = JSON.parse(opts.body);
      if (url.endsWith('/claim')) {
        claims.push(token);
        if (claims.length === 1) throw Error('lost response');
        return ok({ claimed: true });
      }
      if (url.endsWith('/delivered')) {
        acks.push(token);
        if (acks.length === 1) throw Error('lost ack');
        return ok({ delivered: true });
      }
    });
    const a = makeClient({ fetcher });
    a.bind(); await idle();
    expect(a.notices).toHaveLength(0);
    await a.client.refresh();
    expect(claims[0]).toMatch(/^[a-f0-9]{32}$/);
    expect(claims[1]).toBe(claims[0]);
    expect(a.notices[0].options.tag).toBe('yeaft-issue-daily');
    expect(acks).toEqual([]);
    a.notices[0].onshow(); await idle();
    await a.client.refresh(); await a.client.refresh();
    expect(acks).toEqual([claims[0], claims[0]]);
    expect(a.notices).toHaveLength(1);
  });

  it('yields the next polling window after consecutive lost claim responses', async () => {
    const issue = item('daily', { desktop: true });
    const fetcher = vi.fn(async url => {
      if (url.endsWith('/signals')) return ok({ items: [issue] });
      throw Error('claim response lost');
    });
    const a = makeClient({ fetcher });
    a.bind(); await idle();
    await a.client.refresh();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/claim'))).toHaveLength(2);
    expect(a.notices).toHaveLength(0);
  });

  it('does not consume a desktop claim without permission, and refreshes after a user grant', async () => {
    const fetcher = vi.fn(async url => url.endsWith('/signals')
      ? ok({ items: [item('week', { period: 'week', desktop: true })] }) : ok({ claimed: true }));
    const a = makeClient({ fetcher, permission: 'default' });
    a.bind();
    await idle();
    expect(a.browser.Notification.requestPermission).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/claim'))).toHaveLength(0);
    await a.client.requestPermission();
    await idle();
    expect(a.notices).toHaveLength(1);
    expect(a.notices[0].options.body).toBe('cosmos.signals.intelligenceReady');
  });

  it('dedups the visible major alert across polls and reloads, scoped to the account', async () => {
    const storage = new Map();
    const issue = item('unique', { alert: true });
    const fetcher = vi.fn().mockResolvedValue(ok({ items: [issue] }));
    const a = makeClient({ storage, fetcher, visibility: 'hidden' });
    a.bind();
    await idle();
    expect(a.announce).not.toHaveBeenCalled();
    a.browser.document.visibilityState = 'visible';
    a.browser.document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(a.announce).toHaveBeenCalledExactlyOnceWith(issue);
    a.client.dispose();
    const b = makeClient({ storage, fetcher });
    b.bind();
    await idle();
    expect(b.announce).not.toHaveBeenCalled();
    b.bind({ owner: 'bob', key: 'bob:2' });
    await idle();
    expect(b.announce).toHaveBeenCalledExactlyOnceWith(issue);
  });

  it('aborts old fetches, ignores late responses, and makes delivered notification callbacks inert on logout', async () => {
    const pendingClaim = deferred();
    const latePoll = deferred();
    const fresh = item('fresh', { desktop: true });
    const fetcher = vi.fn()
      .mockResolvedValueOnce(ok({ items: [item('stale', { desktop: true })] }))
      .mockReturnValueOnce(pendingClaim.promise)
      .mockResolvedValueOnce(ok({ items: [fresh] }))
      .mockResolvedValueOnce(ok({ claimed: true }))
      .mockReturnValueOnce(latePoll.promise);
    const a = makeClient({ fetcher });
    a.bind();
    await idle();
    a.bind({ owner: 'bob', key: 'bob:2' });
    expect(fetcher.mock.calls[1][1].signal.aborted).toBe(true);
    expect(a.publish).toHaveBeenLastCalledWith([]);
    pendingClaim.resolve(ok({ claimed: true }));
    await idle();
    expect(a.publish).toHaveBeenLastCalledWith([fresh]);
    expect(a.notices).toHaveLength(1);
    const click = a.notices[0].onclick;
    await vi.advanceTimersByTimeAsync(1_000);
    a.bind(null);
    expect(fetcher.mock.calls[4][1].signal.aborted).toBe(true);
    latePoll.resolve(ok({ items: [item('late', { alert: true })] }));
    click();
    await idle();
    expect(a.publish).toHaveBeenLastCalledWith([]);
    expect(a.announce).not.toHaveBeenCalled();
    expect(a.openIssue).not.toHaveBeenCalled();
    expect(a.notices[0].close).toHaveBeenCalledTimes(1);
  });

  it('replaces the snapshot after a remote read and prevents a racing local read from resurrecting an issue', async () => {
    const first = item('remote');
    const second = item('local');
    const lagging = deferred();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(ok({ items: [first, second] }))
      .mockResolvedValueOnce(ok({ items: [second] }))
      .mockReturnValueOnce(lagging.promise)
      .mockResolvedValueOnce(ok({ items: [] }));
    const a = makeClient({ fetcher });
    a.bind();
    await idle();
    await a.client.refresh();
    expect(a.publish).toHaveBeenLastCalledWith([second]);
    const laggingPoll = a.client.refresh();
    a.browser.dispatchEvent(new CustomEvent('cosmic-intelligence-read', { detail: { id: second.id } }));
    expect(a.publish).toHaveBeenLastCalledWith([]);
    a.publish.mockClear();
    lagging.resolve(ok({ items: [second] }));
    await laggingPoll;
    await idle();
    expect(a.publish.mock.calls).toEqual([[[]], [[]]]);
  });

  it('times out a hung poll without overlap and retries without clearing a good snapshot on a malformed reply', async () => {
    const issue = item('old');
    const fetcher = vi.fn()
      .mockResolvedValueOnce(ok({ items: [issue] }))
      .mockImplementationOnce((url, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }))
      .mockResolvedValueOnce(ok({ error: 'bad response' }))
      .mockResolvedValue(ok({ items: [] }));
    const a = makeClient({ fetcher });
    a.bind();
    await idle();
    const hung = a.client.refresh();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await hung;
    expect(fetcher.mock.calls[1][1].signal.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(a.publish).toHaveBeenLastCalledWith([issue]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(a.publish).toHaveBeenLastCalledWith([]);
  });

  it('preserves unread state on write failure and collapses repeated read writes on retry', async () => {
    const issue = item('dismiss');
    const read = deferred();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(ok({ items: [issue] }))
      .mockResolvedValueOnce({ ok: false })
      .mockReturnValueOnce(read.promise)
      .mockResolvedValueOnce(ok({ items: [] }));
    const a = makeClient({ fetcher });
    a.bind();
    await idle();
    expect(await a.client.markRead(issue.id)).toBe(false);
    expect(a.publish).toHaveBeenLastCalledWith([issue]);
    const firstRead = a.client.markRead(issue.id);
    expect(a.client.markRead(issue.id)).toBe(firstRead);
    read.resolve(ok({ ok: true }));
    expect(await firstRead).toBe(true);
    await idle();
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/read')).map(([, req]) => JSON.parse(req.body))).toEqual([{ id: issue.id }, { id: issue.id }]);
    expect(a.publish).toHaveBeenLastCalledWith([]);
  });
});

it('projects daily/weekly/monthly issues as unread signals with stable identity and attention priority', () => {
  const monthly = item('month', { period: 'month', createdAt: 3_000 });
  const daily = item('day', { createdAt: 2_000 });
  const weeklyAlert = item('week', { period: 'week', alert: true });
  const signals = buildCosmosSignalStream({
    intelligenceSignals: [monthly, daily, weeklyAlert, monthly],
    projectedAgents: [{ id: 'agent', sessions: [{ id: 'wait', status: 'waiting' }] }],
    t: key => key,
  });
  expect(signals.badgeCount).toBe(4);
  expect(signals.unreadCount).toBe(3);
  expect(Object.keys(signals.rawSignatures)).toEqual(['agent\u001fwait']);
  expect(signals.items.map(row => row.intelligenceId)).toEqual([undefined, 'week', 'month', 'day']);
  expect(signals.items[1]).toMatchObject({
    kind: 'unread', signalKey: 'intelligence:week', sessionTitle: 'cosmos.signals.intelligencePeriod.week',
    preview: 'cosmos.signals.intelligenceAlert', dismissible: true,
  });
});
