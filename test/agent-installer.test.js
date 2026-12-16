import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, symlinkSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { getAgentInstallerCommand } from '../web/utils/agentSetup.js';

const installer = resolve(import.meta.dirname, '../web/installers/install.sh');
const temporaryDirectories = [];
afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});
const q = value => `'${value.replaceAll("'", `'"'"'`)}'`;
function executable(path, source) {
  writeFileSync(path, `#!/bin/sh\nset -eu\n${source}\n`);
  chmodSync(path, 0o755);
}
const cliFixture = `const fs = require('node:fs');
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({args:process.argv.slice(2), secret:process.env.AGENT_SECRET, node:process.execPath, cuda:process.env.ONNXRUNTIME_NODE_INSTALL_CUDA ?? null})+'\\n');
process.exit(Number(process.env.FIXTURE_CLI_EXIT || 0));`;
function nodeScript(compatible) {
  return `${compatible ? '' : 'if [ "${1:-}" = -e ]; then exit 1; fi\n'}exec ${q(process.execPath)} "$@"`;
}
function npmScript() {
  return `if [ "\${1:-}" = --version ]; then echo 11.0.0; exit 0; fi
printf '%s\\n' "$*" >> "$FIXTURE_NPM_LOG"
printf '%s' "\${ONNXRUNTIME_NODE_INSTALL_CUDA:-}" > "$FIXTURE_NPM_LOG.cuda"
[ "\${FIXTURE_NPM_FAIL:-0}" = 0 ] || exit 2
[ "$1" = --prefix ] || exit 3
prefix=$2
mkdir -p "$prefix/lib/node_modules/@yeaft/webchat-agent"
cat > "$prefix/lib/node_modules/@yeaft/webchat-agent/cli.js" <<'JS'
${cliFixture}
JS`;
}
function fixture({ node = 'valid', platform = 'Linux', arch = 'x86_64', spaces = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'yeaft-installer-'));
  temporaryDirectories.push(root);
  const home = join(root, spaces ? "O'Brien home $safe" : 'home');
  const bin = join(root, 'bin');
  mkdirSync(home); mkdirSync(bin);
  for (const command of ['dirname', 'sed', 'tr', 'cut', 'od', 'awk', 'mkdir', 'rm', 'cat', 'chmod', 'tar', 'gzip', 'sha256sum', 'id']) {
    const system = spawnSync('/bin/sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).stdout.trim();
    symlinkSync(system, join(bin, command));
  }
  executable(join(bin, 'uname'), `if [ "\${1:-}" = -s ]; then echo ${platform}; else echo ${arch}; fi`);
  executable(join(bin, 'hostname'), 'echo Test_Host');
  executable(join(bin, 'systemctl'), '[ "${1:-}" = --user ] || exit 2; exit "${FIXTURE_SERVICE_EXIT:-0}"');
  executable(join(bin, 'launchctl'), '[ "${1:-}" = print ] || exit 2; exit "${FIXTURE_SERVICE_EXIT:-0}"');
  if (node !== 'missing') executable(join(bin, 'node'), nodeScript(node === 'valid'));
  if (node !== 'missing-npm') executable(join(bin, 'npm'), npmScript());
  return { root, home, bin, platform, arch, log: join(root, 'commands.jsonl'), npmLog: join(root, 'npm.log') };
}

function run(f, args = ['--server', 'wss://agent.example', '--secret', 'fixture-secret'], env = {}) {
  return spawnSync('/bin/sh', [installer, ...args], {
    encoding: 'utf8', timeout: 15000,
    env: { HOME: f.home, PATH: f.bin, FIXTURE_LOG: f.log, FIXTURE_NPM_LOG: f.npmLog, FIXTURE_DOWNLOAD_LOG: join(f.root, 'downloads'), ...env },
  });
}
function prefixes(f) { return readdirSync(join(f.home, '.yeaft/installations')).map(name => join(f.home, '.yeaft/installations', name)); }

