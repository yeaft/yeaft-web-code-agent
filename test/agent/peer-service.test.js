import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { WebSocket } from 'ws';
import { agents } from '../../server/context.js';
import { CONFIG } from '../../server/config.js';
import { handleAgentPeer, notifyPeersOfDisconnect } from '../../server/handlers/agent-peer.js';
import { PeerService, PEER_PROTOCOL_VERSION } from '../../agent/peer/service.js';
import { sealPeerPayload, openPeerPayload } from '../../agent/peer/crypto.js';
import { runPeerAgentTurn, buildLocalPeerSessionId, resolveConversationTopic, loadPeerSessionHistory } from '../../agent/peer/peer-session.js';
import { Engine } from '../../agent/yeaft/engine.js';
import { ConversationStore } from '../../agent/yeaft/conversation/persist.js';
import { NullTrace } from '../../agent/yeaft/debug-trace.js';
import {
  peerAgentListTool,
  peerAgentAskTool,
  peerAgentExecTool,
  peerSendMessageTool,
} from '../../agent/yeaft/tools/peer-agents.js';
import { resolveActiveToolNames } from '../../agent/yeaft/tools/activation.js';

function createRealEngineSessionLoader({ yeaftDir, onStreamCall, replyFactory }) {
  return async (opts) => {
    const conversationStore = new ConversationStore(yeaftDir);
    const adapter = {
      async *stream(params) {
        onStreamCall?.(params);
        const text = await replyFactory(params, opts);
        yield { type: 'text_delta', text };
        yield { type: 'stop', stopReason: 'end_turn' };
      },
    };
    const engine = new Engine({
      adapter,
      trace: new NullTrace(),
      config: { model: 'test-peer-model', yeaft: {} },
      conversationStore,
      yeaftDir,
    });
    return {
      engine,
      async shutdown() {
        opts._onShutdown?.();
      },
    };
  };
}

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

  afterEach(() => {
    agents.clear();
    CONFIG.skipAuth = originalSkipAuth;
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

  it('preserves bidirectional Peer Session history in the REAL production Engine across role reversals and isolates per-pair sessions', async () => {
    const wireLog = [];
    const loadSessionCalls = [];
    const providerCallsA = [];
    const providerCallsB = [];
    let shutdownCount = 0;

    // Exercise the REAL runPeerAgentTurn + REAL production Engine + REAL ConversationStore
    const loadSessionA = createRealEngineSessionLoader({
      yeaftDir: yeaftDirA,
      onStreamCall: (params) => providerCallsA.push(params),
      replyFactory: async (params, opts) => {
        loadSessionCalls.push(opts);
        const lastMsg = params.messages[params.messages.length - 1]?.content || '';
        return `Reply-from-A (historyCount=${params.messages.length - 1}, workDir=${opts.workDir}): ${String(lastMsg).split('\n').pop()}`;
      },
    });
    const loadSessionB = createRealEngineSessionLoader({
      yeaftDir: yeaftDirB,
      onStreamCall: (params) => providerCallsB.push(params),
      replyFactory: async (params) => {
        const lastMsg = params.messages[params.messages.length - 1]?.content || '';
        return `Reply-from-B (historyCount=${params.messages.length - 1}): ${String(lastMsg).split('\n').pop()}`;
      },
    });

    const serviceA = registerPeerAgent({
      id: 'u1:agent-a',
      name: 'MacStudio-A',
      instanceId: 'mac-a',
      yeaftDir: yeaftDirA,
      workDir: tmpRoot,
      wireLog,
      runPeerTurnImpl: async (args) => {
        // Send a mid-turn bidirectional PeerSendMessage back to the caller
        await peerSendMessageTool.execute(
          { text: `Mid-turn progress for ${args.peerInfo.name}`, kind: 'progress' },
          { peerTurnContext: { peerAgentId: args.peerInfo.agentId, sendMessage: args.sendPeerMessage } },
        );
        return runPeerAgentTurn({
          ...args,
          loadSessionImpl: async (opts) => {
            const session = await loadSessionA({ ...opts, _onShutdown: () => { shutdownCount += 1; } });
            return session;
          },
        });
      },
    });
    const serviceB = registerPeerAgent({
      id: 'u1:agent-b',
      name: 'LinuxBox-B',
      instanceId: 'linux-b',
      yeaftDir: yeaftDirB,
      workDir: tmpRoot,
      wireLog,
      runPeerTurnImpl: (args) => runPeerAgentTurn({
        ...args,
        loadSessionImpl: async (opts) => loadSessionB({ ...opts, _onShutdown: () => { shutdownCount += 1; } }),
      }),
    });
    const serviceC = registerPeerAgent({
      id: 'u1:agent-c',
      name: 'DevBox-C',
      instanceId: 'dev-c',
      yeaftDir: yeaftDirC,
      workDir: tmpRoot,
      wireLog,
    });

    // Turn 1: B -> A
    const resB1 = JSON.parse(await peerAgentAskTool.execute(
      { target: 'MacStudio-A', message: 'Export MCP config ALPHA_123' },
      { peerService: serviceB },
    ));
    expect(resB1.ok).toBe(true);
    expect(resB1.peerSessionId).toBe(buildLocalPeerSessionId({ ownerId: 'owner-42', agentId: 'u1:agent-a', instanceId: 'mac-a' }));
    expect(resB1.reply).toContain('historyCount=0');
    expect(resB1.messagesFromPeer).toHaveLength(1);
    expect(resB1.messagesFromPeer[0].text).toContain('Mid-turn progress for LinuxBox-B');

    // Turn 1 from C -> A lands in a SEPARATE local peer session on A (isolated from B)
    const resC1 = JSON.parse(await peerAgentAskTool.execute(
      { target: 'MacStudio-A', message: 'Check disk space CHARLIE_999' },
      { peerService: serviceC },
    ));
    expect(resC1.ok).toBe(true);
    expect(resC1.reply).toContain('historyCount=0');

    // Verify A created two completely isolated peer sessions
    const sidAForB = buildLocalPeerSessionId({ ownerId: 'owner-42', agentId: 'u1:agent-b', instanceId: 'linux-b' });
    const sidAForC = buildLocalPeerSessionId({ ownerId: 'owner-42', agentId: 'u1:agent-c', instanceId: 'dev-c' });
    expect(sidAForB).not.toBe(sidAForC);
    const metaAForB = JSON.parse(readFileSync(join(yeaftDirA, 'sessions', sidAForB, 'session.json'), 'utf8'));
    const metaAForC = JSON.parse(readFileSync(join(yeaftDirA, 'sessions', sidAForC, 'session.json'), 'utf8'));
    expect(metaAForB.kind).toBe('peer');
    expect(metaAForB.peerMeta.peerInstanceId).toBe('linux-b');
    expect(metaAForC.kind).toBe('peer');
    expect(metaAForC.peerMeta.peerInstanceId).toBe('dev-c');

    // Turn 2: ROLE REVERSAL A -> B!
    // B's REAL production Engine must receive B's prior outbound ask, A's PeerSendMessage, and A's reply!
    const resAtoB = JSON.parse(await peerAgentAskTool.execute(
      { target: 'LinuxBox-B', message: 'Now confirm you got ALPHA_123' },
      { peerService: serviceA },
    ));
    expect(resAtoB.ok).toBe(true);
    expect(providerCallsB).toHaveLength(1);
    const bProviderHistoryText = providerCallsB[0].messages.map(m => m.content).join('\n');
    expect(bProviderHistoryText).toContain('Export MCP config ALPHA_123');
    expect(bProviderHistoryText).toContain('Mid-turn progress for LinuxBox-B');
    expect(bProviderHistoryText).toContain('Reply-from-A');
    expect(bProviderHistoryText).not.toContain('CHARLIE_999');

    // Turn 3: B -> A again. A's REAL production Engine sees B's Turn 1 + A's Turn 2 (not C's)
    const resB2 = JSON.parse(await peerAgentAskTool.execute(
      { target: 'MacStudio-A', message: 'Also list skills' },
      { peerService: serviceB },
    ));
    expect(resB2.ok).toBe(true);
    const aLastCallText = providerCallsA[providerCallsA.length - 1].messages.map(m => m.content).join('\n');
    expect(aLastCallText).toContain('Export MCP config ALPHA_123');
    expect(aLastCallText).toContain('Now confirm you got ALPHA_123');
    expect(aLastCallText).not.toContain('CHARLIE_999');

    // Verify loadSession received `workDir` and shutdown() ran every time
    expect(loadSessionCalls[0].workDir).toBe(tmpRoot);
    expect(shutdownCount).toBe(4);
  });

  it('does not trigger unhandledRejection when a single Peer Ask turn fails with no subsequent waiter', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(
        runPeerAgentTurn({
          yeaftDir: yeaftDirA,
          workDir: tmpRoot,
          peerInfo: { agentId: 'u1:caller', instanceId: 'caller-1', name: 'Caller' },
          message: 'trigger failure',
          requestId: 'req-fail-once',
          hopChain: ['u1:caller'],
          sendPeerMessage: async () => {},
          loadSessionImpl: async () => ({
            engine: {
              async *query() {
                yield { type: 'error', error: new Error('Simulated provider failure') };
              },
            },
            async shutdown() {},
          }),
        }),
      ).rejects.toThrow(/Simulated provider failure/);

      // Wait a full macrotask tick to surface any unhandled rejection from the queue tail
      await new Promise(r => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('maps distinct valid peer instanceIds and distinct owner-scoped agentIds to distinct isolated Peer Sessions', () => {
    const sidDot = buildLocalPeerSessionId({ ownerId: 'owner-1', instanceId: 'qa.box', agentId: 'u1:qa.box', name: 'QA Dot' });
    const sidDash = buildLocalPeerSessionId({ ownerId: 'owner-1', instanceId: 'qa-box', agentId: 'u1:qa-box', name: 'QA Dash' });
    expect(sidDot).not.toBe(sidDash);

    const topicDot = buildLocalPeerSessionId({ ownerId: 'owner-1', agentId: 'u1:qa.box', instanceId: 'qa.box' }, 'release.1');
    const topicDash = buildLocalPeerSessionId({ ownerId: 'owner-1', agentId: 'u1:qa.box', instanceId: 'qa.box' }, 'release-1');
    expect(topicDot).not.toBe(topicDash);

    // Same bare instanceId under different owners / owner-scoped agentIds must NEVER collide
    const owner1Peer = buildLocalPeerSessionId({ ownerId: 'owner-1', agentId: 'owner-1:shared-box', instanceId: 'shared-box' });
    const owner2Peer = buildLocalPeerSessionId({ ownerId: 'owner-2', agentId: 'owner-2:shared-box', instanceId: 'shared-box' });
    expect(owner1Peer).not.toBe(owner2Peer);
  });

  it('resumes the exact same Peer Session when the returned peerSessionId is passed back to PeerAgentAsk', async () => {
    const wireLog = [];
    const providerCallsA = [];

    const loadSessionA = createRealEngineSessionLoader({
      yeaftDir: yeaftDirA,
      onStreamCall: (params) => providerCallsA.push(params),
      replyFactory: async (params) => `Ack-${params.messages.length}`,
    });

    registerPeerAgent({
      id: 'u1:agent-a',
      name: 'MacStudio-A',
      instanceId: 'mac-a',
      yeaftDir: yeaftDirA,
      workDir: tmpRoot,
      wireLog,
      runPeerTurnImpl: (args) => runPeerAgentTurn({ ...args, loadSessionImpl: loadSessionA }),
    });
    const serviceB = registerPeerAgent({
      id: 'u1:agent-b',
      name: 'LinuxBox-B',
      instanceId: 'linux-b',
      yeaftDir: yeaftDirB,
      workDir: tmpRoot,
      wireLog,
    });

    // First ask with a custom logical topic returns an opaque local peerSessionId
    const res1 = JSON.parse(await peerAgentAskTool.execute(
      { target: 'MacStudio-A', message: 'Topic start SECRET_RESUME_1', peerSessionId: 'deploy-plan' },
      { peerService: serviceB },
    ));
    expect(res1.ok).toBe(true);
    expect(res1.conversationTopic).toBe('deploy-plan');

    // Passing the returned opaque `res1.peerSessionId` back must resume the EXACT same session
    const res2 = JSON.parse(await peerAgentAskTool.execute(
      { target: 'MacStudio-A', message: 'Follow-up on same session', peerSessionId: res1.peerSessionId },
      { peerService: serviceB },
    ));
    expect(res2.ok).toBe(true);
    expect(res2.peerSessionId).toBe(res1.peerSessionId);
    expect(res2.conversationTopic).toBe('deploy-plan');
    const secondCallHistory = providerCallsA[1].messages.map(m => m.content).join('\n');
    expect(secondCallHistory).toContain('Topic start SECRET_RESUME_1');

    // Also verify underscore-prefixed peer instanceId and logical topic round-trip cleanly
    registerPeerAgent({
      id: 'u1:_build',
      name: '_BuildBox',
      instanceId: '_build',
      yeaftDir: yeaftDirC,
      workDir: tmpRoot,
      wireLog,
      runPeerTurnImpl: async () => ({ reply: 'underscore-ok' }),
    });
    const underRes1 = JSON.parse(await peerAgentAskTool.execute(
      { target: '_BuildBox', message: 'start underscore topic', peerSessionId: '_deploy' },
      { peerService: serviceB },
    ));
    expect(underRes1.ok).toBe(true);
    expect(underRes1.conversationTopic).toBe('_deploy');
    const underRes2 = JSON.parse(await peerAgentAskTool.execute(
      { target: '_BuildBox', message: 'resume underscore topic', peerSessionId: underRes1.peerSessionId },
      { peerService: serviceB },
    ));
    expect(underRes2.ok).toBe(true);
    expect(underRes2.peerSessionId).toBe(underRes1.peerSessionId);
    expect(underRes2.conversationTopic).toBe('_deploy');
  });

  it('preserves a first standalone PeerSendMessage in the sender provider history on a subsequent reverse Ask', async () => {
    const wireLog = [];
    const providerCallsA = [];

    const loadSessionA = createRealEngineSessionLoader({
      yeaftDir: yeaftDirA,
      onStreamCall: (params) => providerCallsA.push(params),
      replyFactory: async () => 'A saw standalone send',
    });

    const serviceA = registerPeerAgent({
      id: 'u1:agent-a',
      name: 'MacStudio-A',
      instanceId: 'mac-a',
      yeaftDir: yeaftDirA,
      workDir: tmpRoot,
      wireLog,
      runPeerTurnImpl: (args) => runPeerAgentTurn({ ...args, loadSessionImpl: loadSessionA }),
    });
    const serviceB = registerPeerAgent({
      id: 'u1:agent-b',
      name: 'LinuxBox-B',
      instanceId: 'linux-b',
      yeaftDir: yeaftDirB,
      workDir: tmpRoot,
      wireLog,
    });

    // Very first exchange is a standalone PeerSendMessage from A -> B (no prior ask/turn)
    const sent = JSON.parse(await peerSendMessageTool.execute(
      { target: 'LinuxBox-B', text: 'Standalone notice STANDALONE_FIRST_777', kind: 'info' },
      { peerService: serviceA },
    ));
    expect(sent.ok).toBe(true);
    await new Promise(r => setTimeout(r, 30));

    // Now B asks A: A's REAL production Engine must see A's standalone message in provider history
    const res = JSON.parse(await peerAgentAskTool.execute(
      { target: 'MacStudio-A', message: 'What notice did you just send me?' },
      { peerService: serviceB },
    ));
    expect(res.ok).toBe(true);
    expect(providerCallsA).toHaveLength(1);
    const aHistoryText = providerCallsA[0].messages.map(m => m.content).join('\n');
    expect(aHistoryText).toContain('STANDALONE_FIRST_777');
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

  it('evicts cached recipient key on supersession so standalone PeerSendMessage reaches the replacement socket without manual listPeers', async () => {
    const wireLog = [];
    const serviceA = registerPeerAgent({
      id: 'u1:agent-a',
      name: 'Sender-A',
      instanceId: 'sender-a',
      yeaftDir: yeaftDirA,
      workDir: tmpRoot,
      wireLog,
    });
    const oldConnId = 'conn-b-recip-old';
    registerPeerAgent({
      id: 'u1:agent-b',
      name: 'Recipient-B',
      instanceId: 'recip-b',
      peerConnectionId: oldConnId,
      yeaftDir: yeaftDirB,
      workDir: tmpRoot,
      wireLog,
    });
    const oldAgentB = agents.get('u1:agent-b');

    // Warm A's peerCache with B's exact agentId and old public key
    const firstSend = await serviceA.sendPeerMessage({
      target: 'u1:agent-b',
      text: 'message before supersession',
    });
    expect(firstSend.ok).toBe(true);
    expect(serviceA.peerCache.has('u1:agent-b')).toBe(true);

    // Supersede B with a fresh PeerService (rotated keypair) & notify peers
    registerPeerAgent({
      id: 'u1:agent-b',
      name: 'Recipient-B',
      instanceId: 'recip-b',
      peerConnectionId: 'conn-b-recip-new',
      yeaftDir: yeaftDirB,
      workDir: tmpRoot,
      wireLog,
    });
    notifyPeersOfDisconnect('u1:agent-b', oldAgentB, { supersededConnectionId: oldConnId });
    await new Promise(r => setTimeout(r, 30));

    // Without calling listPeers(), A sends a standalone message by exact agentId
    const secondSend = await serviceA.sendPeerMessage({
      target: 'u1:agent-b',
      text: 'AFTER_SUPERSESSION_DELIVERED_555',
    });
    expect(secondSend.ok).toBe(true);
    await new Promise(r => setTimeout(r, 40));

    // Verify replacement B successfully decrypted and persisted the standalone message
    const historyOnB = loadPeerSessionHistory(
      yeaftDirB,
      { ownerId: 'owner-42', agentId: 'u1:agent-a', instanceId: 'sender-a' },
    );
    expect(historyOnB.some(m => m.content.includes('AFTER_SUPERSESSION_DELIVERED_555'))).toBe(true);
  });

  it('prevents execution when peer_cancel or disconnect arrives while request decoding is paused', async () => {
    const wireLog = [];
    let turnInvokedCount = 0;

    // Pause decoding of the first peer_ask envelope until released
    let releaseDecode;
    let decodePaused;
    const decodePausedPromise = new Promise(r => { decodePaused = r; });
    const releaseDecodePromise = new Promise(r => { releaseDecode = r; });
    let pausedOnce = false;

    const serviceA = registerPeerAgent({
      id: 'u1:agent-a',
      name: 'Target-A',
      instanceId: 'target-a',
      yeaftDir: yeaftDirA,
      workDir: tmpRoot,
      wireLog,
      openPeerPayloadImpl: async (sealed, peerPub, selfSec) => {
        const result = await openPeerPayload(sealed, peerPub, selfSec);
        if (!pausedOnce && result?.kind === 'peer_ask') {
          pausedOnce = true;
          decodePaused();
          await releaseDecodePromise;
        }
        return result;
      },
      runPeerTurnImpl: async () => {
        turnInvokedCount += 1;
        return { reply: 'should never run' };
      },
    });
    const serviceB = registerPeerAgent({
      id: 'u1:agent-b',
      name: 'Caller-B',
      instanceId: 'caller-b',
      yeaftDir: yeaftDirB,
      workDir: tmpRoot,
      wireLog,
    });

    const ac = new AbortController();
    const askPromise = serviceB.askPeer({
      target: 'Target-A',
      message: 'cancel me during decode',
      signal: ac.signal,
    });

    // Wait until A is paused mid-decode, then abort B (which sends authenticated peer_cancel)
    await decodePausedPromise;
    ac.abort();
    await expect(askPromise).rejects.toThrow(/aborted/i);
    // Give peer_cancel time to be decrypted and recorded on A
    await new Promise(r => setTimeout(r, 30));

    // Now let the original peer_ask finish decoding
    releaseDecode();
    await new Promise(r => setTimeout(r, 30));
    expect(turnInvokedCount).toBe(0);
    expect(serviceA.activeInboundRequests.size).toBe(0);

    // Second scenario: transport disconnect during paused decode
    let releaseDecode2;
    let decodePaused2;
    const decodePaused2Promise = new Promise(r => { decodePaused2 = r; });
    const releaseDecode2Promise = new Promise(r => { releaseDecode2 = r; });
    serviceA.openPeerPayloadImpl = async (sealed, peerPub, selfSec) => {
      const result = await openPeerPayload(sealed, peerPub, selfSec);
      if (result?.kind === 'peer_ask') {
        decodePaused2();
        await releaseDecode2Promise;
      }
      return result;
    };

    const askPromise2 = serviceB.askPeer({
      target: 'Target-A',
      message: 'disconnect during decode',
    });
    await decodePaused2Promise;
    serviceA.handleTransportDisconnect('simulated disconnect');
    releaseDecode2();
    await new Promise(r => setTimeout(r, 30));
    expect(turnInvokedCount).toBe(0);
    expect(serviceA.activeInboundRequests.size).toBe(0);
    serviceB.handleTransportDisconnect('cleanup');
    await expect(askPromise2).rejects.toThrow(/cleanup/);
  });

  it('enforces inbound slot accounting: validates bad cwd without leaking slots and holds aborted slots until worker settles', async () => {
    const wireLog = [];
    let releaseSlowWorker;
    let slowWorkerStarted;
    const slowWorkerStartedPromise = new Promise(r => { slowWorkerStarted = r; });
    const slowWorkerGate = new Promise(r => { releaseSlowWorker = r; });

    const serviceA = registerPeerAgent({
      id: 'u1:agent-a',
      name: 'Target-A',
      instanceId: 'target-a',
      yeaftDir: yeaftDirA,
      workDir: tmpRoot,
      wireLog,
      maxConcurrentInbound: 2,
      maxConcurrentPerPeer: 1,
      runPeerTurnImpl: async ({ signal }) => {
        slowWorkerStarted();
        // Deliberately wait for gate even after abort so we can verify slot stays occupied until settle
        await slowWorkerGate;
        if (signal?.aborted) throw new Error('aborted after settle');
        return { reply: 'ok' };
      },
    });
    const serviceB = registerPeerAgent({
      id: 'u1:agent-b',
      name: 'Caller-B',
      instanceId: 'caller-b',
      yeaftDir: yeaftDirB,
      workDir: tmpRoot,
      wireLog,
    });

    // 1. Malformed non-string cwd must be rejected before slot acquisition (zero slot leak)
    const badReqId = 'req-bad-cwd-1';
    const sealedBad = await sealPeerPayload(
      {
        protocolVersion: PEER_PROTOCOL_VERSION,
        fromAgentId: 'u1:agent-b',
        toAgentId: 'u1:agent-a',
        kind: 'peer_exec',
        requestId: badReqId,
        ts: Date.now(),
        command: 'echo hi',
        cwd: { invalid: true },
      },
      serviceA.getPublicKeyBase64(),
      serviceB.keyPair.secretKey,
    );
    await serviceA.handleIncomingMessage({
      type: 'peer_envelope',
      kind: 'peer_exec',
      requestId: badReqId,
      fromAgentId: 'u1:agent-b',
      fromAgentName: 'Caller-B',
      fromInstanceId: 'caller-b',
      fromPublicKey: serviceB.getPublicKeyBase64(),
      toAgentId: 'u1:agent-a',
      ts: Date.now(),
      ...sealedBad,
    });
    expect(serviceA.activeInboundRequests.size).toBe(0);

    // 2. Aborted worker must retain its slot until it actually settles
    const ac = new AbortController();
    const firstAsk = serviceB.askPeer({
      target: 'Target-A',
      message: 'slow work',
      signal: ac.signal,
    });
    await slowWorkerStartedPromise;
    expect(serviceA.activeInboundRequests.size).toBe(1);

    // Abort first ask; peer_cancel aborts the signal, but slowWorkerGate has NOT resolved yet
    ac.abort();
    await expect(firstAsk).rejects.toThrow(/aborted/i);
    await new Promise(r => setTimeout(r, 30));
    expect(serviceA.activeInboundRequests.size).toBe(1);

    // A second concurrent request from the same peer must be rejected while the aborted worker is still settling
    const secondAskRes = await serviceB.askPeer({
      target: 'Target-A',
      message: 'second concurrent work',
    });
    expect(secondAskRes.ok).toBe(false);
    expect(secondAskRes.error).toMatch(/too many concurrent/i);

    // Once the first worker settles, the slot is released cleanly
    releaseSlowWorker();
    await new Promise(r => setTimeout(r, 30));
    expect(serviceA.activeInboundRequests.size).toBe(0);
  });

  it('rejects ambiguous display names, prevents loops, propagates caller abort to remote, and fails fast on disconnect', async () => {
    const wireLog = [];
    let remoteAborted = false;

    registerPeerAgent({
      id: 'u1:agent-a1',
      name: 'DuplicateName',
      instanceId: 'inst-a1',
      yeaftDir: yeaftDirA,
      workDir: tmpRoot,
      wireLog,
      runPeerTurnImpl: ({ signal }) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          remoteAborted = true;
          reject(new Error('remote aborted'));
        });
      }),
    });
    registerPeerAgent({
      id: 'u1:agent-a2',
      name: 'DuplicateName',
      instanceId: 'inst-a2',
      yeaftDir: yeaftDirC,
      workDir: tmpRoot,
      wireLog,
    });
    const serviceB = registerPeerAgent({
      id: 'u1:agent-b',
      name: 'Caller-B',
      instanceId: 'inst-b',
      yeaftDir: yeaftDirB,
      workDir: tmpRoot,
      wireLog,
    });

    // Ambiguous name must be rejected
    await expect(serviceB.resolvePeer('DuplicateName')).rejects.toThrow(/ambiguous peer target/i);

    // Exact instanceId resolves uniquely
    const resolved = await serviceB.resolvePeer('inst-a1');
    expect(resolved.agentId).toBe('u1:agent-a1');

    // Loop prevention
    await expect(
      serviceB.askPeer({
        target: 'inst-a1',
        message: 'loop test',
        hopChain: ['u1:agent-a1'],
      }),
    ).rejects.toThrow(/loop detected/i);

    // Caller abort propagates authenticated peer_cancel and aborts remote signal
    const ac = new AbortController();
    const abortedAsk = serviceB.askPeer({
      target: 'inst-a1',
      message: 'long running task',
      timeoutMs: 30_000,
      signal: ac.signal,
    });
    await new Promise(r => setTimeout(r, 30));
    ac.abort();
    await expect(abortedAsk).rejects.toThrow(/aborted/i);
    await new Promise(r => setTimeout(r, 40));
    expect(remoteAborted).toBe(true);

    // Fail-fast on disconnect
    const pendingAsk = serviceB.askPeer({
      target: 'inst-a1',
      message: 'disconnect test',
      timeoutMs: 30_000,
    });
    await new Promise(r => setTimeout(r, 20));
    const agentA1 = agents.get('u1:agent-a1');
    agents.delete('u1:agent-a1');
    notifyPeersOfDisconnect('u1:agent-a1', agentA1);
    await expect(pendingAsk).rejects.toThrow(/disconnected/i);
  });

  it('activates peer tools on peer intent and PeerSendMessage inside a peer turn', () => {
    const toolNames = [
      'Bash',
      'PeerAgentList',
      'PeerAgentAsk',
      'PeerAgentExec',
      'PeerSendMessage',
    ];

    const unrelated = resolveActiveToolNames({ toolNames, prompt: 'fix typo in README' });
    expect(unrelated.has('PeerAgentAsk')).toBe(false);
    expect(unrelated.has('PeerAgentExec')).toBe(false);

    const peerPrompt = resolveActiveToolNames({
      toolNames,
      prompt: '把当前配置同步到另一个 agent 并远程执行验证命令',
    });
    expect(peerPrompt.has('PeerAgentList')).toBe(true);
    expect(peerPrompt.has('PeerAgentAsk')).toBe(true);
    expect(peerPrompt.has('PeerAgentExec')).toBe(true);
    expect(peerPrompt.has('PeerSendMessage')).toBe(true);

    const activePeerTurn = resolveActiveToolNames({
      toolNames,
      prompt: 'check local config',
      peerTurnActive: true,
    });
    expect(activePeerTurn.has('PeerSendMessage')).toBe(true);
    expect(activePeerTurn.has('PeerAgentList')).toBe(true);
  });
});
