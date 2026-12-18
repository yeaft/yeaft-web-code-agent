import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import { agents } from '../../server/context.js';
import * as db from '../../server/db/cosmic-web-db.js';
import * as archive from '../../server/db/cosmic-intelligence-db.js';
import { yeaftProjectDb } from '../../server/db/yeaft-project-db.js';
import { userDb } from '../../server/db/user-db.js';
import { registerCosmicWebRoutes } from '../../server/routes/cosmic-web-routes.js';
import { createCosmicWebService, ingestCosmicWebItems } from '../../server/cosmic-web/service.js';
import { localClock } from '../../server/cosmic-web/intelligence.js';
import { selectEvents, validIntelligence, DAY } from '../../server/cosmic-web/intelligence-evidence.js';
import { handleCosmicWebAiResponse, requestCosmicWebAi } from '../../server/cosmic-web/ai-bridge.js';

vi.hoisted(() => { delete process.env.SERVER_DATA_DIR; process.env.TEST_DB_PATH = ':memory:'; });
vi.mock('../../server/config.js', async original => {
  const { CONFIG } = await original();
  return { CONFIG: { ...CONFIG, skipAuth: false } };
});
const base = '/api/cosmic-web/intelligence';
const Monday = Date.parse('2027-02-01T00:00:00Z');
const settings = { enabled: true, agentId: 'home', timeZone: 'Asia/Shanghai', time: '08:00', desktop: true, focus: 'chips' };
let time, user, other, service, intel, app, requestAi;
const result = ({ events, watches }) => {
  const eventIds = events.map(e => e.id).slice(0, 2);
  return { headline: 'Capacity', overview: 'New demand', reviewed: true,
    highlights: [{ text: 'Rising', eventIds }],
    insights: [{ title: 'Compute', analysis: 'Higher use', alternative: 'Prior orders', impact: 'Latency', eventIds }],
    outlooks: [{ claim: 'Prices fall', horizonDays: 60, reason: 'Supply', support: 'Discounts', counter: 'Shortage', eventIds }],
    updates: watches.map(w => ({ watchId: w.id, status: 'weaker', reason: 'Production constraints', eventIds })) };
};
function ingest(at, prefix = '', ownerUserId = null) {
  ingestCosmicWebItems({ id: prefix + 'news', name: 'Reporter', domainId: 'ai', kind: 'rss', url: 'https://example.org/feed', ownerUserId },
    ['Cloud demand expands', 'Chips shortage'].map((title, index) => ({ title: prefix + title, url: `https://example.org/${prefix}${index}`,
      publishedAt: at - index - 100, summaryExcerpt: prefix + 'facts' })), at);
}
function start(request = requestAi) {
  service = createCosmicWebService({ now: () => time, requestAi: request });
  intel = service.intelligence;
  app = express();
  app.use(express.json());
  registerCosmicWebRoutes(app, { cosmicWeb: service, requireSessionAuth(req, _res, next) { req.user = { username: req.get('who') || user.username }; next(); } });
}
const settle = () => new Promise(resolve => setImmediate(resolve));
beforeEach(() => {
  db.resetCosmicWebDbForTest();
  user = userDb.createFull(crypto.randomUUID(), 'test');
  other = userDb.createFull(crypto.randomUUID(), 'test');
  time = Monday;
  agents.set('home', { ownerId: user.id, capabilities: ['cosmic_web_intelligence', 'cosmic_web_cancel'], ws: { readyState: 1 }, encryptOutbound: false });
  requestAi = vi.fn(async ({ payload }) => result(payload));
  start();
});
afterEach(() => { service.stopScheduler(); agents.clear(); db.closeCosmicWebDb(); });