describe.skipIf(process.platform === 'win32')('isolated POSIX Agent installer (no live services or downloads)', () => {
  it('reuses Node/npm, isolates prefix/config, keeps secret out of CLI arguments and prints a working wrapper', () => {
    const f = fixture({ spaces: true });
    const secret = `a'"$;&secret`;
    const r = run(f, ['--server', 'wss://agent.example', '--secret', secret], { WORK_DIR: '/unrelated', YEAFT_DIR: '/unrelated' });
    expect(r.status, r.stderr).toBe(0);
    const [prefix] = prefixes(f);
    expect(prefix).toMatch(/test_host-\d{4}$/);
    expect(statSync(prefix).mode & 0o777).toBe(0o700);
    expect(existsSync(join(prefix, '.complete'))).toBe(true);
    const npm = readFileSync(f.npmLog, 'utf8').trim();
    expect(npm).toContain('--global install @yeaft/webchat-agent@latest --registry=https://pkg.yeaft.com/ --@yeaft:registry=https://pkg.yeaft.com/');
    expect(npm).toContain('--prefer-online --prefer-offline=false --offline=false');
    const call = JSON.parse(readFileSync(f.log, 'utf8'));
    expect(call.secret).toBe(secret);
    expect(call.args).not.toContain(secret);
    expect(call.args).toEqual(['install', '--server', 'wss://agent.example', '--name', prefix.split('/').at(-1), '--yeaft-dir', `${prefix}/data`, '--work-dir', `${prefix}/workspace`]);
    const wrapper = readFileSync(join(prefix, 'management-command'), 'utf8').trim();
    const status = spawnSync(wrapper, ['status', '--name', 'test-instance'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', FIXTURE_LOG: f.log } });
    expect(status.status, status.stderr).toBe(0);
    const upgrade = spawnSync(wrapper, ['upgrade'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', FIXTURE_LOG: f.log } });
    expect(upgrade.status).toBe(1);
    expect(upgrade.stderr).toContain('Web UI');
    expect(r.stdout + r.stderr).not.toContain(secret);
  });

  it('verifies a private Node archive before it can run when Node is unavailable', () => {
    const f = fixture({ node: 'missing' });
    executable(join(f.bin, 'curl'), `
url=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) file=$2; shift 2 ;;
    https://*) url=$1; shift ;;
    *) shift ;;
  esac
done
printf '%s\\n' "$url" >> "$FIXTURE_DOWNLOAD_LOG"
case "$url" in
  https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt)
    printf '%064d  node-v24.1.0-linux-x64.tar.gz\\n' 0 > "$file" ;;
  https://nodejs.org/dist/v24.1.0/node-v24.1.0-linux-x64.tar.gz)
    printf 'not the published tarball' > "$file" ;;
  *) exit 1 ;;
esac`);
    const r = run(f);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Node.js checksum verification failed');
    expect(readFileSync(join(f.root, 'downloads'), 'utf8').trim().split('\n')).toEqual([
      'https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt',
      'https://nodejs.org/dist/v24.1.0/node-v24.1.0-linux-x64.tar.gz',
    ]);
    expect(existsSync(f.npmLog)).toBe(false);
    expect(prefixes(f)).toEqual([]);
  });

  it('fails with the Yeaft registry error without retrying another registry or starting a service', () => {
    const f = fixture();
    const r = run(f, undefined, { FIXTURE_NPM_FAIL: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('npm could not install the Yeaft Agent from https://pkg.yeaft.com/');
    expect(readFileSync(f.npmLog, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(existsSync(f.log)).toBe(false);
    expect(prefixes(f)).toEqual([]);
  });
});

const windows = process.platform === 'win32';
const secret = `fake'agent$credential;&`;
const execute = promisify(execFile);
const shells = windows ? ['powershell.exe'] : ['/bin/sh'];
const psArgs = ['-NoProfile', '-NonInteractive', '-Command'];
if (windows && spawnSync('pwsh.exe', [...psArgs, 'exit 0'], { timeout: 5000, windowsHide: true }).status === 0) {
  shells.push('pwsh.exe');
}
const script = windows
  ? "param($Server, $Secret)\n[Console]::WriteLine($Server)\n[Console]::WriteLine($Secret)\n"
  : 'printf "%s\\n" "$2" "$4"\n';

async function withBootstrap(shell, handler, verify) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const location = new URL(`http://127.0.0.1:${server.address().port}`);
    const command = getAgentInstallerCommand({
      locationLike: location, platform: windows ? 'powershell' : 'posix', agentSecret: secret,
    });
    const run = (source = command) => windows
      ? execute(shell, [...psArgs, source], { timeout: 8000, windowsHide: true })
      : execute(shell, ['-c', source], { timeout: 8000 });
    await verify({ location, command, run });
  } finally {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
}

describe.each(shells)('copied Agent installer command (%s)', shell => {
  it('passes the server and literal secret to a complete script, not in the HTTP request', async () => {
    const requests = [];
    await withBootstrap(shell, (req, res) => {
      const request = { method: req.method, url: req.url, headers: req.rawHeaders, body: '' };
      requests.push(request);
      req.on('data', chunk => { request.body += chunk; });
      req.on('end', () => res.end(script));
    }, async ({ location, command, run }) => {
      expect(command).not.toMatch(/[\r\n]/);
      expect(command.length).toBeLessThan(windows ? 600 : 250);
      if (windows) expect(command).not.toContain('curl.exe');
      expect((await run()).stdout.trim().split(/\r?\n/)).toEqual([`ws://${location.host}`, secret]);
      expect(requests).toEqual([{
        method: 'GET', url: `/installers/install.${windows ? 'ps1' : 'sh'}`, headers: expect.any(Array), body: '',
      }]);
      expect(requests[0].headers.join('\n')).not.toContain(secret);
    });
  });

  it('does not follow a redirect or execute its body', async () => {
    let redirected = false;
    await withBootstrap(shell, (req, res) => {
      if (req.url === '/redirected') redirected = true;
      else res.writeHead(302, { Location: '/redirected' });
      res.end(script);
    }, async ({ run }) => {
      await expect(run()).rejects.toMatchObject({ code: expect.any(Number), stdout: '' });
      expect(redirected).toBe(false);
    });
  });

  it.each([206, 302, 204, 404])('refuses an unexpected HTTP %i response', async status => {
    await withBootstrap(shell, (_req, res) => {
      res.writeHead(status, status === 206 ? { 'Content-Range': `bytes 0-${script.length - 1}/${script.length + 100}` } : {});
      res.end(status === 204 ? undefined : script);
    }, async ({ run }) => {
      await expect(run()).rejects.toMatchObject({ code: expect.any(Number), stdout: '' });
    });
  });

  it.each(['length', 'chunked'])('never executes a partial script (%s framing)', async framing => {
    await withBootstrap(shell, (_req, res) => {
      if (framing === 'length') {
        res.writeHead(200, { 'Content-Length': Buffer.byteLength(script) + 100, Connection: 'close' });
        res.end(script);
      } else {
        res.writeHead(200, { 'Transfer-Encoding': 'chunked' });
        // Close after sending a valid script-sized chunk but before the final zero-sized chunk.
        res.write(script, () => res.socket.end());
      }
    }, async ({ run }) => {
      await expect(run()).rejects.toMatchObject({ code: expect.any(Number), stdout: '' });
    });
  });

  it.skipIf(!windows)('applies a deadline to the entire download, even while bytes arrive', async () => {
    let started = false;
    await withBootstrap(shell, (_req, res) => {
      started = true;
      res.writeHead(200);
      res.write(script);
      const drip = setInterval(() => res.write(' '), 100);
      res.once('close', () => clearInterval(drip));
    }, async ({ command, run }) => {
      expect(command).toContain("$c.Timeout='0:1:0'");
      await expect(run(command.replace("'0:1:0'", "'0:0:1'"))).rejects.toMatchObject({ code: expect.any(Number), killed: false, stdout: '' });
      expect(started).toBe(true);
    });
  }, 10000);
});

describe('installed Agent PTY', () => {
  it('opens a real terminal with the packaged native addon and delivers shell output', async () => {
    const terminalModule = new URL('../agent/terminal.js', import.meta.url).href;
    const smoke = `
import { loadNodePty } from ${JSON.stringify(terminalModule)};
const pty = await loadNodePty();
if (!pty) throw new Error('PTY addon unavailable');
const win = process.platform === 'win32';
const argv = win ? ['/d', '/q', '/c'] : ['-c'];
const term = pty.spawn(win ? process.env.ComSpec : '/bin/sh', [...argv, 'echo YEAFT_PTY_READY']);
let output = '';
const timer = setTimeout(() => { term.kill(); process.exit(1); }, 5000);
term.onData(data => { output += data; });
term.onExit(({ exitCode }) => {
  clearTimeout(timer);
  if (exitCode || !output.includes('YEAFT_PTY_READY')) process.exit(1);
  process.exit(0);
});`;
    await execute(process.execPath, ['--input-type=module', '-e', smoke], { timeout: 8000, windowsHide: true });
  });
});
