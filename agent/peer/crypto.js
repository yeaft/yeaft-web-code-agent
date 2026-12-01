/**
 * agent/peer/crypto.js — End-to-end authenticated encryption, low-order key
 * rejection, bounded decompression, replay guard, and request deduplication
 * for Agent-to-Agent (peer) communication.
 *
 * Uses TweetNaCl box (Curve25519 ECDH + XSalsa20-Poly1305 AEAD).
 * Rejects low-order Curve25519 public keys that produce an all-zero shared
 * secret before performing symmetric encryption/decryption.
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
const SECRET_KEY_BYTES = tweetnacl.box.secretKeyLength; // 32
const NONCE_BYTES = tweetnacl.box.nonceLength; // 24

export const MAX_PEER_DECOMPRESSED_BYTES = 4 * 1024 * 1024; // 4 MiB gunzip cap
export const DEFAULT_REPLAY_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_NONCES_PER_PEER = 1024;
export const DEFAULT_MAX_PEERS_TRACKED = 256;

/**
 * Constant-time check whether a byte array is all zeros.
 * Used to reject low-order Curve25519 keys that yield a zero shared secret.
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
function isAllZero(bytes) {
  let acc = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    acc |= bytes[i];
  }
  return acc === 0;
}

/**
 * Derive a Curve25519 shared key via X25519 and reject all-zero shared secrets.
 * @param {Uint8Array} publicKey
 * @param {Uint8Array} secretKey
 * @returns {Uint8Array|null}
 */
function deriveSharedKey(publicKey, secretKey) {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== PUBLIC_KEY_BYTES) return null;
  if (!(secretKey instanceof Uint8Array) || secretKey.length !== SECRET_KEY_BYTES) return null;
  // Reject low-order Curve25519 points whose raw X25519 DH output is all zeros
  // BEFORE HSalsa20 key derivation inside tweetnacl.box.before().
  const rawShared = tweetnacl.scalarMult(secretKey, publicKey);
  if (isAllZero(rawShared)) return null;
  return tweetnacl.box.before(publicKey, secretKey);
}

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
 * Validate that a value is a base64-encoded 32-byte non-zero Curve25519 public key.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidPeerPublicKey(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return false;
  try {
    const decoded = decodeBase64(trimmed);
    return decoded instanceof Uint8Array
      && decoded.length === PUBLIC_KEY_BYTES
      && !isAllZero(decoded);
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
  const sharedKey = deriveSharedKey(recipientKey, senderSecretKey);
  if (!sharedKey) {
    throw new Error('Invalid or low-order Curve25519 peer key');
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

  const boxed = tweetnacl.box.after(plaintext, nonce, sharedKey);
  const result = {
    nonce: encodeBase64(nonce),
    box: encodeBase64(boxed),
  };
  if (compressed) result.z = true;
  return result;
}

/**
 * Verify and decrypt an incoming peer payload.
 * Enforces Curve25519 non-zero shared secret and bounded gunzip output.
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
    const sharedKey = deriveSharedKey(senderKey, recipientSecretKey);
    if (!sharedKey) return null;

    const nonce = decodeBase64(sealed.nonce);
    if (nonce.length !== NONCE_BYTES) return null;
    const ciphertext = decodeBase64(sealed.box);

    const opened = tweetnacl.box.open.after(ciphertext, nonce, sharedKey);
    if (!opened) return null;

    if (sealed.z) {
      const decompressed = await gunzip(Buffer.from(opened), {
        maxOutputLength: MAX_PEER_DECOMPRESSED_BYTES,
      });
      return JSON.parse(decompressed.toString('utf8'));
    }
    if (opened.byteLength > MAX_PEER_DECOMPRESSED_BYTES) return null;
    return JSON.parse(encodeUTF8(opened));
  } catch {
    return null;
  }
}

/**
 * Per-peer replay protection for authenticated peer envelopes.
 * Must only be invoked AFTER cryptographic verification of the envelope.
 * Never evicts still-valid nonces within the replay window; if a peer saturates
 * its active window bucket, further messages are rejected until entries expire.
 */
export class PeerReplayGuard {
  constructor({
    windowMs = DEFAULT_REPLAY_WINDOW_MS,
    maxEntriesPerPeer = DEFAULT_MAX_NONCES_PER_PEER,
    maxPeers = DEFAULT_MAX_PEERS_TRACKED,
  } = {}) {
    this.windowMs = windowMs;
    this.maxEntriesPerPeer = maxEntriesPerPeer;
    this.maxPeers = maxPeers;
    /** @type {Map<string, Map<string, number>>} */
    this.buckets = new Map();
  }

  /**
   * Check and record an authenticated (fromAgentId, nonce, ts).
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

    let bucket = this.buckets.get(fromAgentId);
    if (bucket) {
      this.#pruneBucket(bucket, now);
    } else {
      this.#pruneEmptyBuckets(now);
      if (this.buckets.size >= this.maxPeers) {
        return { ok: false, reason: 'replay_peer_limit_reached' };
      }
      bucket = new Map();
      this.buckets.set(fromAgentId, bucket);
    }

    if (bucket.has(nonce)) {
      return { ok: false, reason: 'replayed_nonce' };
    }
    if (bucket.size >= this.maxEntriesPerPeer) {
      return { ok: false, reason: 'replay_cache_saturated' };
    }

    bucket.set(nonce, now);
    return { ok: true };
  }

  clear() {
    this.buckets.clear();
  }

  #pruneBucket(bucket, now) {
    const cutoff = now - this.windowMs;
    for (const [nonce, recordedAt] of bucket) {
      if (recordedAt < cutoff) {
        bucket.delete(nonce);
      } else {
        break;
      }
    }
  }

  #pruneEmptyBuckets(now) {
    for (const [peerId, bucket] of this.buckets) {
      this.#pruneBucket(bucket, now);
      if (bucket.size === 0) {
        this.buckets.delete(peerId);
      }
    }
  }
}

/**
 * Atomic request-ID deduplicator for state-changing inbound peer RPCs
 * (`peer_ask`, `peer_exec`). Prevents duplicate execution of the same
 * `(fromAgentId, requestId)` within the TTL window.
 */
export class PeerRequestDeduplicator {
  constructor({ ttlMs = DEFAULT_REPLAY_WINDOW_MS * 2, maxEntriesPerPeer = 1024 } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntriesPerPeer = maxEntriesPerPeer;
    /** @type {Map<string, Map<string, number>>} */
    this.buckets = new Map();
  }

  /**
   * Atomically claim a `(fromAgentId, requestId)` for execution.
   * Returns `false` if this requestId was already accepted.
   * @param {string} fromAgentId
   * @param {string} requestId
   * @param {number} [now]
   * @returns {boolean}
   */
  claim(fromAgentId, requestId, now = Date.now()) {
    if (!fromAgentId || !requestId) return false;
    let bucket = this.buckets.get(fromAgentId);
    if (!bucket) {
      bucket = new Map();
      this.buckets.set(fromAgentId, bucket);
    }
    const cutoff = now - this.ttlMs;
    for (const [id, recordedAt] of bucket) {
      if (recordedAt < cutoff) bucket.delete(id);
      else break;
    }
    if (bucket.has(requestId)) return false;
    if (bucket.size >= this.maxEntriesPerPeer) return false;
    bucket.set(requestId, now);
    return true;
  }

  clear() {
    this.buckets.clear();
  }
}
