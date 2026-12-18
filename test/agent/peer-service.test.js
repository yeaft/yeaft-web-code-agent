import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { WebSocket } from 'ws';
import { agents } from '../../server/context.js';
import { CONFIG } from '../../server/config.js';
import { handleAgentPeer, notifyPeersOfDisconnect } from '../../server/handlers/agent-peer.js';
import { PeerService } from '../../agent/peer/service.js';
import { openPeerPayload } from '../../agent/peer/crypto.js';
import { resolveConversationTopic } from '../../agent/peer/peer-session.js';
import { closeConversationHistoryIndexes } from '../../agent/yeaft/conversation/history-index.js';
import { peerAgentListTool, peerAgentExecTool } from '../../agent/yeaft/tools/peer-agents.js';
function registerPeerAgent({
  id,
  name,
  instanceId,
  yeaftDir,
  workDir,
  ownerId = 'owner-42',
  peerConnectionId = `conn-${id}-${Math.random().toString(36).slice(2, 8)}`,
  runPeerTurnImpl,
  openPeerPayloadImpl,
  maxConcurrentInbound,
  maxConcurrentPerPeer,
  wireLog,
}) {
  let service;
  service = new PeerService({
    sendToServer: (msg) => {
      wireLog.push({ from: id, msg });
      const agentRecord = agents.get(id);
      queueMicrotask(() => {
        void handleAgentPeer(id, agentRecord, msg);
      });
      return true;
    },
    getSelfAgentId: () => id,
    getSelfAgentName: () => name,
    getYeaftDir: () => yeaftDir,
    getWorkDir: () => workDir,
    runPeerTurnImpl,
    openPeerPayloadImpl,
    maxConcurrentInbound,
    maxConcurrentPerPeer,
  });

  agents.set(id, {
    name,
    instanceId,
    workDir,
    platform: process.platform,
    version: '1.0.0',
    status: 'ready',
    capabilities: ['peer_agent_collab', 'plaintext-ok'],
    ownerId,
    peerConnectionId,
    peerPublicKey: service.getPublicKeyBase64(),
    encryptOutbound: false,
    ws: {
      readyState: WebSocket.OPEN,
      send(raw) {
        const parsed = JSON.parse(raw);
        wireLog.push({ to: id, msg: parsed });
        void service.handleIncomingMessage(parsed);
      },
    },
  });

  return service;
}

