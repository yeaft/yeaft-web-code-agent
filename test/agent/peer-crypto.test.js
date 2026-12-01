import { describe, it, expect } from 'vitest';
import {
  generatePeerKeyPair,
  isValidPeerPublicKey,
  sealPeerPayload,
  openPeerPayload,
  PeerReplayGuard,
} from '../../agent/peer/crypto.js';

describe('agent/peer/crypto', () => {
  it('generates valid 32-byte Curve25519 keypairs', () => {
    const pair = generatePeerKeyPair();
    expect(pair.publicKey.length).toBe(32);
    expect(pair.secretKey.length).toBe(32);
    expect(isValidPeerPublicKey(pair.publicKeyBase64)).toBe(true);
    expect(isValidPeerPublicKey('not-a-valid-key')).toBe(false);
    expect(isValidPeerPublicKey('')).toBe(false);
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

    // Wrong recipient secret key
    expect(await openPeerPayload(sealed, alice.publicKeyBase64, mallory.secretKey)).toBeNull();
    // Wrong sender public key
    expect(await openPeerPayload(sealed, mallory.publicKeyBase64, bob.secretKey)).toBeNull();
    // Tampered ciphertext
    const tampered = { ...sealed, box: 'AAAA' + sealed.box.slice(4) };
    expect(await openPeerPayload(tampered, alice.publicKeyBase64, bob.secretKey)).toBeNull();
  });

  it('rejects replayed nonces and out-of-window timestamps', () => {
    const guard = new PeerReplayGuard({ windowMs: 60_000, maxEntries: 10 });
    const now = 1_700_000_000_000;

    expect(guard.checkAndRecord('agent-a', 'nonce-1', now, now)).toEqual({ ok: true });
    expect(guard.checkAndRecord('agent-a', 'nonce-1', now, now + 1000)).toEqual({
      ok: false,
      reason: 'replayed_nonce',
    });
    // Different sender with same nonce is distinct
    expect(guard.checkAndRecord('agent-b', 'nonce-1', now, now + 1000)).toEqual({ ok: true });
    // Stale timestamp outside window
    expect(guard.checkAndRecord('agent-a', 'nonce-2', now - 120_000, now)).toEqual({
      ok: false,
      reason: 'timestamp_out_of_window',
    });
  });
});
