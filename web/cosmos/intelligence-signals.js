const API = '/api/cosmic-web/intelligence';
const READ_EVENT = 'cosmic-intelligence-read';
const POLL_MS = 60_000;
const REQUEST_MS = 10_000;
const PERIODS = new Set(['day', 'week', 'month']);

function parseSignals(items) {
  if (!Array.isArray(items)) return null;
  const byId = new Map();
  for (const item of items.slice(0, 10)) {
    if (typeof item?.id !== 'string' || !item.id || !PERIODS.has(item.period)
      || !Number.isFinite(item.createdAt)) continue;
    if (byId.has(item.id)) continue;
    const { id, period, date, createdAt } = item;
    byId.set(id, { id, period, date, createdAt, alert: item.alert === true, desktop: item.desktop === true });
  }
  return [...byId.values()];
}

/** Root-owned lifecycle for the online signal snapshot, read actions and notifications. */
export function createIntelligenceSignals({
  identity, publish, announce, openIssue, t,
  browser = window,
  fetcher = (...args) => browser.fetch(...args),
  canAnnounce = () => true,
  pollMs = POLL_MS,
}) {
  let active = null;
  const isCurrent = session => !!session && active === session && session.key === identity()?.key;
  const isOnline = () => browser.navigator.onLine !== false;
  const isUnread = (session, id) => session.items.some(item => item.id === id);
  const canNotify = () => browser.Notification?.permission === 'granted' && canAnnounce();

  function closeDesktop(session, id) {
    const notice = session.desktop.get(id);
    if (!notice) return;
    session.desktop.delete(id);
    notice.onclick = null;
    notice.onclose = null;
    notice.close();
  }

  function publishSnapshot(session, items) {
    session.items = items;
    for (const id of session.desktop.keys()) {
      if (!isUnread(session, id)) closeDesktop(session, id);
    }
    publish(items);
  }

  async function request(session, path, id) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const lifecycle = session.controller.signal;
    if (lifecycle.aborted) return null;
    lifecycle.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(), REQUEST_MS);
    try {
      const init = { signal: controller.signal, cache: 'no-store' };
      if (id !== undefined) Object.assign(init, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
      });
      const response = await fetcher(`${API}${path}`, init);
      return response.ok ? await response.json() : null;
    } catch {
      // Connection loss, logout, or a temporarily unavailable endpoint: retry on a later poll.
      return null;
    } finally {
      clearTimeout(timer);
      lifecycle.removeEventListener('abort', abort);
    }
  }

  function announceMajor(session) {
    if (!canAnnounce() || browser.document.visibilityState === 'hidden') return;
    const key = `yeaft:cosmic-intelligence-alerts:${session.owner}`;
    const announceUnseen = () => {
      if (!isCurrent(session) || !canAnnounce() || browser.document.visibilityState === 'hidden') return;
      try {
        const seen = JSON.parse(browser.localStorage.getItem(key) || '[]');
        if (Array.isArray(seen)) for (const id of seen) session.alerted.add(id);
      } catch { /* In-memory dedup still works if storage is unavailable. */ }
      const unseen = session.items.filter(item => item.alert && !session.alerted.has(item.id));
      if (!unseen.length) return;
      for (const item of unseen) session.alerted.add(item.id);
      try {
        browser.localStorage.setItem(key, JSON.stringify([...session.alerted].slice(-128)));
      } catch { /* The in-app alert does not depend on persistent storage. */ }
      announce(unseen[0]);
    };
    // Where available, serialize the read/record across tabs so only one shows the alert.
    if (browser.navigator.locks?.request) {
      void browser.navigator.locks.request(key, announceUnseen).catch(() => {});
    } else announceUnseen();
  }

  async function claimDesktop(session, item) {
    if (session.claimed.has(item.id) || !isCurrent(session) || !canNotify()) return;
    const result = await request(session, '/claim', item.id);
    if (!isCurrent(session) || typeof result?.claimed !== 'boolean') return;
    session.claimed.add(item.id);
    if (!result.claimed || !isUnread(session, item.id) || !canNotify()) return;
    try {
      const notice = new browser.Notification(t('cosmos.signals.intelligenceTitle'), {
        body: t(item.alert ? 'cosmos.signals.intelligenceAlert' : 'cosmos.signals.intelligenceReady'),
      });
      session.desktop.set(item.id, notice);
      notice.onclose = () => session.desktop.delete(item.id);
      notice.onclick = () => {
        if (!isCurrent(session) || !canAnnounce() || session.desktop.get(item.id) !== notice) return;
        browser.focus();
        closeDesktop(session, item.id);
        openIssue(item.id);
      };
    } catch { /* Browser/platform may not support creating window notifications. */ }
  }

  async function refresh() {
    const session = active;
    if (!isCurrent(session) || !isOnline()) return;
    if (session.poll) {
      session.poll.again = true;
      return;
    }
    const poll = { read: new Set(), again: false };
    session.poll = poll;
    try {
      const result = await request(session, '/signals');
      if (!isCurrent(session)) return;
      const items = parseSignals(result?.items);
      if (!items) return;
      publishSnapshot(session, items.filter(item => !poll.read.has(item.id)));
      announceMajor(session);
      await Promise.all(session.items.filter(item => item.desktop).map(item => claimDesktop(session, item)));
    } finally {
      session.poll = null;
      if (poll.again && isCurrent(session)) void refresh();
    }
  }

  function onRead(event) {
    const session = active;
    const id = event.detail?.id;
    if (!id || !isCurrent(session)) return;
    session.poll?.read.add(id);
    if (isUnread(session, id)) publishSnapshot(session, session.items.filter(item => item.id !== id));
    // Refill the capped list without waiting a whole polling period.
    void refresh();
  }

  function markRead(id) {
    const session = active;
    if (!isCurrent(session)) return Promise.resolve(null);
    if (!isUnread(session, id)) return Promise.resolve(true);
    if (!isOnline()) return Promise.resolve(false);
    if (!session.reads.has(id)) {
      const pending = (async () => {
        try {
          const result = await request(session, '/read', id);
          if (!isCurrent(session)) return null;
          if (result?.ok !== true) return false;
          browser.dispatchEvent(new CustomEvent(READ_EVENT, { detail: { id } }));
          return true;
        } finally {
          session.reads.delete(id);
        }
      })();
      session.reads.set(id, pending);
    }
    return session.reads.get(id);
  }

  async function requestPermission() {
    const session = active;
    if (!isCurrent(session) || browser.Notification?.permission !== 'default') return;
    try {
      const permission = await browser.Notification.requestPermission();
      if (permission === 'granted' && isCurrent(session)) void refresh();
    } catch { /* Permission is optional and only requested by a user gesture. */ }
  }

  function bindIdentity() {
    const next = identity();
    if (next?.key === active?.key) return;
    if (active) {
      active.controller.abort();
      for (const id of active.desktop.keys()) closeDesktop(active, id);
    }
    active = next ? {
      ...next, controller: new AbortController(), items: [], reads: new Map(),
      desktop: new Map(), claimed: new Set(), alerted: new Set(), poll: null,
    } : null;
    publish([]);
    // Auth may update owner, generation and authenticated state in one synchronous action.
    const bound = active;
    queueMicrotask(() => { if (isCurrent(bound)) void refresh(); });
  }

  function onVisibility() {
    if (browser.document.visibilityState !== 'hidden') void refresh();
  }
  browser.addEventListener('online', refresh);
  browser.addEventListener(READ_EVENT, onRead);
  browser.document.addEventListener('visibilitychange', onVisibility);
  const interval = setInterval(refresh, pollMs);

  function dispose() {
    clearInterval(interval);
    browser.removeEventListener('online', refresh);
    browser.removeEventListener(READ_EVENT, onRead);
    browser.document.removeEventListener('visibilitychange', onVisibility);
    if (active) {
      active.controller.abort();
      for (const id of active.desktop.keys()) closeDesktop(active, id);
    }
    active = null;
    publish([]);
  }

  return { bindIdentity, dispose, markRead, refresh, requestPermission };
}
