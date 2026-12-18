import { relative } from 'node:path';
import { defineConfig } from 'vitest/config';
import { BaseSequencer } from 'vitest/node';
import { CORE_TEST_FILES, normalizeTestPath } from './scripts/test-suite-manifest.mjs';
import { workerBudget, testPriority } from './scripts/test-schedule.mjs';

class LongTestsFirst extends BaseSequencer {
  async sort(files) {
    const priority = spec => testPriority(normalizeTestPath(relative(this.ctx.config.root, spec.moduleId)));
    return (await super.sort(files)).sort((a, b) => priority(a) - priority(b));
  }
}

export default defineConfig({
  plugins: [{
    name: 'strip-node-shebang',
    enforce: 'pre',
    transform(code) {
      if (!code.startsWith('#!')) return null;
      return { code: code.replace(/^#![^\r\n]*/, ''), map: null };
    },
  }],
  test: {
    environment: 'node',
    testTimeout: 10000,
    hookTimeout: 10000,
    pool: 'forks',
    isolate: true,
    maxWorkers: workerBudget(),
    // Share only Node's compiled bytecode, never module state or test results.
    env: { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE ?? `${import.meta.dirname}/node_modules/.cache/vitest-node` },
    sequence: { sequencer: LongTestsFirst },
    setupFiles: ['./test/helpers/isolate-db.js'],
    // The full gate runs every registered Vitest file. New test files belong in the manifest.
    include: [...CORE_TEST_FILES],
    // Dot-dir worktrees may appear at different depths depending on who
    // created them. Use globstar forms so both full and focused runs exclude
    // `.claude/worktrees`, `.worktrees`, and `.yeaft/worktrees` clones.
    exclude: [
      '**/node_modules/**',
      '**/e2e/**',
      '**/.claude/worktrees/**',
      '**/.worktrees/**',
      '**/.yeaft/worktrees/**',
    ],
    coverage: {
      provider: 'v8',
      include: ['server/**/*.js', 'agent/**/*.js'],
      exclude: ['**/node_modules/**', 'agent/sdk/**', 'web/**']
    }
  }
});
