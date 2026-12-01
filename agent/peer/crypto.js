/**
 * agent/peer/crypto.js — End-to-end authenticated encryption & replay guard
 * for Agent-to-Agent (peer) communication.
 *
 * Uses TweetNaCl box (Curve25519 ECDH + XSalsa20-Poly1305 AEAD).
 * Each Agent generates an ephemeral Curve25519 keypair per connection so that:
 *   - Peer payloads are end-to-end encrypted and authenticated between Agents.
 *   - The Server only sees routing metadata and cannot read or tamper with
 *     peer conversation content, commands, outputs, or config data.
 *   - Replay attacks are rejected via bounded timestamp window + nonce cache.
 */

import tweetnacl from 'tweetnacl';
import tweetnaclUtil from 'tweetnacl-util';
import zlib from 'zlib';
import { promisify } from 'util';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const { encodeBase64, decodeBase64, encodeUTF8, decodeUTF8 } = tweetnaclUtil;

const COMPRESS_THRESHOLD = 512;
const PUBLIC_KEY_BYTES = tweetnacl.box.publicKeyLength; // 32
const NONCE_BYTES = tweetnacl.box.nonceLength; // 24

export const DEFAULT_REPLAY_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_SEEN_NONCES = 4096;

/**
 * Generate a fresh Curve25519 keypair for Agent-to-Agent E2E encryption.
 * @returns {{ publicKey: Uint8Array, secretKey: Uint8Array, publicKeyBase64: string }}
 */
export function generatePeerKeyPair() {
  const pair = tweetnacl.box.keyPair();
  return {
    publicKey: pair.publicKey,
    secretKey: pair.secretKey,
    publicKeyBase64: encodeBase64(pair.publicKey),
  };
}

/**
 * Validate that a value is a base64-encoded 32-byte Curve25519 public key.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidPeerPublicKey(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const decoded = decodeBase64(value.trim());
    return decoded instanceof Uint8Array && decoded.length === PUBLIC_KEY_BYTES;
  } catch {
    return false;
  }
}

/**
 * Encrypt and authenticate a JSON payload for a peer Agent.
 *
 * @param {any} payload
 * @param {string|Uint8Array} recipientPublicKey
 * @param {Uint8Array} senderSecretKey
 * @returns {Promise<{ nonce: string, box: string, z?: boolean }>}
 */
export async function sealPeerPayload(payload, recipientPublicKey, senderSecretKey) {
  const recipientKey = typeof recipientPublicKey === 'string'
    ? decodeBase64(recipientPublicKey)
    : recipientPublicKey;
  if (!(recipientKey instanceof Uint8Array) || recipientKey.length !== PUBLIC_KEY_BYTES) {
    throw new Error('Invalid recipient peer public key');
  }
  if (!(senderSecretKey instanceof Uint8Array) || senderSecretKey.length !== tweetnacl.box.secretKeyLength) {
    throw new Error('Invalid sender peer secret key');
  }

  const nonce = tweetnacl.randomBytes(NONCE_BYTES);
  const jsonStr = JSON.stringify(payload);

  let plaintext;
  let compressed = false;
  if (jsonStr.length > COMPRESS_THRESHOLD) {
    const compressedBuf = await gzip(Buffer.from(jsonStr, 'utf8'));
    plaintext = new Uint8Array(compressedBuf);
    compressed = true;
  } else {
    plaintext = decodeUTF8(jsonStr);
  }

  const boxed = tweetnacl.box(plaintext, nonce, recipientKey, senderSecretKey);
  const result = {
    nonce: encodeBase64(nonce),
    box: encodeBase64(boxed),
  };
  if (compressed) result.z = true;
  return result;
}

/**
 * Verify and decrypt an incoming peer payload.
 *
 * @param {{ nonce: string, box: string, z?: boolean }} sealed
 * @param {string|Uint8Array} senderPublicKey
 * @param {Uint8Array} recipientSecretKey
 * @returns {Promise<any|null>}
 */
export async function openPeerPayload(sealed, senderPublicKey, recipientSecretKey) {
  try {
    if (!sealed || typeof sealed.nonce !== 'string' || typeof sealed.box !== 'string') {
      return null;
    }
    const senderKey = typeof senderPublicKey === 'string'
      ? decodeBase64(senderPublicKey)
      : senderPublicKey;
    if (!(senderKey instanceof Uint8Array) || senderKey.length !== PUBLIC_KEY_BYTES) {
      return null;
    }
    if (!(recipientSecretKey instanceof Uint8Array) || recipientSecretKey.length !== tweetnacl.box.secretKeyLength) {
      return null;
    }

    const nonce = decodeBase64(sealed.nonce);
    if (nonce.length !== NONCE_BYTES) return null;
    const ciphertext = decodeBase64(sealed.box);

    const opened = tweetnacl.box.open(ciphertext, nonce, senderKey, recipientSecretKey);
    if (!opened) return null;

    if (sealed.z) {
      const decompressed = await gunzip(Buffer.from(opened));
      return JSON.parse(decompressed.toString('utf8'));
    }
    return JSON.parse(encodeUTF8(opened));
  } catch {
    return null;
  }
}

/**
 * Replay protection for decrypted/incoming peer envelopes.
 * Rejects stale timestamps outside `windowMs` and duplicate (fromAgentId, nonce) pairs.
 */
export class PeerReplayGuard {
  constructor({ windowMs = DEFAULT_REPLAY_WINDOW_MS, maxEntries = DEFAULT_MAX_SEEN_NONCES } = {}) {
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
    /** @type {Map<string, number>} */
    this.seen = new Map();
  }

  /**
   * Check and record a peer envelope nonce + timestamp.
   * @param {string} fromAgentId
   * @param {string} nonce
   * @param {number} ts
   * @param {number} [now]
   * @returns {{ ok: boolean, reason?: string }}
   */
  checkAndRecord(fromAgentId, nonce, ts, now = Date.now()) {
    if (!fromAgentId || typeof fromAgentId !== 'string' || !nonce || typeof nonce !== 'string') {
      return { ok: false, reason: 'missing_identity_or_nonce' };
    }
    if (typeof ts !== 'number' || !Number.isFinite(ts)) {
      return { ok: false, reason: 'invalid_timestamp' };
    }
    if (Math.abs(now - ts) > this.windowMs) {
      return { ok: false, reason: 'timestamp_out_of_window' };
    }

    this.#prune(now);

    const key = `${fromAgentId}:${nonce}`;
    if (this.seen.has(key)) {
      return { ok: false, reason: 'replayed_nonce' };
    }

    this.seen.set(key, now);
    while (this.seen.size > this.maxEntries) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey === undefined) break;
      this.seen.delete(oldestKey);
    }
    return { ok: true };
  }

  clear() {
    this.seen.clear();
  }

  #prune(now) {
    const cutoff = now - this.windowMs;
    for (const [key, recordedAt] of this.seen) {
      if (recordedAt < cutoff) {
        this.seen.delete(key);
      } else {
        break;
      }
    }
  }
}
