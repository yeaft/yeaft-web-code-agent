import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { WebSocket } from 'ws';
import { agents } from '../../server/context.js';
import { CONFIG } from '../../server/config.js';
import { handleAgentPeer, notifyPeersOfDisconnect } from '../../server/handlers/agent-peer.js';
import { PeerService } from '../../agent/peer/service.js';
import { runPeerAgentTurn } from '../../agent/peer/peer-session.js';
import {
  peerAgentListTool,
  peerAgentAskTool,
  peerAgentExecTool,
  peerSendMessageTool,
} from '../../agent/yeaft/tools/peer-agents.js';
import { resolveActiveToolNames } from '../../agent/yeaft/tools/activation.js';

function registerPeerAgent({ id, name, instanceId, yeaftDir, workDir, ownerId = 'owner-42', runPeerTurnImpl, wireLog }) {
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

  it('runs production runPeerAgentTurn with isolated per-pair Peer Sessions, bidirectional PeerSendMessage, and guaranteed shutdown()', async () => {
    const wireLog = [];
    const loadSessionCalls = [];
    let shutdownCount = 0;

    // Exercise the REAL runPeerAgentTurn with a stubbed loadSessionImpl (no real LLM API key needed)
    const stubLoadSession = async (opts) => {
      loadSessionCalls.push(opts);
      return {
        engine: {
          async *query({ prompt, messages, peerTurnContext }) {
            // Responder sends a mid-turn bidirectional message via PeerSendMessage tool
            await peerSendMessageTool.execute(
              { text: `Mid-turn progress for ${peerTurnContext.peerAgentName}`, kind: 'progress' },
              { peerTurnContext },
            );
            yield {
              type: 'text_delta',
              text: `Handled by A (prior=${messages.length}, workDir=${opts.workDir}): ${prompt.split('\n').pop()}`,
            };
          },
        },
        async shutdown() {
          shutdownCount += 1;
        },
      };
    };

    registerPeerAgent({
      id: 'u1:agent-a',
      name: 'MacStudio-A',
      instanceId: 'mac-a',
      yeaftDir: yeaftDirA,
      workDir: tmpRoot,
      wireLog,
      runPeerTurnImpl: (args) => runPeerAgentTurn({ ...args, loadSessionImpl: stubLoadSession }),
    });
    const serviceB = registerPeerAgent({
      id: 'u1:agent-b',
      name: 'LinuxBox-B',
      instanceId: 'linux-b',
      yeaftDir: yeaftDirB,
      workDir: tmpRoot,
      wireLog,
    });
    const serviceC = registerPeerAgent({
      id: 'u1:agent-c',
      name: 'DevBox-C',
      instanceId: 'dev-c',
      yeaftDir: yeaftDirC,
      workDir: tmpRoot,
      wireLog,
    });

    // Turn 1 from B -> A
    const resB1 = JSON.parse(await peerAgentAskTool.execute(
      { target: 'MacStudio-A', message: 'Export MCP config' },
      { peerService: serviceB },
    ));
    expect(resB1.ok).toBe(true);
    expect(resB1.peerSessionId).toBe('peer-mac-a');
    expect(resB1.reply).toContain('prior=0');
    expect(resB1.messagesFromPeer).toHaveLength(1);
    expect(resB1.messagesFromPeer[0].text).toContain('Mid-turn progress for LinuxBox-B');

    // Turn 1 from C -> A must land in a SEPARATE local peer session on A (peer-dev-c, NOT peer-linux-b!)
    const resC1 = JSON.parse(await peerAgentAskTool.execute(
      { target: 'MacStudio-A', message: 'Check disk space' },
      { peerService: serviceC },
    ));
    expect(resC1.ok).toBe(true);
    expect(resC1.reply).toContain('prior=0');

    // Verify A created two completely isolated peer sessions: peer-linux-b and peer-dev-c
    const metaAForB = JSON.parse(readFileSync(join(yeaftDirA, 'sessions', 'peer-linux-b', 'session.json'), 'utf8'));
    const metaAForC = JSON.parse(readFileSync(join(yeaftDirA, 'sessions', 'peer-dev-c', 'session.json'), 'utf8'));
    expect(metaAForB.kind).toBe('peer');
    expect(metaAForB.peerMeta.peerInstanceId).toBe('linux-b');
    expect(metaAForC.kind).toBe('peer');
    expect(metaAForC.peerMeta.peerInstanceId).toBe('dev-c');

    // Turn 2 from B -> A sees B's prior messages (not C's)
    const resB2 = JSON.parse(await peerAgentAskTool.execute(
      { target: 'MacStudio-A', message: 'Also list skills' },
      { peerService: serviceB },
    ));
    expect(resB2.ok).toBe(true);
    expect(resB2.reply).toContain('prior=3');

    // Verify loadSession received `workDir` (not `cwd`) and shutdown() ran every time
    expect(loadSessionCalls).toHaveLength(3);
    expect(loadSessionCalls[0].workDir).toBe(tmpRoot);
    expect(shutdownCount).toBe(3);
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
