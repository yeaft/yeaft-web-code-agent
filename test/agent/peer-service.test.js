import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { WebSocket } from 'ws';
import { agents } from '../../server/context.js';
import { CONFIG } from '../../server/config.js';
import { handleAgentPeer, notifyPeersOfDisconnect } from '../../server/handlers/agent-peer.js';
import { PeerService } from '../../agent/peer/service.js';
import {
  appendPeerSessionEntry,
  loadPeerSessionHistory,
} from '../../agent/peer/peer-session.js';
import {
  peerAgentListTool,
  peerAgentAskTool,
  peerAgentExecTool,
  peerSendMessageTool,
} from '../../agent/yeaft/tools/peer-agents.js';
import { resolveActiveToolNames } from '../../agent/yeaft/tools/activation.js';

function wireTwoAgentsWithServer({ yeaftDirA, yeaftDirB, workDirA, workDirB, runPeerTurnA }) {
  const wireLog = [];
  let serviceA;
  let serviceB;

  const makeRelaySender = (fromId) => (msg) => {
    wireLog.push({ from: fromId, msg });
    const agentRecord = agents.get(fromId);
    queueMicrotask(() => {
      void handleAgentPeer(fromId, agentRecord, msg);
    });
  };

  serviceA = new PeerService({
    sendToServer: makeRelaySender('u1:agent-a'),
    getSelfAgentId: () => 'u1:agent-a',
    getSelfAgentName: () => 'MacStudio-A',
    getYeaftDir: () => yeaftDirA,
    getWorkDir: () => workDirA,
    runPeerTurnImpl: runPeerTurnA,
  });

  serviceB = new PeerService({
    sendToServer: makeRelaySender('u1:agent-b'),
    getSelfAgentId: () => 'u1:agent-b',
    getSelfAgentName: () => 'LinuxBox-B',
    getYeaftDir: () => yeaftDirB,
    getWorkDir: () => workDirB,
  });

  agents.set('u1:agent-a', {
    name: 'MacStudio-A',
    instanceId: 'mac-a',
    workDir: workDirA,
    platform: process.platform,
    version: '1.0.0',
    status: 'ready',
    capabilities: ['peer_agent_collab', 'plaintext-ok'],
    ownerId: 'owner-42',
    peerPublicKey: serviceA.getPublicKeyBase64(),
    encryptOutbound: false,
    ws: {
      readyState: WebSocket.OPEN,
      send(raw) {
        const parsed = JSON.parse(raw);
        wireLog.push({ to: 'u1:agent-a', msg: parsed });
        void serviceA.handleIncomingMessage(parsed);
      },
    },
  });

  agents.set('u1:agent-b', {
    name: 'LinuxBox-B',
    instanceId: 'linux-b',
    workDir: workDirB,
    platform: process.platform,
    version: '1.0.0',
    status: 'ready',
    capabilities: ['peer_agent_collab', 'plaintext-ok'],
    ownerId: 'owner-42',
    peerPublicKey: serviceB.getPublicKeyBase64(),
    encryptOutbound: false,
    ws: {
      readyState: WebSocket.OPEN,
      send(raw) {
        const parsed = JSON.parse(raw);
        wireLog.push({ to: 'u1:agent-b', msg: parsed });
        void serviceB.handleIncomingMessage(parsed);
      },
    },
  });

  return { serviceA, serviceB, wireLog };
}

