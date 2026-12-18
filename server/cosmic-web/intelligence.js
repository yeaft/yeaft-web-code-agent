import { cosmicWebTransaction } from '../db/cosmic-web-db.js';
import * as db from '../db/cosmic-intelligence-db.js';
import { yeaftProjectDb } from '../db/yeaft-project-db.js';
import { listCapableAgentsForUser } from './ai-bridge.js';
import { DAY, WINDOWS, selectEvents, validIntelligence } from './intelligence-evidence.js';

const defaults = Object.freeze({ revision: 0, enabled: false, time: '08:00', timeZone: '', agentId: '', focus: '',
  projectId: '', projectSummary: '', language: 'zh-CN', weekly: false, monthly: false,
  notify: true, desktop: false, alerts: true, retentionDays: 90 });
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const bad = () => fail(400, 'Invalid intelligence options');
const object = value => value && Object.getPrototypeOf(value) === Object.prototype;
const missing = () => fail(404, 'Issue not found');
const settingsFor = user => {
  const { contextSince = 0, ...saved } = db.settings(user) || {};
  return { settings: { ...defaults, ...saved }, contextSince };
};
// Never route a personal report to a shared unowned (admin-only) Agent.
const agentsFor = user => listCapableAgentsForUser(user, 'user', 'intelligence').map(({ id, name }) => ({ id, name }));
const projectsFor = user => yeaftProjectDb.list(user).map(({ id, name }) => ({ id, name: name.slice(0, 120), summary: '' }));
function projectFor(user, settings) {
  if (!settings.projectId) return undefined;
  const project = projectsFor(user).find(p => p.id === settings.projectId);
  if (!project) fail(403, 'Project no longer available');
  return { name: project.name, summary: settings.projectSummary };
}

/** Wall clock compares HH:mm rather than adding 24 hours (DST gaps and folds). */
export function localClock(now, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const { year, month, day, hour, minute } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return { date: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
}

function checkLease(body) {
  if (typeof body?.id !== 'string' || typeof body.token !== 'string' || !/^[a-f0-9-]{32,36}$/i.test(body.token)) bad();
}

function normalize(user, raw, current) {
  if (!object(raw) || Object.keys(raw).some(k => !Object.hasOwn(defaults, k))) bad();
  const s = { ...defaults, ...raw };
  if (s.revision !== current.revision) fail(409, 'Intelligence settings changed; reload before saving');
  s.revision++;
  for (const [k, def] of Object.entries(defaults)) if (typeof s[k] !== typeof def) bad();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time) || s.timeZone.length > 100 || (s.enabled && (!s.timeZone || !s.agentId))
    || s.agentId.length > 128 || s.projectId.length > 128 || s.focus.length > 600 || s.projectSummary.length > 800
    || !['en', 'zh-CN'].includes(s.language) || ![30, 60, 90].includes(s.retentionDays)) bad();
  try { localClock(Date.now(), s.timeZone); } catch { bad(); }
  if (!s.projectId) s.projectSummary = '';
  if (s.agentId && s.agentId !== current.agentId && !agentsFor(user).some(a => a.id === s.agentId)) fail(403, 'Select an online intelligence Agent');
  if (s.projectId) projectFor(user, s);
  return s;
}

function priorEvidence(user, time, contextSince, date, period, prefs) {
  const since = Math.max(time - 30 * DAY, contextSince);
  const rows = db.history(user, since, 31).filter(i => i.date < date);
  // Retain both recent changes and the older baseline even with daily delivery.
  const history = rows.length <= 12 ? rows : [...rows.slice(0, 7), ...Array.from({ length: 5 }, (_, i) => rows[7 + Math.round((rows.length - 8) * i / 4)])];
  const archived = [];
  if (period === 'month') {
    // Feed retention is only 14 days. Recover cited public snapshots for older days.
    const enabled = new Set([...prefs.enabledDomainIds, ...prefs.customDomains.filter(d => d.enabled).map(d => d.id)]);
    for (const row of db.issues(user)) {
      if (row.period !== 'day' || row.createdAt < since || row.date >= date) continue;
      for (const e of db.issue(user, row.id)?.events || []) {
        if (enabled.has(e.domain) && !prefs.muteKeywords.some(k => `${e.title} ${e.summary}`.toLowerCase().includes(k.toLowerCase()))) archived.push(e);
      }
    }
  }
  // Do not continue disclosing previous Project/Agent context after a change of consent.
  const watches = period !== 'day' ? [] : db.watchInputs(user, time, date, contextSince);
  return { history, archived, watches };
}

