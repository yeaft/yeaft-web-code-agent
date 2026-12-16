import { expect, it } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

// Real PowerShell, node.exe and filesystem. Only npm and the service are fixtures.
const fakeCli = `
const fs = require('fs'), path = require('path');
if (process.env.AGENT_SECRET !== 'fixture-only') process.exit(1);
const dir = path.join(process.env.APPDATA, 'Microsoft/Windows/Start Menu/Programs/Startup');
fs.mkdirSync(dir, {recursive:true});
fs.writeFileSync(path.join(dir, 'yeaft-agent-' + process.env.AGENT_NAME + '.bat'), 'pm2 resurrect');`;
const fakeNpm = `
if (process.argv.includes('--version')) { console.log('11.1.0'); process.exit(0); }
const fs = require('fs'), path = require('path');
const prefix = process.argv[process.argv.indexOf('--prefix') + 1];
for (const name of ['pm2/bin/pm2', '.bin/pm2.cmd', '@yeaft/webchat-agent/cli.js']) {
  const file = path.join(prefix, 'node_modules', name);
  fs.mkdirSync(path.dirname(file), {recursive:true});
  fs.writeFileSync(file, ${JSON.stringify(fakeCli)});
}`;

for (const shell of ['powershell.exe', 'pwsh.exe']) {
  const available = process.platform === 'win32' && !spawnSync(shell, ['-NoProfile', '-Command', 'exit']).error;
  it.skipIf(!available)(`${shell}: skips broken PATH entries, installs and fails safely without closing the host`, () => {
    const root = mkdtempSync(join(tmpdir(), 'yeaft \u6d4b\u8bd5 '));
    try {
      for (const dir of ['broken', 'working']) {
        const bin = join(root, dir, 'node_modules/npm/bin');
        mkdirSync(bin, { recursive: true });
        copyFileSync(process.execPath, join(root, dir, 'node.exe'));
        writeFileSync(join(bin, 'npm-cli.js'), dir === 'working' ? fakeNpm : 'process.exit(1)');
      }
      const script = `
        $ErrorActionPreference = 'Stop'
        $env:PATH = "$env:USERPROFILE\\broken;$env:USERPROFILE\\working"
        [Console]::OutputEncoding = [Text.Encoding]::ASCII
        $before = $env:PATH
        $install = [scriptblock]::Create((Get-Content -Raw web/installers/install.ps1))
        function Invoke-WebRequest { throw 'fixture-only' }
        & $install -Server wss://example.invalid -Secret fixture-only
        if ($env:PATH -ne $before -or $env:AGENT_SECRET) { throw 'environment changed' }
        $env:PATH = "$env:USERPROFILE\\broken"
        try { & $install -Server wss://example.invalid -Secret fixture-only } catch { Write-Output $_.Exception.Message }
        function Invoke-WebRequest($Uri, $OutFile) {
          if ($Uri -like '*/SHASUMS256.txt') {
            @('x64','arm64') | ForEach-Object { ('0' * 64) + "  node-v24.0.0-win-$_.zip" } | Set-Content $OutFile
          } else { Set-Content $OutFile 'corrupt' }
        }
        try { & $install -Server wss://example.invalid -Secret fixture-only } catch { Write-Output $_.Exception.Message }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zip = Join-Path $env:USERPROFILE 'node.zip'
        [IO.Compression.ZipFile]::CreateFromDirectory((Join-Path $env:USERPROFILE 'working'), $zip, [IO.Compression.CompressionLevel]::NoCompression, $true)
        $hash = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([IO.File]::ReadAllBytes($zip))).Replace('-', '')
        function Invoke-WebRequest($Uri, $OutFile) {
          if ($Uri -like '*/SHASUMS256.txt') {
            @('x64','arm64') | ForEach-Object { "$hash  node-v24.0.0-win-$_.zip" } | Set-Content $OutFile
          } else { Copy-Item $zip $OutFile }
        }
        & $install -Server wss://example.invalid -Secret fixture-only
        Write-Output 'still running'
      `;
      const run = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', timeout: 30000,
        env: { ...process.env, USERPROFILE: root, APPDATA: join(root, 'Roaming'), AGENT_SECRET: '' },
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout.match(/was installed/g)).toHaveLength(2);
      expect(run.stdout).toContain('installation failed while downloading private Node.js');
      expect(run.stdout).toContain('Node.js checksum verification failed');
      expect(run.stdout).toContain('still running');
      expect(run.stdout + run.stderr).not.toContain('fixture-only');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 35000);
}
