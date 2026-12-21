import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

const source = join(import.meta.dirname, '..', 'agent');
const entry = join(source, 'yeaft', 'cli.js');
const require = createRequire(entry);

/** Only replace the npm staging copy. Workers, templates and non-CLI entry points stay on disk. */
export async function buildAgentCli(stage) {
  const outfile = join(stage, 'yeaft', 'cli.js');
  const result = await build({
    entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'esm',
    target: 'node22.5', charset: 'utf8', metafile: true, logLevel: 'error',
    // CommonJS dependencies (notably undici) require Node builtins at runtime.
    banner: { js: "import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url);" },
    external: ['bufferutil', 'utf-8-validate'],
    plugins: [{
      name: 'agent-module-urls',
      setup(builder) {
        builder.onLoad({ filter: /\.js$/ }, ({ path }) => {
          if (!path.startsWith(source + sep) || path === entry) return;
          const contents = readFileSync(path, 'utf8');
          if (!contents.includes('import.meta.url')) return;
          const url = relative(dirname(entry), path).split(sep).join('/');
          return { contents: contents.replaceAll('import.meta.url', `new URL(${JSON.stringify(url)}, import.meta.url).href`) };
        });
      },
    }],
  });
  chmodSync(outfile, 0o755);
  const inputs = Object.keys(result.metafile.inputs);
  const packages = new Set(inputs.flatMap(path => path.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1] || []));
  const licenses = [...packages].sort().map(name => {
    const path = join(dirname(require.resolve(name)), 'LICENSE');
    return `${name}\n${readFileSync(path, 'utf8')}`;
  });
  writeFileSync(join(stage, 'CLI-LICENSES.txt'), licenses.join('\n\n'));
  console.log(`Bundled ${inputs.length} modules into yeaft/cli.js`);
}
