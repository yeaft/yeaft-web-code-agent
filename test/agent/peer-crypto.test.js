import { describe, it, expect } from 'vitest';
import {
  generatePeerKeyPair,
  isValidPeerPublicKey,
  sealPeerPayload,
  openPeerPayload,
  PeerReplayGuard,
  PeerRequestDeduplicator,
} from '../../agent/peer/crypto.js';

describe('agent/peer/crypto', () => {
  it('generates valid 32-byte Curve25519 keypairs and rejects zero/low-order keys', async () => {
    const pair = generatePeerKeyPair();
    expect(pair.publicKey.length).toBe(32);
    expect(pair.secretKey.length).toBe(32);
    expect(isValidPeerPublicKey(pair.publicKeyBase64)).toBe(true);
    expect(isValidPeerPublicKey('not-a-valid-key')).toBe(false);
    expect(isValidPeerPublicKey('')).toBe(false);

    // All-zero low-order Curve25519 public key must be rejected
    const zeroKey = Buffer.alloc(32, 0).toString('base64');
    expect(isValidPeerPublicKey(zeroKey)).toBe(false);
    await expect(sealPeerPayload({ test: 1 }, zeroKey, pair.secretKey)).rejects.toThrow(/low-order|invalid/i);
  });

  it('seals and opens small and large (compressed) payloads end-to-end', async () => {
    const alice = generatePeerKeyPair();
    const bob = generatePeerKeyPair();

    const smallPayload = { kind: 'peer_exec', command: 'echo hello', cwd: '/tmp' };
    const sealedSmall = await sealPeerPayload(smallPayload, bob.publicKeyBase64, alice.secretKey);
    expect(sealedSmall.z).toBeUndefined();
    const openedSmall = await openPeerPayload(sealedSmall, alice.publicKeyBase64, bob.secretKey);
    expect(openedSmall).toEqual(smallPayload);

    const largePayload = {
      kind: 'peer_ask',
      message: 'config-data: ' + 'x'.repeat(2048),
    };
    const sealedLarge = await sealPeerPayload(largePayload, bob.publicKeyBase64, alice.secretKey);
    expect(sealedLarge.z).toBe(true);
    const openedLarge = await openPeerPayload(sealedLarge, alice.publicKeyBase64, bob.secretKey);
    expect(openedLarge).toEqual(largePayload);
  });

  it('rejects tampered ciphertext or wrong keys', async () => {
    const alice = generatePeerKeyPair();
    const bob = generatePeerKeyPair();
    const mallory = generatePeerKeyPair();

    const sealed = await sealPeerPayload({ secret: 'api-token-123' }, bob.publicKeyBase64, alice.secretKey);

    expect(await openPeerPayload(sealed, alice.publicKeyBase64, mallory.secretKey)).toBeNull();
    expect(await openPeerPayload(sealed, mallory.publicKeyBase64, bob.secretKey)).toBeNull();
    const tampered = { ...sealed, box: 'AAAA' + sealed.box.slice(4) };
    expect(await openPeerPayload(tampered, alice.publicKeyBase64, bob.secretKey)).toBeNull();
  });

  it('rejects replayed nonces, out-of-window timestamps, and never evicts active nonces', () => {
    const guard = new PeerReplayGuard({ windowMs: 60_000, maxEntriesPerPeer: 2 });
    const now = 1_700_000_000_000;

    expect(guard.checkAndRecord('agent-a', 'nonce-1', now, now)).toEqual({ ok: true });
    expect(guard.checkAndRecord('agent-a', 'nonce-1', now, now + 1000)).toEqual({
      ok: false,
      reason: 'replayed_nonce',
    });
    expect(guard.checkAndRecord('agent-a', 'nonce-2', now, now + 2000)).toEqual({ ok: true });
    // Bucket full with active nonces: must reject instead of evicting nonce-1
    expect(guard.checkAndRecord('agent-a', 'nonce-3', now, now + 3000)).toEqual({
      ok: false,
      reason: 'replay_cache_saturated',
    });
    expect(guard.checkAndRecord('agent-a', 'nonce-1', now, now + 4000)).toEqual({
      ok: false,
      reason: 'replayed_nonce',
    });
    // Different sender has independent bucket
    expect(guard.checkAndRecord('agent-b', 'nonce-1', now, now + 4000)).toEqual({ ok: true });
    // Stale timestamp outside window
    expect(guard.checkAndRecord('agent-b', 'nonce-2', now - 120_000, now)).toEqual({
      ok: false,
      reason: 'timestamp_out_of_window',
    });
  });

  it('atomically deduplicates inbound request IDs per sender', () => {
    const dedup = new PeerRequestDeduplicator({ ttlMs: 60_000 });
    const now = 1_700_000_000_000;
    expect(dedup.claim('agent-a', 'req-1', now)).toBe(true);
    expect(dedup.claim('agent-a', 'req-1', now + 100)).toBe(false);
    expect(dedup.claim('agent-b', 'req-1', now + 100)).toBe(true);
  });
});