/** One durable reservation before any provider I/O. Disconnecting a tab never
 * submits a second paid request. Ambiguous failures require a deliberate retry. */
export function createIntelligence({ now, active, preferences, clusters, requestAi, signal }) {
  const emptyUntil = new Map();
  const emptyKey = (user, period) => JSON.stringify([user, period]);
  let timer, lastPrune = -Infinity;
  const running = new Set();
  const check = user => {
    if (signal().aborted) fail(503, 'Cosmic Web is stopping');
    if (!active(user)) fail(403, 'User is no longer active');
  };
  function overview(user) {
    check(user);
    const { settings } = settingsFor(user);
    const time = now(), today = localClock(time, settings.timeZone).date;
    const agents = agentsFor(user);
    const offline = settings.agentId && !agents.some(a => a.id === settings.agentId);
    const states = {};
    for (const period of Object.keys(WINDOWS)) {
      const row = db.lookup(user, today, period);
      states[period] = row?.state === 'running' && row.startedAt + 300_000 < time ? 'failed' : row?.state
        || (offline ? 'offline' : emptyUntil.get(emptyKey(user, period)) > time ? 'empty' : 'idle');
    }
    return { settings, agents, projects: projectsFor(user), issues: db.issues(user), watches: db.watches(user, time), today, states, state: states.day };
  }
  function save(user, raw) {
    check(user);
    cosmicWebTransaction(() => {
      const { settings: current, contextSince } = settingsFor(user);
      const settings = normalize(user, raw, current);
      if (!settings.notify) settings.desktop = false;
      const changed = ['agentId', 'projectId', 'projectSummary', 'focus'].some(k => settings[k] !== current[k]);
      const boundary = changed ? Math.max(now(), contextSince + 1, (db.issues(user)[0]?.createdAt ?? 0) + 1) : contextSince;
      db.saveSettings(user, { ...settings, contextSince: boundary });
    });
    for (const period of Object.keys(WINDOWS)) emptyUntil.delete(emptyKey(user, period));
    return overview(user);
  }
  async function generate(user, body, automatic = false) {
    check(user);
    if (!object(body) || typeof body.period !== 'string' || !Object.hasOwn(WINDOWS, body.period)
      || ![true, false, undefined].includes(body.retry) || Object.keys(body).some(k => !['period', 'retry'].includes(k))) bad();
    const { period } = body;
    const time = now(), { settings: s, contextSince } = settingsFor(user);
    const { date } = localClock(time, s.timeZone);
    const existing = db.lookup(user, date, period);
    if (existing?.state === 'ready') return db.issue(user, existing.id);
    if (existing && !body.retry) fail(409, 'Issue already attempted');
    if (!s.agentId || !agentsFor(user).some(a => a.id === s.agentId)) fail(409, 'Selected intelligence Agent offline');
    const project = projectFor(user, s);
    const prefs = preferences(user);
    const { history, archived, watches } = priorEvidence(user, time, contextSince, date, period, prefs);
    const events = selectEvents(clusters(user), archived, period, time, s.focus);
    if (!events.length) {
      emptyUntil.set(emptyKey(user, period), time + 300_000);
      fail(409, 'No recent public news in your subscriptions');
    }
    const payload = { date, period, focus: s.focus, ...(project && { project }), events, history, watches };
    const id = db.reserve(user, date, period, time, body.retry === true);
    if (!id) fail(409, 'Issue already attempted');
    const shutdown = signal();
    try {
      const result = await requestAi({ userId: user, userRole: 'user', agentId: s.agentId, mode: 'intelligence',
        language: s.language, perspective: prefs.defaultPerspective, payload, signal: shutdown });
      if (shutdown.aborted) fail(503, 'Cosmic Web stopped');
      check(user);
      const latest = settingsFor(user);
      if (latest.contextSince !== contextSince || latest.settings.agentId !== s.agentId || (automatic && !latest.settings.enabled)) fail(409, 'Subscription changed');
      projectFor(user, s);
      if (!validIntelligence(result, payload)) fail(502, 'Invalid intelligence evidence');
      const cited = new Set([...result.highlights, ...result.insights, ...result.outlooks, ...result.updates].flatMap(item => item.eventIds));
      const saved = db.publish(user, id, result, events.filter(e => cited.has(e.id)), now(), latest.settings);
      if (!saved) fail(409, 'Issue superseded');
      return saved;
    } catch (error) {
      if (!shutdown.aborted) db.fail(user, id);
      throw error;
    }
  }
  function tick() {
    if (signal().aborted) return;
    const time = now();
    if (time - lastPrune >= 3_600_000) {
      db.prune(time);
      for (const [user, until] of emptyUntil) if (until <= time) emptyUntil.delete(user);
      lastPrune = time;
    }
    for (const user of db.subscribers()) {
      if (running.size >= 4) break;
      if (running.has(user) || !active(user)) continue;
      const { settings: s } = settingsFor(user);
      const clock = localClock(time, s.timeZone);
      if (clock.time < s.time || !agentsFor(user).some(a => a.id === s.agentId)) continue;
      const periods = ['day'];
      if (s.weekly && new Date(clock.date).getUTCDay() === 1) periods.push('week');
      if (s.monthly && clock.date.endsWith('-01')) periods.push('month');
      const period = periods.find(p => !(emptyUntil.get(emptyKey(user, p)) > time) && !db.lookup(user, clock.date, p));
      if (!period) continue;
      running.add(user);
      void generate(user, { period }, true).catch(error => {
        if (error.status === 403) emptyUntil.set(emptyKey(user, period), time + 300_000);
        if (error.status !== 409 && error.status !== 503) console.warn('[CosmicWeb] Intelligence not published:', error.status || 'error');
      }).finally(() => running.delete(user));
    }
  }
  return {
    overview, save, generate, tick,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        try { tick(); } catch { console.error('[CosmicWeb] Intelligence scheduling failed'); }
      }, 30_000);
      timer.unref();
    },
    stop() { clearInterval(timer); timer = undefined; emptyUntil.clear(); },
    issue(user, id) { check(user); return db.issue(user, id) || missing(); },
    watch(user, body) {
      check(user);
      if (typeof body?.issueId !== 'string' || !Number.isInteger(body.index) || body.index < 0 || body.index > 2) bad();
      if (!db.watch(user, body.issueId, body.index, now())) fail(409, 'Outlook unavailable or watch limit reached');
      return overview(user);
    },
    unwatch(user, id) { check(user); db.unwatch(user, id); return overview(user); },
    read(user, id) { check(user); if (typeof id !== 'string' || !db.read(user, id)) missing(); return { ok: true }; },
    signals(user) {
      check(user);
      const { settings } = settingsFor(user);
      return { items: settings.notify ? db.signals(user).map(i => ({ ...i,
        alert: i.alert && settings.alerts, desktop: i.desktop && settings.desktop && now() - i.createdAt < DAY })) : [] };
    },
    claim(user, body) {
      check(user);
      checkLease(body);
      const leaseMs = settingsFor(user).settings.desktop ? db.claim(user, body.id, body.token, now()) : 0;
      return { claimed: leaseMs > 0, leaseMs };
    },
    delivered(user, body) {
      check(user);
      checkLease(body);
      return { delivered: db.delivered(user, body.id, body.token) };
    },
  };
}
