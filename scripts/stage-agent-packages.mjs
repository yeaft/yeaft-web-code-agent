import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { binaryHashes, toolsVersion } from '../agent/yeaft/cli-platforms.js';
import {
  downloadManagedCliArchive, extractManagedCliFile, managedCliToolSpecs,
} from '../agent/yeaft/managed-cli.js';
import { buildAgentCli } from './build-agent-cli.mjs';

const source = join(import.meta.dirname, '..', 'agent');

function writeManifest(dir, manifest) {
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

async function stageTools(dir, target, fetchFn) {
  const [os, cpu] = target.split('-');
  const name = `@yeaft/tools-${target}`;
  mkdirSync(dir);
  mkdirSync(join(dir, 'bin'));
  const notices = [];
  for (const [command, spec] of Object.entries(managedCliToolSpecs)) {
    if (!spec.assets[target]) continue;
    const [file] = spec.assets[target];
    const archive = await downloadManagedCliArchive(command, os, cpu, fetchFn);
    const executable = os === 'win32' ? `${command}.exe` : command;
    const bytes = extractManagedCliFile(archive, file, executable);
    if (createHash('sha256').update(bytes).digest('hex') !== binaryHashes[target][command]) {
      throw new Error(`Unexpected ${executable} in ${file}`);
    }
    const path = join(dir, 'bin', executable);
    writeFileSync(path, bytes);
    chmodSync(path, 0o755);
    const license = extractManagedCliFile(archive, file, command === 'dust' ? 'LICENSE' : 'LICENSE-MIT');
    notices.push(`${spec.repository} ${spec.version}\nhttps://github.com/${spec.repository}\n${license}`);
  }
  writeFileSync(join(dir, 'LICENSE'), notices.join('\n\n'));
  // No bin links or lifecycle scripts: don't shadow host commands on npm's PATH.
  writeManifest(dir, {
    name, version: toolsVersion, os: [os], cpu: [cpu], files: ['bin', 'LICENSE'],
    license: binaryHashes[target].dust ? '(MIT AND Apache-2.0)' : 'MIT',
  });
  return name;
}

/** Stage into a new directory outside the checkout, after the normal Agent prepack. */
export async function stageAgentPackages(root, fetchFn = fetch) {
  mkdirSync(root);
  const dir = join(root, 'agent');
  cpSync(source, dir, { recursive: true, filter: path => basename(path) !== 'node_modules' });
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  await buildAgentCli(dir);
  manifest.files.push('CLI-LICENSES.txt');
  const names = await Promise.all(Object.keys(binaryHashes).map(target =>
    stageTools(join(root, `tools-${target}`), target, fetchFn)));
  for (const name of names) manifest.optionalDependencies[name] = toolsVersion;
  writeManifest(dir, manifest);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await stageAgentPackages(resolve(process.argv[2]));
}
