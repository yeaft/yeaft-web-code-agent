import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { binaryHashes, toolsVersion } from '../agent/yeaft/cli-platforms.js';

// Platform versions are immutable and may be shared by many Agent releases.
// A retry after a lost publish response is safe only for byte-identical tarballs.
export function publishTool(name, file, registry, run = spawnSync) {
  const spec = `${name}@${toolsVersion}`;
  const expected = 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64');
  const flags = [`--registry=${registry}`, '--fetch-retries=0'];
  function exists() {
    const result = run('npm', ['view', spec, 'dist.integrity', '--prefer-online', '--fetch-timeout=15000', ...flags],
      { encoding: 'utf8', timeout: 30_000 });
    if (result.status !== 0) {
      if (/\bE404\b/.test(result.stderr)) return false;
      throw new Error(`Cannot verify ${spec}: ${result.error?.message || result.stderr}`);
    }
    if (result.stdout.trim() !== expected) throw new Error(`Integrity conflict for ${spec}; bump toolsVersion`);
    return true;
  }
  if (exists()) return;
  const result = run('npm', ['publish', file, '--ignore-scripts', '--access=public', '--fetch-timeout=60000', ...flags],
    { stdio: 'inherit', timeout: 90_000 });
  if (!exists()) throw new Error(`Cannot confirm ${spec} after publish (status ${result.status})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.env.NODE_AUTH_TOKEN || !process.argv[2]) throw new Error('Missing npm registry or token');
  for (const target of Object.keys(binaryHashes)) {
    publishTool(`@yeaft/tools-${target}`, `./yeaft-tools-${target}-${toolsVersion}.tgz`, process.argv[2]);
  }
}