describe('Agent-to-Agent E2E Peer Collaboration', () => {
  const originalSkipAuth = CONFIG.skipAuth;
  let tmpRoot;
  let yeaftDirA;
  let yeaftDirB;
  let yeaftDirC;

  beforeEach(() => {
    agents.clear();
    CONFIG.skipAuth = false;
    tmpRoot = mkdtempSync(join(tmpdir(), 'yeaft-peer-test-'));
    yeaftDirA = join(tmpRoot, 'yeaft-a');
    yeaftDirB = join(tmpRoot, 'yeaft-b');
    yeaftDirC = join(tmpRoot, 'yeaft-c');
  });

  afterEach(async () => {
    agents.clear();
    CONFIG.skipAuth = originalSkipAuth;
    await closeConversationHistoryIndexes();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('discovers peers and runs E2E-encrypted remote shell commands via PeerAgentExec', async () => {
    const wireLog = [];
    registerPeerAgent({
      id: 'u1:agent-a',
      name: 'MacStudio-A',
      instanceId: 'mac-a',
      yeaftDir: yeaftDirA,
      workDir: tmpRoot,
      wireLog,
    });
    const serviceB = registerPeerAgent({
      id: 'u1:agent-b',
      name: 'LinuxBox-B',
      instanceId: 'linux-b',
      yeaftDir: yeaftDirB,
      workDir: tmpRoot,
      wireLog,
    });

    const listRaw = await peerAgentListTool.execute({}, { peerService: serviceB });
    const listRes = JSON.parse(listRaw);
    expect(listRes.count).toBe(1);
    expect(listRes.peers[0]).toMatchObject({
      agentId: 'u1:agent-a',
      name: 'MacStudio-A',
      e2eReady: true,
    });

    const secretMarker = 'SECRET_PEER_CONFIG_TOKEN_98765';
    const execRaw = await peerAgentExecTool.execute(
      { target: 'MacStudio-A', command: `echo ${secretMarker}` },
      { peerService: serviceB },
    );
    const execRes = JSON.parse(execRaw);
    expect(execRes.ok).toBe(true);
    expect(execRes.exitCode).toBe(0);
    expect(execRes.stdout).toContain(secretMarker);

    const envelopeFrames = wireLog.filter(entry => entry.msg?.type === 'peer_envelope');
    expect(envelopeFrames.length).toBeGreaterThanOrEqual(2);
    for (const frame of envelopeFrames) {
      expect(JSON.stringify(frame.msg)).not.toContain(secretMarker);
      expect(typeof frame.msg.box).toBe('string');
      expect(typeof frame.msg.nonce).toBe('string');
    }
  });

  it('invalidates paused decodes and aborts active work on caller socket supersession without affecting the replacement socket', async () => {
    const wireLog = [];
    let activeAborted = false;
    let pausedWorkStarted = false;
    let releasePausedDecode;
    let pausedDecodeHit;
    const pausedDecodeHitPromise = new Promise(r => { pausedDecodeHit = r; });
    const releasePausedDecodePromise = new Promise(r => { releasePausedDecode = r; });

    let activeStarted;
    const activeStartedPromise = new Promise(r => { activeStarted = r; });

    const serviceA = registerPeerAgent({
      id: 'u1:agent-a',
      name: 'Target-A',
      instanceId: 'target-a',
      yeaftDir: yeaftDirA,
      workDir: tmpRoot,
      wireLog,
      openPeerPayloadImpl: async (sealed, peerPub, selfSec) => {
        const result = await openPeerPayload(sealed, peerPub, selfSec);
        if (result?.kind === 'peer_ask' && result.message === 'paused-from-old-socket') {
          pausedDecodeHit();
          await releasePausedDecodePromise;
        }
        return result;
      },
      runPeerTurnImpl: async ({ message, signal }) => {
        if (message === 'paused-from-old-socket') {
          pausedWorkStarted = true;
          return { reply: 'should never start' };
        }
        if (message === 'active-from-old-socket') {
          activeStarted();
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              activeAborted = true;
              reject(new Error('superseded active work aborted'));
            });
          });
        }
        return { reply: `handled:${message}` };
      },
    });

    const oldConnId = 'conn-b-old-1';
    const serviceBOld = registerPeerAgent({
      id: 'u1:agent-b',
      name: 'Caller-B',
      instanceId: 'caller-b',
      peerConnectionId: oldConnId,
      yeaftDir: yeaftDirB,
      workDir: tmpRoot,
      wireLog,
    });
    const oldAgentRecord = agents.get('u1:agent-b');

    // Start 1 active request and 1 paused-decode request on the old socket
    const oldActiveAsk = serviceBOld.askPeer({ target: 'Target-A', message: 'active-from-old-socket' });
    await activeStartedPromise;
    const oldPausedAsk = serviceBOld.askPeer({ target: 'Target-A', message: 'paused-from-old-socket' });
    await pausedDecodeHitPromise;

    // Supersede B's socket with a brand new connectionId and notify peers (as server/ws-agent.js does)
    const serviceBNew = registerPeerAgent({
      id: 'u1:agent-b',
      name: 'Caller-B',
      instanceId: 'caller-b',
      peerConnectionId: 'conn-b-new-2',
      yeaftDir: yeaftDirB,
      workDir: tmpRoot,
      wireLog,
    });
    notifyPeersOfDisconnect('u1:agent-b', oldAgentRecord, { supersededConnectionId: oldConnId });
    await new Promise(r => setTimeout(r, 30));

    // Old active work must have been aborted
    expect(activeAborted).toBe(true);

    // Release the old paused decode: it must be dropped and never executed
    releasePausedDecode();
    await new Promise(r => setTimeout(r, 30));
    expect(pausedWorkStarted).toBe(false);

    // Meanwhile, a fresh request from the replacement socket must succeed cleanly
    const newRes = await serviceBNew.askPeer({ target: 'Target-A', message: 'fresh-from-new-socket' });
    expect(newRes.ok).toBe(true);
    expect(newRes.reply).toBe('handled:fresh-from-new-socket');

    // Clean up old client promises
    serviceBOld.handleTransportDisconnect('old socket closed');
    await expect(oldActiveAsk).rejects.toThrow();
    await expect(oldPausedAsk).rejects.toThrow();
  });

  it('rejects path-traversal peerSessionId without creating directories or files outside the session root', () => {
    const escapeTarget = join(tmpRoot, 'escaped-outside-root');
    expect(() =>
      resolveConversationTopic(
        yeaftDirA,
        { ownerId: 'owner-42', agentId: 'u1:agent-b', instanceId: 'linux-b' },
        { peerSessionId: 'peer-../../escaped-outside-root' },
      ),
    ).toThrow(/Invalid peerSessionId format/i);
    expect(existsSync(escapeTarget)).toBe(false);
    expect(existsSync(join(yeaftDirA, 'sessions'))).toBe(false);
  });

});