describe('Agent-to-Agent E2E Peer Collaboration', () => {
  const originalSkipAuth = CONFIG.skipAuth;
  let tmpRoot;
  let yeaftDirA;
  let yeaftDirB;

  beforeEach(() => {
    agents.clear();
    CONFIG.skipAuth = false;
    tmpRoot = mkdtempSync(join(tmpdir(), 'yeaft-peer-test-'));
    yeaftDirA = join(tmpRoot, 'yeaft-a');
    yeaftDirB = join(tmpRoot, 'yeaft-b');
  });

  afterEach(() => {
    agents.clear();
    CONFIG.skipAuth = originalSkipAuth;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('discovers peers and runs E2E-encrypted remote shell commands via PeerAgentExec', async () => {
    const { serviceB, wireLog } = wireTwoAgentsWithServer({
      yeaftDirA,
      yeaftDirB,
      workDirA: tmpRoot,
      workDirB: tmpRoot,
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

    // Verify Server relay never saw plaintext command or output on the wire
    const envelopeFrames = wireLog.filter(entry => entry.msg?.type === 'peer_envelope');
    expect(envelopeFrames.length).toBeGreaterThanOrEqual(2);
    for (const frame of envelopeFrames) {
      expect(JSON.stringify(frame.msg)).not.toContain(secretMarker);
      expect(typeof frame.msg.box).toBe('string');
      expect(typeof frame.msg.nonce).toBe('string');
    }
  });

  it('runs multi-turn PeerAgentAsk in a dedicated Peer Session with bidirectional PeerSendMessage', async () => {
    const seenHistoryLengths = [];
    const { serviceB } = wireTwoAgentsWithServer({
      yeaftDirA,
      yeaftDirB,
      workDirA: tmpRoot,
      workDirB: tmpRoot,
      runPeerTurnA: async ({ yeaftDir, peerSessionId, peerInfo, message, requestId, sendPeerMessage }) => {
        const sessionsRoot = join(yeaftDir, 'sessions');
        const history = loadPeerSessionHistory(sessionsRoot, peerSessionId);
        seenHistoryLengths.push(history.length);

        appendPeerSessionEntry(sessionsRoot, peerSessionId, peerInfo, {
          from: `peer:${peerInfo.agentId}`,
          role: 'user',
          text: message,
          meta: { peerDirection: 'inbound', requestId, kind: 'peer_ask' },
        });

        // Responder proactively sends an intermediate message back to initiator via PeerSendMessage tool
        await peerSendMessageTool.execute(
          { text: `Progress from A: received "${message}"`, kind: 'progress' },
          {
            peerTurnContext: {
              peerAgentId: peerInfo.agentId,
              peerSessionId,
              requestId,
              sendMessage: sendPeerMessage,
            },
          },
        );

        const reply = `Reply from A (prior messages=${history.length}): handled "${message}"`;
        appendPeerSessionEntry(sessionsRoot, peerSessionId, peerInfo, {
          from: 'local-agent',
          role: 'assistant',
          text: reply,
          meta: { peerDirection: 'outbound', requestId, kind: 'peer_reply' },
        });
        return { reply, peerSessionId };
      },
    });

    // Turn 1
    const raw1 = await peerAgentAskTool.execute(
      { target: 'MacStudio-A', message: 'Export your MCP config summary' },
      { peerService: serviceB },
    );
    const res1 = JSON.parse(raw1);
    expect(res1.ok).toBe(true);
    expect(res1.peerSessionId).toBe('peer-mac-a');
    expect(res1.reply).toContain('prior messages=0');
    expect(res1.messagesFromPeer).toHaveLength(1);
    expect(res1.messagesFromPeer[0].text).toContain('Progress from A: received "Export your MCP config summary"');

    // Verify dedicated Peer Session metadata on both Agents
    const metaB = JSON.parse(readFileSync(join(yeaftDirB, 'sessions', 'peer-mac-a', 'session.json'), 'utf8'));
    expect(metaB.kind).toBe('peer');
    expect(metaB.peerMeta.peerAgentName).toBe('MacStudio-A');

    const metaA = JSON.parse(readFileSync(join(yeaftDirA, 'sessions', 'peer-mac-a', 'session.json'), 'utf8'));
    expect(metaA.kind).toBe('peer');
    expect(metaA.peerMeta.peerAgentName).toBe('LinuxBox-B');

    // Turn 2 reuses the same Peer Session and sees Turn 1 history
    const raw2 = await peerAgentAskTool.execute(
      { target: 'MacStudio-A', message: 'Now include the skills list too' },
      { peerService: serviceB },
    );
    const res2 = JSON.parse(raw2);
    expect(res2.ok).toBe(true);
    expect(seenHistoryLengths).toEqual([0, 3]); // user + mid-turn peer_message + assistant reply
    expect(res2.reply).toContain('prior messages=3');
  });

  it('prevents infinite peer call loops via hopChain and fails fast on peer disconnect', async () => {
    const { serviceB } = wireTwoAgentsWithServer({
      yeaftDirA,
      yeaftDirB,
      workDirA: tmpRoot,
      workDirB: tmpRoot,
      runPeerTurnA: () => new Promise(() => {}), // never resolves
    });

    // Loop prevention
    await expect(
      serviceB.askPeer({
        target: 'MacStudio-A',
        message: 'loop test',
        hopChain: ['u1:agent-a'],
      }),
    ).rejects.toThrow(/loop detected/i);

    // Fail-fast on disconnect
    const pendingAsk = serviceB.askPeer({
      target: 'MacStudio-A',
      message: 'long running task',
      timeoutMs: 30_000,
    });
    await new Promise(r => setTimeout(r, 20));
    const agentA = agents.get('u1:agent-a');
    agents.delete('u1:agent-a');
    notifyPeersOfDisconnect('u1:agent-a', agentA);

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
