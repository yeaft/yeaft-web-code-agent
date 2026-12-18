import { extractTokens } from './clusterer.js';

export const DAY = 86_400_000;
export const WINDOWS = Object.freeze({ day: 1, week: 7, month: 30 });
const clean = (v, max) => String(v ?? '').trim().slice(0, max);

/** Only public, subscribed clusters from the owner's filtered feed enter the snapshot.
 * Retain a rotating sample of small domains, low-volume reports and older days. */
export function selectEvents(clusters, archived, period, now, focus) {
  const since = now - WINDOWS[period] * DAY;
  const candidates = new Map();
  const terms = new Set(extractTokens(focus));
  function add(event, watched = false, heat = 0) {
    if (!event.title || !event.source || event.publishedAt < since || event.publishedAt > now || candidates.has(event.id)) return;
    const relevance = terms.size && extractTokens(event.title).filter(t => terms.has(t)).length;
    candidates.set(event.id, { event, watched, heat, relevance });
  }
  for (const c of clusters) {
    if (c.isPrivateSource || c.muted || c.publishedAt < since) continue;
    add({ id: c.id, title: clean(c.headline, 300), summary: clean(c.summaryExcerpt, 480),
      source: clean(c.sourceNames[0], 120), sourceCount: c.sourceNames.length,
      publishedAt: c.publishedAt, domain: clean(c.domainId, 120) }, c.watchHit, c.heatScore);
  }
  for (const event of archived) add(event);
  const ranked = [...candidates.values()].sort((a, b) => Number(b.watched) - Number(a.watched)
    || b.relevance - a.relevance || b.heat - a.heat || b.event.publishedAt - a.event.publishedAt
    || a.event.id.localeCompare(b.event.id));
  const chosen = new Map();
  const include = e => { if (chosen.size < 48) chosen.set(e.id, e); };
  const domains = new Set(), days = new Set();
  for (const { event } of ranked.slice(0, 8)) include(event);
  for (const { event } of ranked) {
    if (!domains.has(event.domain) && domains.size < 12) {
      domains.add(event.domain);
      include(event);
    }
  }
  if (period !== 'day') {
    // Sample the whole window, not just the hottest first 24 hours.
    for (const { event } of ranked) {
      const bucket = Math.floor((now - event.publishedAt) * 18 / (now - since));
      if (!days.has(bucket)) { days.add(bucket); include(event); }
    }
  }
  const quiet = ranked.filter(c => c.event.sourceCount === 1).sort((a, b) => b.event.publishedAt - a.event.publishedAt);
  for (const { event } of quiet.slice(0, 8)) include(event);
  for (const { event } of ranked) include(event);
  return [...chosen.values()];
}

const record = (obj, keys) => !!obj && Object.getPrototypeOf(obj) === Object.prototype
  && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
const text = (value, max) => typeof value === 'string' && value.length <= max && !!value.trim()
  && !/(?:\w+:\/\/|www\.|mailto:|<\/?[a-z][^>]*>|\]\(|[\u0000-\u0008\u000b\u000c\u000e-\u001f])/i.test(value);
const list = (v, min, max, check) => Array.isArray(v) && v.length >= min && v.length <= max && v.every(check);
const statuses = new Set(['stronger', 'weaker', 'confirmed', 'refuted']);

/** The bridge checks shape; publication also checks the exact server-owned input snapshot. */
export function validIntelligence(result, payload) {
  const events = payload && new Set(payload.events.map(e => e.id));
  const watches = payload && new Set(payload.watches.map(w => w.id));
  const ids = (a, min = 1) => list(a, min, 5, id => text(id, 160) && (!events || events.has(id))) && new Set(a).size === a.length;
  return record(result, ['headline', 'overview', 'highlights', 'insights', 'outlooks', 'updates', 'reviewed'])
    && text(result.headline, 200) && text(result.overview, 1200) && typeof result.reviewed === 'boolean'
    && list(result.highlights, 1, 10, h => record(h, ['text', 'eventIds']) && text(h.text, 500) && ids(h.eventIds))
    && list(result.insights, 0, 3, i => record(i, ['title', 'analysis', 'alternative', 'impact', 'eventIds'])
      && text(i.title, 200) && text(i.analysis, 900) && text(i.alternative, 500) && text(i.impact, 500) && ids(i.eventIds, 2))
    && list(result.outlooks, 0, 3, o => record(o, ['claim', 'horizonDays', 'reason', 'support', 'counter', 'eventIds'])
      && text(o.claim, 400) && Number.isInteger(o.horizonDays) && o.horizonDays >= 1 && o.horizonDays <= 90
      && text(o.reason, 500) && text(o.support, 400) && text(o.counter, 400) && ids(o.eventIds))
    && list(result.updates, 0, 12, u => record(u, ['watchId', 'status', 'reason', 'eventIds']) && text(u.watchId, 160)
      && (!watches || watches.has(u.watchId)) && statuses.has(u.status) && text(u.reason, 500) && ids(u.eventIds))
    && new Set(result.updates.map(u => u.watchId)).size === result.updates.length
    && (result.reviewed || !(result.updates.length || result.insights.length || result.outlooks.length));
}
