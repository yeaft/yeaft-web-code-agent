import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

const RECENT_MS = 2 * 60_000;
const MAX_SOURCES = 32;
const CURL_TLS_CODES = new Set([35, 51, 58, 59, 60, 64, 66, 77, 80, 82, 83, 90, 91]);
const CURL_NETWORK_CODES = new Set([7, 16, 18, 52, 55, 56, 92, 95, 96]);
const TLS_CODE = /^(?:CERT_[A-Z_]+|ERR_TLS_[A-Z_]+|ERR_SSL_[A-Z_]+|UNABLE_TO_(?:VERIFY_LEAF_SIGNATURE|GET_ISSUER_CERT(?:_LOCALLY)?)|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)$/;
const TLS_TEXT = /\b(?:SSL(?:\/TLS)? alert handshake failure|SSLV3_ALERT_HANDSHAKE_FAILURE|SSL certificate problem|SSL peer certificate|TLS handshake (?:failed|failure|error)|SSL connect error|SSL connection could not be established|SSL_ERROR_[A-Z_]+|CERTIFICATE_VERIFY_FAILED|certificate verify failed|self[- ]signed certificate|unable to get local issuer certificate|problem with the SSL CA cert|could not establish trust relationship for the SSL\/TLS secure channel)\b/i;
const CONNECT_TIMEOUT = /\b(?:connection timed out|connect(?:ion)? timeout|connect ETIMEDOUT|ConnectTimeout(?:Error)?|connect to [^\r\n]{0,512}(?:timed out|\btimeout\b))\b/i;
const NETWORK_TEXT = /\b(?:failed to connect|unable to connect to the remote server|connection refused|connection reset by peer|network is unreachable|no route to host|empty reply from server|failed sending network data|Recv failure|Send failure|remote (?:end closed connection|host closed the connection))\b/i;
const DNS_TEXT = /\b(?:name or service not known|temporary failure in name resolution|NameResolutionError|nodename nor servname provided|remote name could not be resolved|no such host is known|getaddrinfo failed)\b/i;
const HOST_TOKEN = '(\\[[0-9a-f:.]+\\]|[a-z0-9.-]+)(?=:(?:[0-9]+(?:[ \\t,)]|$)|[ \\t]|$)|[ \\t\'"),]|$)';
const DNS_HOST = new RegExp(`\\b(?:could not resolve (proxy|host):[ \\t]*|could not resolve (?:hostname )|the remote name could not be resolved: ['"]?)${HOST_TOKEN}`, 'i');
const CONNECT_HOST = new RegExp(`\\b(?:failed to connect to |couldn't connect to server at |ssh: connect to host )${HOST_TOKEN}`, 'i');

