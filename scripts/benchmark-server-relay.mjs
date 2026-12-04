#!/usr/bin/env node
// Run with Node 24 and npm ci: node scripts/benchmark-server-relay.mjs
// Local loopback only: synthetic Agent frames, browser sockets and a temporary SQLite DB.
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { WebSocket, WebSocketServer } from 'ws';

const dataDir = mkdtempSync(join(tmpdir(), 'yeaft-relay-bench-'));
process.env.SERVER_DATA_DIR = dataDir;
process.env.NODE_ENV = 'test';
process.env.SKIP_AUTH = 'false';
const { closeDb, userDb } = await import('../server/database.js');
const { webClients } = await import('../server/context.js');
const { handleAgentOutput } = await import('../server/handlers/agent-output.js');

const text = 'A synthetic history message; no provider or disk-backed Agent needed.\n';
const messages = Array.from({ length: 24 }, () => ({ role: 'user', content: text.repeat(116) }));
const percentile = (sorted, fraction) => sorted[Math.ceil(sorted.length * fraction) - 1];
const round = n => Number(n.toFixed(3));

async function benchmark(name, { agentCount, tabs, totalSockets, frames, batch, history, targeted }) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
  const browsers = [];
  const relays = Array.from({ length: agentCount }, (_, i) => ({ ownerId: userDb.getOrCreate(`bench-owner-${i}`).id }));
  const idle = Array.from({ length: Math.min(128, totalSockets - agentCount * tabs) },
    (_, i) => userDb.getOrCreate(`bench-idle-${i}`).id);
  let receiveBatch;
  try {
    await once(server, 'listening');
    const url = `ws://127.0.0.1:${server.address().port}`;
    async function connect(i) {
      const browser = new WebSocket(url, { perMessageDeflate: false });
      browsers.push(browser);
      const [[socket]] = await Promise.all([once(server, 'connection'), once(browser, 'open')]);
      const clientId = `tab-${i}`;
      webClients.set(clientId, {
        ws: socket, authenticated: true, userId: relays[Math.floor(i / tabs)]?.ownerId ?? idle[i % idle.length],
        authToken: clientId, authSessionId: clientId, authIssuedAt: Math.floor(Date.now() / 1000),
        authExpiresAt: Date.now() + 600_000, encryptOutbound: false,
      });
      browser.on('message', wire => {
        try {
          const { requestId } = JSON.parse(wire);
          const frame = receiveBatch?.pending.get(requestId);
          if (!frame || !frame.recipients.delete(i)) throw new Error(`Unexpected delivery ${requestId} to tab ${i}`);
          if (!frame.recipients.size) {
            receiveBatch.delivery.push(performance.now() - frame.started);
            receiveBatch.pending.delete(requestId);
            if (receiveBatch.pending.size === 0) receiveBatch.resolve();
          }
        } catch (error) {
          receiveBatch?.reject(error);
        }
      });
    }
    for (let i = 0; i < totalSockets; i++) await connect(i);

    async function sample(frameCount) {
      const dispatch = [];
      const delivery = [];
      let cpuUs = 0;
      for (let start = 0; start < frameCount; start += batch) {
        const pending = new Map();
        const done = new Promise((resolve, reject) => { receiveBatch = { pending, resolve, reject, delivery }; });
        // Mark a rejection handled even if a socket fails before dispatch finishes.
        done.catch(() => {});
        const timeout = setTimeout(() => receiveBatch.reject(new Error(`${name}: ${pending.size} relays not received`)), 5000);
        try {
          const cpu = process.cpuUsage();
          for (let id = start; id < Math.min(start + batch, frameCount); id++) {
            const index = id % agentCount;
            const sessionId = `session-${index}`;
            const requestId = `frame-${id}`;
            const agentId = `agent-${index}`;
            const recipients = new Set(Array.from({ length: targeted ? 1 : tabs }, (_, j) => index * tabs + j));
            const msg = history
              ? { type: 'yeaft_history_chunk', sessionId, requestId, messages,
                ...(targeted ? { _requestClientId: `tab-${index * tabs}` } : {}) }
              : { type: 'yeaft_output', sessionId, vpId: 'vp', turnId: 'turn', requestId,
                data: { type: 'text_delta', text: 'Streaming assistant delta' } };
            const started = performance.now();
            pending.set(requestId, { recipients, started });
            await handleAgentOutput(agentId, relays[index], msg);
            dispatch.push(performance.now() - started);
          }
          const { user, system } = process.cpuUsage(cpu);
          cpuUs += user + system;
          await done;
        } finally {
          clearTimeout(timeout);
          receiveBatch = null;
        }
      }
      dispatch.sort((a, b) => a - b);
      delivery.sort((a, b) => a - b);
      return { dispatchCpuUsPerFrame: round(cpuUs / frameCount),
        dispatchP95Ms: round(percentile(dispatch, 0.95)), dispatchP99Ms: round(percentile(dispatch, 0.99)),
        loopbackP95Ms: round(percentile(delivery, 0.95)), loopbackP99Ms: round(percentile(delivery, 0.99)) };
    }

    await sample(Math.min(frames, 96));
    for (let run = 1; run <= 5; run++) console.log(JSON.stringify({ name, run, totalSockets, agentCount, tabs, frames, ...(await sample(frames)) }));
  } finally {
    const closed = new Promise(resolve => server.close(resolve));
    for (const browser of browsers) browser.terminate();
    for (const socket of server.clients) socket.terminate();
    await closed;
    webClients.clear();
  }
}

let exitCode = 0;
try {
  await benchmark('single-tab-stream', { agentCount: 1, tabs: 1, totalSockets: 1, frames: 1600, batch: 8 });
  await benchmark('multi-owner-stream', { agentCount: 16, tabs: 2, totalSockets: 1500, frames: 3200, batch: 16 });
  await benchmark('targeted-history', { agentCount: 1, tabs: 6, totalSockets: 6, frames: 144, batch: 2, history: true, targeted: true });
  await benchmark('legacy-history-fanout', { agentCount: 1, tabs: 6, totalSockets: 6, frames: 144, batch: 2, history: true });
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  closeDb();
  rmSync(dataDir, { recursive: true, force: true });
}
// The Server auth module owns a periodic cleanup timer. Flush piped results before exiting.
await new Promise(resolve => process.stdout.write('', resolve));
process.exit(exitCode);