describe('Personal intelligence', () => {
  it('rejects stale drafts after another device revokes scheduling and Project consent', async () => {
    ingest(time);
    const project = yeaftProjectDb.create(user.id, 'Studio');
    const stale = intel.save(user.id, { ...settings, projectId: project.id, projectSummary: 'Private scope' }).settings;
    intel.save(user.id, { ...stale, enabled: false, projectId: '' });
    await supertest(app).put(`${base}/settings`).send({ ...stale, desktop: false }).expect(409);
    intel.tick(); await settle();
    expect(requestAi).not.toHaveBeenCalled();
    expect(intel.overview(user.id).settings).toMatchObject({ enabled: false, projectId: '', projectSummary: '' });
  });
  it('recovers a lost lease response, fences expired clients and stops after display acknowledgement', async () => {
    ingest(time); intel.save(user.id, settings);
    const { id } = await intel.generate(user.id, { period: 'day' });
    const http = supertest(app), first = { id, token: crypto.randomUUID() }, second = { id, token: crypto.randomUUID() };
    const claim = body => http.post(base + '/claim').send(body);
    const ack = body => http.post(base + '/delivered').send(body);
    expect((await claim(first)).body.claimed).toBe(true);
    expect((await claim(first)).body.claimed).toBe(true);
    expect((await claim(second)).body.claimed).toBe(false);
    expect(intel.signals(user.id).items[0].desktop).toBe(true);
    // A keeps losing responses at every 60s poll. The second poll must not renew
    // the lease, and A cannot reclaim before B's next offset poll at 150s.
    time += 60_000;
    expect((await claim(first)).body).toEqual({ claimed: true, leaseMs: 60_000 });
    time += 30_000;
    expect((await claim(second)).body.claimed).toBe(false);
    time += 30_000;
    expect((await claim(first)).body.claimed).toBe(false);
    time += 30_000;
    expect((await claim(second)).body.claimed).toBe(true);
    expect((await ack(first)).body.delivered).toBe(false);
    expect((await ack(second)).body.delivered).toBe(true);
    expect(intel.signals(user.id).items[0].desktop).toBe(false);
    expect((await claim(first)).body.claimed).toBe(false);
  });
  it('only dispatches after opt-in and wall time, waits for the selected Agent and serializes coincident editions', async () => {
    ingest(time); intel.tick();
    time--;
    intel.save(user.id, { ...settings, weekly: true, monthly: true });
    intel.tick(); time++;
    agents.get('home').ws.readyState = 3;
    agents.set('other', { ...agents.get('home'), ws: { readyState: 1 } });
    intel.tick(); expect(requestAi).not.toHaveBeenCalled();
    expect(intel.overview(user.id).state).toBe('offline');
    agents.get('home').ws.readyState = 1;
    for (let i = 0; i < 4; i++) { intel.tick(); intel.tick(); await settle(); }
    expect(requestAi.mock.calls.map(([r]) => [r.agentId, r.payload.period])).toEqual([['home', 'day'], ['home', 'week'], ['home', 'month']]);
    expect(archive.issues(user.id)).toHaveLength(3);
    service.stopScheduler(); start(); intel.tick(); await settle();
    expect(requestAi).toHaveBeenCalledTimes(3);
    expect(localClock(Date.parse('2026-11-01T05:30Z'), 'America/New_York')).toEqual(localClock(Date.parse('2026-11-01T06:30Z'), 'America/New_York'));
  });
  it('sends only scoped public data and an explicit project summary, rejects foreign projects and reads', async () => {
    const project = yeaftProjectDb.create(user.id, 'Studio');
    yeaftProjectDb.updateInstruction(user.id, project.id, 'DONT-SEND');
    ingest(time); ingest(time, 'PRIVATE', user.id);
    const options = { ...settings, projectId: project.id, projectSummary: 'Evaluate demand' };
    const http = supertest(app);
    await http.put(`${base}/settings`).send({ ...options, timeZone: 'invalid' }).expect(400);
    await http.put(`${base}/settings`).set('who', other.username).send({ ...options, enabled: false, agentId: '' }).expect(403);
    await http.put(`${base}/settings`).send(options).expect(200);
    const { body: issue } = await http.post(`${base}/generate`).send({ period: 'day' }).expect(200);
    expect(requestAi.mock.calls[0][0].payload.project).toEqual({ name: 'Studio', summary: 'Evaluate demand' });
    expect(JSON.stringify(requestAi.mock.calls)).not.toMatch(/PRIVATE|DONT-SEND/);
    await http.get(`${base}/issues/${issue.id}`).set('who', other.username).expect(404);
    await http.post(`${base}/read`).set('who', other.username).send({ id: issue.id }).expect(404);
    await http.post(`${base}/claim`).set('Sec-Fetch-Site', 'cross-site').send({ id: issue.id }).expect(403);
    const claims = await Promise.all([1, 2].map(() => http.post(`${base}/claim`).send({ id: issue.id, token: crypto.randomUUID() })));
    expect(claims.filter(r => r.body.claimed)).toHaveLength(1);
    await http.post(`${base}/read`).send({ id: issue.id }).expect(200);
    expect((await http.get(`${base}/signals`)).body.items).toEqual([]);
    expect((await http.post(`${base}/generate`).send({ period: 'day', retry: true })).body.id).toBe(issue.id);
    expect(requestAi).toHaveBeenCalledTimes(1);
  });
  it('does not republish a paid failure, fabricated citation or a late result after revocation', async () => {
    ingest(time); intel.save(user.id, settings);
    requestAi.mockImplementationOnce(async ({ payload }) => ({ ...result(payload), highlights: [{ text: 'Claim', eventIds: ['foreign'] }] }));
    await expect(intel.generate(user.id, { period: 'day' })).rejects.toMatchObject({ status: 502 });
    intel.tick(); await settle(); expect(requestAi).toHaveBeenCalledTimes(1);
    expect(intel.signals(user.id).items).toHaveLength(0);
    const retry = intel.generate(user.id, { period: 'day', retry: true });
    intel.save(user.id, { ...settings, revision: 1, agentId: '', enabled: false });
    await expect(retry).rejects.toMatchObject({ status: 409 });
    expect(archive.issues(user.id)).toEqual([]);
  });
  it('uses the real bridge, validates distinct references and never dispatches concurrent duplicate generations', async () => {
    service.stopScheduler(); start(requestCosmicWebAi);
    const frames = [];
    agents.get('home').ws.send = frame => frames.push(JSON.parse(frame));
    intel.save(user.id, settings); ingest(time);
    const pending = intel.generate(user.id, { period: 'day' });
    await expect(intel.generate(user.id, { period: 'day' })).rejects.toMatchObject({ status: 409 });
    await settle(); expect(frames).toHaveLength(1);
    const { payload, requestId, mode } = frames[0];
    expect(mode).toBe('intelligence');
    const bad = result(payload); bad.insights[0].eventIds.fill(payload.events[0].id);
    expect(validIntelligence(bad, payload)).toBe(false);
    expect(handleCosmicWebAiResponse('home', { requestId, ok: true, result: result(payload) })).toBe(true);
    expect((await pending).events).toEqual(payload.events);
  });
  it('tracks only later evidence, marks a changed judgment, and recovers monthly citations after feed retention', async () => {
    intel.save(user.id, settings); ingest(time);
    const day = await intel.generate(user.id, { period: 'day' });
    intel.watch(user.id, { issueId: day.id, index: 0 });
    time += 20 * DAY; db.pruneCosmicWebDb(time); ingest(time, 'Later ');
    const later = await intel.generate(user.id, { period: 'day' });
    expect(later.alert).toBe(true);
    expect(intel.overview(user.id).watches[0]).toMatchObject({ claim: 'Prices fall', status: 'weaker', updates: [{ issueId: later.id }] });
    await intel.generate(user.id, { period: 'month' });
    expect(requestAi.mock.calls[2][0].payload.events).toHaveLength(4);
    expect(requestAi.mock.calls[2][0].payload.history[0].headline).toBe(day.headline);
    time++; intel.save(user.id, { ...settings, revision: 1, focus: 'New scope' });
    time += DAY; ingest(time, 'Future '); await intel.generate(user.id, { period: 'day' });
    expect(requestAi.mock.calls[3][0].payload).toMatchObject({ history: [], watches: [] });
  });
  it('skips empty days and reserves attention for quiet domains and watched news under a hot feed', async () => {
    intel.save(user.id, settings); intel.tick(); await settle();
    expect(intel.overview(user.id).state).toBe('empty');
    expect(requestAi).not.toHaveBeenCalled();
    const clusters = Array.from({ length: 100 }, (_, i) => ({ id: String(i), headline: 'Item ' + i, domainId: i === 99 ? 'quiet' : 'tech',
      sourceNames: ['Reporter'], publishedAt: time - i, heatScore: 100 - i, watchHit: i === 98, isPrivateSource: i === 1 }));
    const ids = selectEvents(clusters, [], 'day', time, '').map(e => e.id);
    expect(ids).toHaveLength(48); expect(ids).toContain('99'); expect(ids).toContain('98'); expect(ids).not.toContain('1');
  });
});
