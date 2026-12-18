import { randomUUID } from 'node:crypto';
import { cosmicWebTransaction, getCosmicWebDb } from './cosmic-web-db.js';

const DAY_MS = 24 * 60 * 60_000;
const STALE_MS = 5 * 60_000;
const sql = text => getCosmicWebDb().prepare(text);
const thinColumns = 'id, date, period, headline, read, alert, created_at AS createdAt';
const thin = row => ({ ...row, read: !!row.read, alert: !!row.alert });
const updateStatuses = new Set(['stronger', 'weaker', 'confirmed', 'refuted']);

export function settings(userId) {
  const row = sql('SELECT settings_json FROM cw_intelligence_settings WHERE user_id=?').get(userId);
  return row ? JSON.parse(row.settings_json) : null;
}

export function saveSettings(userId, value) {
  sql(`INSERT INTO cw_intelligence_settings(user_id, settings_json) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET settings_json=excluded.settings_json`).run(userId, JSON.stringify(value));
}

export function subscribers() {
  return sql(`SELECT user_id FROM cw_intelligence_settings
    WHERE json_type(settings_json, '$.enabled')='true' ORDER BY user_id`).all().map(row => row.user_id);
}

export function issues(userId) {
  return sql(`SELECT ${thinColumns} FROM cw_intelligence_issues WHERE user_id=? AND state='ready'
    ORDER BY created_at DESC, id`).all(userId).map(thin);
}

export function issue(userId, id) {
  const row = sql(`SELECT ${thinColumns}, overview, result_json, events_json FROM cw_intelligence_issues
    WHERE user_id=? AND id=? AND state='ready'`).get(userId, id);
  if (!row) return null;
  const { overview, result_json, events_json, ...summary } = row;
  return { ...thin(summary), overview, ...JSON.parse(result_json), events: JSON.parse(events_json) };
}

export function history(userId, sinceMs, limit = 12) {
  return sql(`SELECT date, headline, overview FROM cw_intelligence_issues
    WHERE user_id=? AND period='day' AND state='ready' AND created_at>=?
    ORDER BY date DESC LIMIT ?`).all(userId, sinceMs, limit)
    .map(({ date, headline, overview }) => ({ date, headline, overview: overview.slice(0, 400) }));
}

export function lookup(userId, date, period) {
  const row = sql(`SELECT id, state, started_at AS startedAt FROM cw_intelligence_issues
    WHERE user_id=? AND date=? AND period=?`).get(userId, date, period);
  return row ? { ...row } : null;
}

export function reserve(userId, date, period, now, retry = false) {
  const id = randomUUID();
  const { changes } = sql(`INSERT INTO cw_intelligence_issues(id, user_id, date, period, state, started_at)
    VALUES (?, ?, ?, ?, 'running', ?) ON CONFLICT(user_id, date, period) DO UPDATE SET
      id=excluded.id, state='running', started_at=excluded.started_at
    WHERE ?=1 AND (cw_intelligence_issues.state='failed' OR
      (cw_intelligence_issues.state='running' AND cw_intelligence_issues.started_at<?))`)
    .run(id, userId, date, period, now, Number(retry === true), now - STALE_MS);
  return changes ? id : null;
}

export function fail(userId, id) {
  return !!sql(`UPDATE cw_intelligence_issues SET state='failed'
    WHERE user_id=? AND id=? AND state='running'`).run(userId, id).changes;
}

