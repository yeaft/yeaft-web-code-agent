/** HTTP keeps its existing URL semantics. Only explicit WS URLs opt in. */
export function responsesSocketUrl(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!/^wss?:/i.test(raw)) return null;
  const url = URL.parse(raw);
  if (!url || !/^wss?:\/\//i.test(raw) || url.username || url.password || /[?#]/.test(raw)) {
    throw new Error('Invalid Responses WebSocket URL. Use a base URL without credentials, query or fragment.');
  }
  if (url.protocol === 'ws:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) {
    throw new Error('Use wss:// for remote providers. ws:// is only allowed on loopback.');
  }
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/responses') ? path : `${path}/responses`;
  return url.href;
}