// Only recognize tool/error signatures. A bare exit code, generic timeout,
// package warning, or words appearing in application output are not evidence.
function diagnostic(line) {
  const curl = /^curl(?:\.exe)?: \((\d{1,3})\) (.*)$/i.exec(line);
  if (curl) {
    const code = Number(curl[1]);
    const message = curl[2];
    if ([5, 6].includes(code) && /^could not resolve (?:proxy|host):/i.test(message)) return ['dns', message];
    if (CURL_TLS_CODES.has(code)) return ['tls', message];
    if ([7, 28].includes(code) && CONNECT_TIMEOUT.test(message)) return ['connection_timeout', message];
    if (code === 28 && /^(?:operation|request) timed out\b/i.test(message)) return ['network_timeout', message];
    if (CURL_NETWORK_CODES.has(code)) return ['network', message];
    return null;
  }

  if (/^npm (?:ERR!|error) code ERR_SSL_SSL\/TLS_ALERT_HANDSHAKE_FAILURE$/i.test(line)) return ['tls', ''];
  const npm = /^npm (?:ERR!|error) code ([A-Z][A-Z0-9_]*)[ \t]*$/i.exec(line);
  if (npm) {
    const code = npm[1].toUpperCase();
    if (TLS_CODE.test(code)) return ['tls', ''];
    if (/^(?:EAI_AGAIN|ENOTFOUND|EAI_NONAME)$/.test(code)) return ['dns', ''];
    if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return ['network_timeout', ''];
    if (/^(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENETUNREACH|EHOSTUNREACH)$/.test(code)) return ['network', ''];
    return null;
  }

  const tool = /^(?:fatal: unable to access ['"]([^'"\s]+)['"]:[ \t]*|npm (?:ERR!|error) request to (https?:\/\/[^\s]+) failed, reason: |npm (?:ERR!|error) network |ERROR: Could not install packages due to an OSError: |(?:[\w.]+\.)?(?:SSLCertVerificationError|SSLError|ConnectionError|ConnectTimeout(?:Error)?|NameResolutionError|gaierror): |(?:Invoke-WebRequest|Invoke-RestMethod|curl)[ \t]*:[ \t]*|ssh: (?:connect to host |Could not resolve hostname ))/i.exec(line);
  const socket = /^(?:Error: )?(?:getaddrinfo (?:ENOTFOUND|EAI_AGAIN|EAI_NONAME)(?:[ \t]|$)|connect (?:ETIMEDOUT|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH)(?:[ \t]|$)|read ECONNRESET(?:[ \t]|$))/i.test(line);
  if (!tool && !socket) return null;
  // Do not match transport words in a URL, package name, or credential.
  const url = tool?.[1] || tool?.[2];
  const text = (url ? line.slice(tool[0].length) : line).replace(/https?:\/\/[^\s'"<>]+/gi, '');
  if (TLS_TEXT.test(text) || /^(?:ssl\.(?:SSLCertVerificationError|SSLError)|(?:requests\.exceptions\.|urllib3\.exceptions\.)SSLError):/.test(text)) return ['tls', text, url];
  if (DNS_HOST.test(text) || DNS_TEXT.test(text) || /\bgetaddrinfo (?:ENOTFOUND|EAI_AGAIN|EAI_NONAME)\b/.test(text)) return ['dns', text, url];
  if (CONNECT_TIMEOUT.test(text)) return ['connection_timeout', text, url];
  if (NETWORK_TEXT.test(text) || /\b(?:connect (?:ECONNREFUSED|ENETUNREACH|EHOSTUNREACH)|read ECONNRESET)\b/.test(text)) return ['network', text, url];
  return null;
}

function normalizedHost(host) {
  if (!host || host.length > 254) return undefined;
  const lowered = host.toLowerCase().replace(/\.$/, '');
  if (/^\[[a-f0-9:.]+\]$/.test(lowered)) return URL.parse(`http://${lowered}`)?.hostname;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(lowered)) return undefined;
  return lowered;
}

function urlHost(raw) {
  // URL parsing (not string slicing) keeps userinfo out of the key. Reject
  // ambiguous backslash authorities rather than guessing shell/URL semantics.
  if (!raw || raw.includes('\\')) return undefined;
  return normalizedHost(URL.parse(raw)?.hostname);
}

function diagnosticSource(text, url) {
  const dns = DNS_HOST.exec(text);
  if (dns) return { role: dns[1]?.toLowerCase() === 'proxy' ? 'proxy' : 'host', host: normalizedHost(dns[2]) };
  const connect = CONNECT_HOST.exec(text);
  const nodeDns = /\bgetaddrinfo (?:ENOTFOUND|EAI_AGAIN|EAI_NONAME)[ \t]+([^ \t\r\n]+)[ \t]*$/.exec(text);
  // Do not accidentally assign an unidentified proxy failure to the command URL.
  if (/\bcould not resolve proxy:/i.test(text)) return { role: 'proxy' };
  const host = normalizedHost(connect?.[1] || nodeDns?.[1]) || urlHost(url);
  return host ? { role: 'host', host } : undefined;
}

function commandSource(command) {
  let host;
  for (const [raw] of command.matchAll(/\bhttps?:\/\/[^\s'"<>|`]+/gi)) {
    const next = urlHost(raw);
    if (!next || (host && next !== host)) return undefined;
    host = next;
  }
  return host;
}

function recordFailure(turnTools, source, now) {
  if (!source?.host) return false;
  const failures = turnTools.networkFailures ??= new Map();
  // No host/URL, shell command, or process text is stored or copied into hints.
  const key = createHash('sha256').update(`${source.role}:${source.host}`).digest('hex');
  for (const [sourceKey, at] of failures) {
    if (now < at || now - at >= RECENT_MS) failures.delete(sourceKey);
  }
  const recent = failures.has(key);
  failures.delete(key);
  failures.set(key, now);
  if (failures.size > MAX_SOURCES) failures.delete(failures.keys().next().value);
  return recent;
}

const LABEL = {
  tls: 'TLS', dns: 'DNS', connection_timeout: 'connection timeout',
  network_timeout: 'network timeout', network: 'network I/O',
};

/** Classify a confirmed nonzero foreground exit; no network I/O or replay. */
export function bashNetworkFailure(command, result, turnTools) {
  if (!turnTools || !Number.isInteger(result.exitCode) || result.exitCode === 0 || result.timedOut || result.terminationError) return undefined;
  let kind;
  let source;
  let ambiguous = false;
  for (const rawLine of stripVTControlCharacters(result.stderr ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const evidence = diagnostic(line);
    if (!evidence) continue;
    const [category, text, url] = evidence;
    kind = category;
    const nextSource = diagnosticSource(text, url);
    if (nextSource && source && (nextSource.host !== source.host || nextSource.role !== source.role)) ambiguous = true;
    if (nextSource) source = nextSource;
  }
  if (!kind) return undefined;

  // A single explicit destination is a fallback only, not proof of which
  // upstream failed (shell composition, redirects and proxies can intervene).
  const recent = !ambiguous && recordFailure(turnTools, source || { role: 'host', host: commandSource(command) }, Date.now());
  return {
    networkFailure: { kind, ...(recent ? { recent: true } : {}) },
    hint: [
      `The command reported a ${LABEL[kind]} failure.`,
      recent ? 'The apparent source has already failed recently in this query.' : '',
      'Check local caches or existing artifacts first. If fresh evidence is essential and authorized, use one short, bounded, read-only probe with normal TLS verification.',
      'Do not blindly retry or bypass TLS checks; inspect possible side effects.',
    ].filter(Boolean).join(' '),
  };
}
