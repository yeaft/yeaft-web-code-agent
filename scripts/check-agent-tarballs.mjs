import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { binaryHashes, toolsVersion } from '../agent/yeaft/cli-platforms.js';

// Exercise the exact tarballs, outside the checkout and without hoisted dependencies.
const artifacts = resolve(process.argv[2]);
const temp = mkdtempSync(join(tmpdir(), 'yeaft-agent-pack-'));
function unpack(name, version) {
  const dir = join(temp, 'node_modules', '@yeaft', name);
  mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['-xzf', join(artifacts, `yeaft-${name}-${version}.tgz`), '--strip-components=1', '-C', dir]);
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  assert.equal(pkg.name, `@yeaft/${name}`);
  assert.equal(pkg.version, version);
  return { dir, pkg };
}

try {
  const { dir, pkg } = unpack('webchat-agent', process.argv[3]);
  for (const [target, hashes] of Object.entries(binaryHashes)) {
    const tools = unpack(`tools-${target}`, toolsVersion);
    assert.equal(pkg.optionalDependencies[tools.pkg.name], toolsVersion);
    const [os, cpu] = target.split('-');
    assert.deepEqual(tools.pkg.os, [os]);
    assert.deepEqual(tools.pkg.cpu, [cpu]);
    for (const [name, hash] of Object.entries(hashes)) {
      const file = join(tools.dir, 'bin', os === 'win32' ? `${name}.exe` : name);
      assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), hash);
    }
  }
  const cli = await import(pathToFileURL(join(dir, 'yeaft/managed-cli.js')));
  const options = { yeaftDir: temp, env: { PATH: '' } };
  const downloads = [];
  const ready = cli.ensureManagedCliTools({ ...options, fetchFn: url => { downloads.push(url); throw Error('offline'); } });
  const results = await ready;
  assert.deepEqual(downloads, []);
  for (const result of results) {
    if (!binaryHashes[`${process.platform}-${process.arch}`][result.name]) {
      assert.equal(result.status, 'unsupported');
      continue;
    }
    assert.equal(result.source, 'package');
    assert.equal(cli.resolveManagedCliCommand(result.name, options), result.path);
    execFileSync(result.path, ['--version'], { timeout: 5000 });
  }
  const rg = await cli.prepareManagedCliToolEnvironment(ready, 'rg', options);
  assert.equal(rg.activated, true);
  cli.cleanupManagedCliRuntimePaths();
  const entry = join(dir, pkg.bin.yeaft);
  const link = join(temp, 'yeaft');
  if (process.platform !== 'win32') symlinkSync(entry, link);
  writeFileSync(join(temp, 'models_dev_cache.json'), '{}');
  const { stdout: help } = await promisify(execFile)(process.execPath, [process.platform === 'win32' ? entry : link, '--help'], {
    cwd: temp, env: { ...process.env, YEAFT_DIR: temp }, timeout: 15000, encoding: 'utf8',
  });
  assert.match(help, /--output-format/);
  // Check a real model/tool loop and process exit against the same mock as the source CLI.
  execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.focus.config.js',
    'test/agent/yeaft/cli-model-effort.test.js'], {
    env: { ...process.env, YEAFT_TEST_PACKAGED_CLI: entry }, stdio: 'inherit', timeout: 120000,
  });
  const original = results.find(item => item.name === 'rg').path;
  writeFileSync(original, 'invalid executable');
  const fallback = { ...options, env: { PATH: '' }, fetchFn: url => {
    downloads.push(url);
    return new Response('corrupt archive');
  } };
  assert.equal(cli.resolveManagedCliCommand('rg', fallback), null);
  const retried = await cli.ensureManagedCliTools(fallback);
  assert.equal(downloads.length, 1);
  assert.match(retried.find(item => item.name === 'rg').reason, /checksum mismatch/);
  assert.equal(cli.resolveManagedCliCommand('rg', fallback), null);
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}
