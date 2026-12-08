import { CONFIG } from '../config.js';
import { userDb } from '../database.js';
import { isTokenRevoked } from './token.js';

function normalizeAuthoritativeRole(rawRole) {
  return rawRole === 'admin' ? 'admin' : (rawRole === 'pro' ? 'pro' : 'user');
}

/**
 * Resolve the client's current authoritative role from the user store when
 * available, keeping `client.role` synchronized so role downgrades take effect
 * on already-connected WebSockets without waiting for reconnect.
 */
export function resolveAuthoritativeClientRole(client, { skipAuth = CONFIG.skipAuth, getUser = null } = {}) {
  if (!client) return null;
  if (skipAuth) return client.role || 'admin';
  const lookup = typeof getUser === 'function'
    ? getUser
    : (typeof userDb?.get === 'function' ? id => userDb.get(id) : null);
  if (client.userId && lookup) {
    try {
      const record = lookup(client.userId);
      if (record && typeof record.role === 'string' && record.role) {
        const nextRole = normalizeAuthoritativeRole(record.role);
        client.role = nextRole;
        return nextRole;
      }
    } catch { /* fall through to cached role if lookup unavailable */ }
  }
  return client.role ?? null;
}

/** Recheck a registered browser session without re-verifying a JWT on every frame. */
export function isClientSessionValid(client, { skipAuth = CONFIG.skipAuth, isActive = id => userDb.isActive(id), getUser = null } = {}) {
  if (!client?.authenticated) return false;
  if (skipAuth) return true;
  if (client.authToken && (isTokenRevoked(client.authToken, client.authSessionId, client.authIssuedAt) || client.authExpiresAt <= Date.now())) {
    client.authenticated = false;
    client.ws.close(1008, 'Session no longer valid');
    return false;
  }
  if (!client.userId || !isActive(client.userId)) return false;
  resolveAuthoritativeClientRole(client, { skipAuth, getUser });
  return true;
}