function applyWatchUpdates(userId, id, date, updates, events, now) {
  const eventTimes = new Map(events.map(event => [event.id, event.publishedAt]));
  const find = sql(`SELECT status, evidence_at FROM cw_intelligence_watches
    WHERE user_id=? AND id=? AND status IN ('watching', 'stronger', 'weaker') AND last_date<? AND expires_at>?`);
  const advance = sql(`UPDATE cw_intelligence_watches SET status=?, evidence_at=?, last_date=? WHERE user_id=? AND id=?`);
  const append = sql(`INSERT INTO cw_intelligence_watch_updates(user_id, watch_id, date, issue_id, status, reason, event_ids_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const applied = [];
  let significant = false;
  for (const { watchId, status, reason, eventIds } of updates) {
    if (!updateStatuses.has(status) || !eventIds.every(eventId => eventTimes.has(eventId))) continue;
    const watch = find.get(userId, watchId, date, now);
    if (!watch) continue;
    const evidenceAt = Math.max(...eventIds.map(eventId => eventTimes.get(eventId)));
    if (!(evidenceAt > watch.evidence_at)) continue;
    append.run(userId, watchId, date, id, status, reason, JSON.stringify(eventIds));
    advance.run(status, evidenceAt, date, userId, watchId);
    applied.push({ watchId, status, reason, eventIds });
    if (status !== watch.status) significant = true;
  }
  return { significant, applied };
}

// The caller supplies the independently validated result and its public evidence snapshot.
export function publish(userId, id, result, events, now, { notify = true, desktop = false, alerts = true } = {}) {
  return cosmicWebTransaction(() => {
    const slot = sql(`SELECT date, period FROM cw_intelligence_issues
      WHERE user_id=? AND id=? AND state='running'`).get(userId, id);
    if (!slot) return null;
    const { headline, overview, highlights, insights, outlooks, updates, reviewed } = result;
    const { significant, applied } = slot.period === 'day' && reviewed && updates.length > 0
      ? applyWatchUpdates(userId, id, slot.date, updates, events, now) : { significant: false, applied: [] };
    sql(`UPDATE cw_intelligence_issues SET state='ready', created_at=?, headline=?, overview=?, result_json=?,
      events_json=?, notify=?, desktop=?, alert=? WHERE user_id=? AND id=? AND state='running'`)
      .run(now, headline, overview, JSON.stringify({ highlights, insights, outlooks, updates: applied, reviewed }),
        JSON.stringify(events), Number(!!notify), Number(!!desktop), Number(!!(alerts && significant)), userId, id);
    return issue(userId, id);
  });
}

/** Scope analysis to the original issue creation time, even after its archive expires. */
export function watchInputs(userId, now, date, contextSince) {
  return sql(`SELECT id, date, outlook_json, expires_at FROM cw_intelligence_watches
    WHERE user_id=? AND last_date<? AND expires_at>? AND status IN ('watching','stronger','weaker')
    ORDER BY watched_at DESC, id LIMIT 12`).all(userId, date, now).flatMap(row => {
    const { claim, horizonDays, support, counter } = JSON.parse(row.outlook_json);
    if (row.expires_at - horizonDays * DAY_MS < contextSince) return [];
    return [{ id: row.id, date: row.date, claim, horizonDays, support, counter }];
  });
}

export function watches(userId, now) {
  return sql(`SELECT w.id, w.date, w.issue_id AS issueId, w.outlook_index AS "index", w.outlook_json,
    CASE WHEN w.expires_at<=? AND w.status IN ('watching', 'stronger', 'weaker') THEN 'expired' ELSE w.status END AS status,
    (SELECT json_group_array(json_object('date', u.date, 'issueId', u.issue_id, 'status', u.status,
      'reason', u.reason, 'eventIds', json(u.event_ids_json)) ORDER BY u.date DESC)
      FROM cw_intelligence_watch_updates u WHERE u.user_id=w.user_id AND u.watch_id=w.id) AS updates_json
    FROM cw_intelligence_watches w WHERE w.user_id=? ORDER BY w.watched_at DESC, w.id`).all(now, userId)
    .map(({ outlook_json, updates_json, ...watch }) => ({ ...JSON.parse(outlook_json), ...watch, updates: JSON.parse(updates_json) }));
}

export function watch(userId, issueId, index, now) {
  if (!Number.isInteger(index) || index < 0) return false;
  return cosmicWebTransaction(() => {
    if (sql(`SELECT 1 FROM cw_intelligence_watches WHERE user_id=? AND issue_id=? AND outlook_index=?`)
      .get(userId, issueId, index)) return true;
    const source = issue(userId, issueId);
    const outlook = source?.outlooks[index];
    if (!outlook) return false;
    const { count } = sql('SELECT count(*) AS count FROM cw_intelligence_watches WHERE user_id=?').get(userId);
    if (count >= 12) return false;
    const cited = new Set(outlook.eventIds);
    const evidenceAt = Math.max(0, ...source.events.filter(event => cited.has(event.id)).map(event => event.publishedAt));
    sql(`INSERT INTO cw_intelligence_watches(id, user_id, date, issue_id, outlook_index, outlook_json,
      watched_at, expires_at, evidence_at, last_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), userId, source.date, issueId, index, JSON.stringify(outlook), now,
        source.createdAt + outlook.horizonDays * DAY_MS, evidenceAt, source.date);
    return true;
  });
}

export function unwatch(userId, id) {
  return !!sql('DELETE FROM cw_intelligence_watches WHERE user_id=? AND id=?').run(userId, id).changes;
}

export function read(userId, id) {
  return !!sql(`UPDATE cw_intelligence_issues SET read=1 WHERE user_id=? AND id=? AND state='ready'`).run(userId, id).changes;
}

export function signals(userId) {
  return sql(`SELECT id, date, period, alert, created_at AS createdAt, (desktop=1 AND claimed=0) AS desktop
    FROM cw_intelligence_issues WHERE user_id=? AND state='ready' AND read=0 AND notify=1
    ORDER BY created_at DESC, id LIMIT 10`).all(userId)
    .map(row => ({ ...row, alert: !!row.alert, desktop: !!row.desktop }));
}

// Replaying a lost response must not extend the lease. Once it expires, the
// previous holder yields two polling intervals to other devices. Enforce this
// in SQLite even if that client never receives a response to back off on.
export function claim(userId, id, token, now) {
  const row = sql(`UPDATE cw_intelligence_issues SET lease_token=$token,
      lease_until=CASE WHEN lease_until>$now THEN lease_until ELSE $now+120000 END
    WHERE user_id=$user AND id=$id AND state='ready' AND read=0 AND notify=1 AND desktop=1 AND claimed=0
      AND created_at>$cutoff AND (
        (lease_token=$token AND lease_until>$now+10000) OR
        (lease_until<=$now AND (lease_token IS NOT $token OR lease_until<=$now-120000))
      ) RETURNING lease_until`).get({ token, now, user: userId, id, cutoff: now - DAY_MS });
  return row ? row.lease_until - now : 0;
}

export function delivered(userId, id, token) {
  return !!sql(`UPDATE cw_intelligence_issues SET claimed=1
    WHERE user_id=? AND id=? AND state='ready' AND lease_token=?`).run(userId, id, token).changes;
}

export function prune(now) {
  return cosmicWebTransaction(() => {
    // Keep the failed slot so scheduling cannot implicitly retry an abandoned run.
    sql(`UPDATE cw_intelligence_issues SET state='failed' WHERE state='running' AND started_at<?`).run(now - STALE_MS);
    sql(`DELETE FROM cw_intelligence_issues AS i WHERE coalesce(i.created_at, i.started_at) < ? - ? * coalesce((
      SELECT CASE json_extract(s.settings_json, '$.retentionDays') WHEN 30 THEN 30 WHEN 60 THEN 60 ELSE 90 END
      FROM cw_intelligence_settings s WHERE s.user_id=i.user_id), 90)`).run(now, DAY_MS);
  });
}
