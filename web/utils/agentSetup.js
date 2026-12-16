export function getServerWsUrl(locationLike = globalThis.location) {
  const protocol = locationLike?.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = locationLike?.host || 'localhost';
  return `${protocol}//${host}`;
}

export function getInstallerBaseUrl(locationLike = globalThis.location) {
  const origin = locationLike?.origin;
  if (origin && origin !== 'null') return origin.replace(/\/$/, '');
  const protocol = locationLike?.protocol === 'https:' ? 'https:' : 'http:';
  const host = locationLike?.host || 'localhost';
  return `${protocol}//${host}`;
}

export function escapePosixArgument(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

export function escapePowerShellArgument(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function getAgentInstallerCommand({
  platform = 'posix',
  agentSecret = '',
  serverWsUrl,
  locationLike = globalThis.location,
} = {}) {
  if (!agentSecret) return '';
  const server = serverWsUrl || getServerWsUrl(locationLike);
  const baseUrl = getInstallerBaseUrl(locationLike);

  if (platform === 'powershell') {
    const url = escapePowerShellArgument(`${baseUrl}/installers/install.ps1`);
    // GetAsync buffers the entire response within HttpClient.Timeout, unlike
    // Invoke-WebRequest's version-dependent timeout and short-read behavior.
    return [
      "& {$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Net.Http;",
      "$c=[Net.Http.HttpClient]::new([Net.Http.HttpClientHandler]@{AllowAutoRedirect=$false});",
      `try{$c.Timeout='0:1:0'; $r=$c.GetAsync(${url}).GetAwaiter().GetResult();`,
      "try{if($r.StatusCode -ne 200){throw ('Installer HTTP '+[int]$r.StatusCode)}; $s=$r.Content.ReadAsStringAsync().GetAwaiter().GetResult()}finally{$r.Dispose()}",
      "}finally{$c.Dispose()}; if(!$s){throw 'Empty installer'};",
      `& ([scriptblock]::Create($s)) -Server ${escapePowerShellArgument(server)} -Secret ${escapePowerShellArgument(agentSecret)}}`,
    ].join(' ');
  }

  // Buffer the entire download and check both curl's exit code and HTTP status.
  // -q disables .curlrc (including redirects); -w appends three status digits.
  const tls = baseUrl.startsWith('https:') ? ' --tlsv1.2' : '';
  const download = `-q -fsS -m60 -w '%{http_code}'${tls}`;
  const url = escapePosixArgument(`${baseUrl}/installers/install.sh`);
  return `(s=$(curl ${download} ${url}) && case "$s" in ?*200) sh -c "\${s%200}" install --server ${escapePosixArgument(server)} --secret ${escapePosixArgument(agentSecret)};; *) false;; esac)`;
}

export function getAgentInstallCommand() {
  return 'npm install -g @yeaft/webchat-agent@latest --registry=https://pkg.yeaft.com/ --@yeaft:registry=https://pkg.yeaft.com/';
}

export function getAgentLlmCommand() {
  return 'yeaft-agent llm use github-copilot --model gpt-5.5';
}

export function getAgentName(profile = null) {
  const base = (profile && (profile.username || profile.displayName)) || 'agent';
  let h = 0x811c9dc5;
  for (let i = 0; i < base.length; i++) {
    h ^= base.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  const id = h.toString(16).padStart(8, '0').slice(0, 6);
  const safe = String(base).replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '') || 'agent';
  return `${safe}-${id}`;
}

export function getAgentServiceCommand({
  profile = null,
  agentSecret = '',
  serverWsUrl = getServerWsUrl(),
} = {}) {
  if (!agentSecret) return '';
  const agentName = getAgentName(profile);
  return `yeaft-agent install --server ${serverWsUrl} --secret ${agentSecret} --name ${agentName}`;
}

export function getAgentContainerCommand({
  profile = null,
  agentSecret = '',
  serverWsUrl = getServerWsUrl(),
} = {}) {
  if (!agentSecret) return '';
  const agentName = getAgentName(profile);
  return `yeaft-agent container install --server ${serverWsUrl} --secret ${agentSecret} --name ${agentName}`;
}
