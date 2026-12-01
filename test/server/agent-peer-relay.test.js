import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import { agents } from '../../server/context.js';
import { CONFIG } from '../../server/config.js';
import {
  handleAgentPeer,
  notifyPeersOfDisconnect,
  MAX_PEER_ENVELOPE_BOX_CHARS,
} from '../../server/handlers/agent-peer.js';
import { generatePeerKeyPair } from '../../agent/peer/crypto.js';

function createMockAgent({ id, name, ownerId, peerPublicKey, open = true }) {
  const sent = [];
  const agent = {
    name,
    instanceId: id,
    workDir: `/work/${name}`,
    platform: 'linux',
    version: '1.0.0',
    status: 'ready',
    capabilities: ['peer_agent_collab', 'plaintext-ok'],
    ownerId,
    peerPublicKey,
    encryptOutbound: false,
    ws: {
      readyState: open ? WebSocket.OPEN : WebSocket.CLOSED,
      send(raw) {
        sent.push(JSON.parse(raw));
      },
    },
  };
  agents.set(id, agent);
  return { agent, sent };
}

describe('server/handlers/agent-peer', () => {
  const originalSkipAuth = CONFIG.skipAuth;

  beforeEach(() => {
    agents.clear();
    CONFIG.skipAuth = false;
  });

  afterEach(() => {
    agents.clear();
    CONFIG.skipAuth = originalSkipAuth;
  });

  it('lists only online agents belonging to the same owner and excludes self', async () => {
    const keyA = generatePeerKeyPair().publicKeyBase64;
    const keyB = generatePeerKeyPair().publicKeyBase64;
    const keyC = generatePeerKeyPair().publicKeyBase64;

    const a = createMockAgent({ id: 'u1:agent-a', name: 'AgentA', ownerId: 'user-1', peerPublicKey: keyA });
    createMockAgent({ id: 'u1:agent-b', name: 'AgentB', ownerId: 'user-1', peerPublicKey: keyB });
    createMockAgent({ id: 'u2:agent-c', name: 'AgentC', ownerId: 'user-2', peerPublicKey: keyC });
    createMockAgent({ id: 'u1:agent-offline', name: 'AgentOff', ownerId: 'user-1', peerPublicKey: keyB, open: false });

    const handled = await handleAgentPeer('u1:agent-a', a.agent, {
      type: 'peer_list_request',
      requestId: 'req-1',
    });
    expect(handled).toBe(true);
    expect(a.sent).toHaveLength(1);
    expect(a.sent[0].type).toBe('peer_list_result');
    expect(a.sent[0].peers).toHaveLength(1);
    expect(a.sent[0].peers[0].agentId).toBe('u1:agent-b');
    expect(a.sent[0].peers[0].peerPublicKey).toBe(keyB);
  });

  it('relays peer_envelope between same-owner agents and overwrites spoofed sender fields', async () => {
    const keyA = generatePeerKeyPair().publicKeyBase64;
    const keyB = generatePeerKeyPair().publicKeyBase64;

    const a = createMockAgent({ id: 'u1:agent-a', name: 'AgentA', ownerId: 'user-1', peerPublicKey: keyA });
    const b = createMockAgent({ id: 'u1:agent-b', name: 'AgentB', ownerId: 'user-1', peerPublicKey: keyB });

    await handleAgentPeer('u1:agent-a', a.agent, {
      type: 'peer_envelope',
      requestId: 'req-2',
      kind: 'peer_exec',
      toAgentId: 'u1:agent-b',
      // Attempt to spoof sender identity
      fromAgentId: 'u1:spoofed',
      fromPublicKey: 'spoofed-key',
      nonce: 'abc-nonce',
      box: 'encrypted-box',
      ts: Date.now(),
    });

    expect(b.sent).toHaveLength(1);
    expect(b.sent[0].type).toBe('peer_envelope');
    expect(b.sent[0].fromAgentId).toBe('u1:agent-a');
    expect(b.sent[0].fromAgentName).toBe('AgentA');
    expect(b.sent[0].fromPublicKey).toBe(keyA);
    expect(b.sent[0].box).toBe('encrypted-box');
  });

  it('blocks cross-owner and ownerless peer_envelope in authenticated mode', async () => {
    const keyA = generatePeerKeyPair().publicKeyBase64;
    const keyC = generatePeerKeyPair().publicKeyBase64;
    const keyGlobal = generatePeerKeyPair().publicKeyBase64;

    const a = createMockAgent({ id: 'u1:agent-a', name: 'AgentA', ownerId: 'user-1', peerPublicKey: keyA });
    const c = createMockAgent({ id: 'u2:agent-c', name: 'AgentC', ownerId: 'user-2', peerPublicKey: keyC });
    const g1 = createMockAgent({ id: 'global:g1', name: 'Global1', ownerId: null, peerPublicKey: keyGlobal });
    const g2 = createMockAgent({ id: 'global:g2', name: 'Global2', ownerId: null, peerPublicKey: keyC });

    await handleAgentPeer('u1:agent-a', a.agent, {
      type: 'peer_envelope',
      requestId: 'req-cross',
      toAgentId: 'u2:agent-c',
      nonce: 'n1',
      box: 'b1',
    });
    expect(c.sent).toHaveLength(0);
    expect(a.sent[0]).toMatchObject({ type: 'peer_error', requestId: 'req-cross', code: 'peer_forbidden' });

    await handleAgentPeer('global:g1', g1.agent, {
      type: 'peer_envelope',
      requestId: 'req-global',
      toAgentId: 'global:g2',
      nonce: 'n2',
      box: 'b2',
    });
    expect(g2.sent).toHaveLength(0);
    expect(g1.sent[0]).toMatchObject({ type: 'peer_error', requestId: 'req-global', code: 'peer_forbidden' });
  });

  it('allows same-server peer relay in SKIP_AUTH mode and notifies peers on disconnect', async () => {
    CONFIG.skipAuth = true;
    const keyA = generatePeerKeyPair().publicKeyBase64;
    const keyB = generatePeerKeyPair().publicKeyBase64;

    const a = createMockAgent({ id: 'agent-a', name: 'AgentA', ownerId: null, peerPublicKey: keyA });
    const b = createMockAgent({ id: 'agent-b', name: 'AgentB', ownerId: null, peerPublicKey: keyB });

    await handleAgentPeer('agent-a', a.agent, {
      type: 'peer_envelope',
      requestId: 'req-skip',
      toAgentId: 'agent-b',
      nonce: 'n-skip',
      box: 'b-skip',
    });
    expect(b.sent).toHaveLength(1);

    agents.delete('agent-b');
    notifyPeersOfDisconnect('agent-b', b.agent);
    expect(a.sent.some(m => m.type === 'peer_offline' && m.agentId === 'agent-b')).toBe(true);
  });

  it('rejects oversized peer_envelope frames', async () => {
    const keyA = generatePeerKeyPair().publicKeyBase64;
    const keyB = generatePeerKeyPair().publicKeyBase64;

    const a = createMockAgent({ id: 'u1:agent-a', name: 'AgentA', ownerId: 'user-1', peerPublicKey: keyA });
    const b = createMockAgent({ id: 'u1:agent-b', name: 'AgentB', ownerId: 'user-1', peerPublicKey: keyB });

    await handleAgentPeer('u1:agent-a', a.agent, {
      type: 'peer_envelope',
      requestId: 'req-huge',
      toAgentId: 'u1:agent-b',
      nonce: 'n1',
      box: 'x'.repeat(MAX_PEER_ENVELOPE_BOX_CHARS + 1),
    });
    expect(b.sent).toHaveLength(0);
    expect(a.sent[0]).toMatchObject({ type: 'peer_error', requestId: 'req-huge', code: 'payload_too_large' });
  });
});
