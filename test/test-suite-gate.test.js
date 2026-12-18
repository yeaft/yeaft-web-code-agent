import { describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { CORE_TEST_FILES, E2E_TEST_FILES, REVIEWED_TEST_FILES, isTestFile } from '../scripts/test-suite-manifest.mjs';
import { partitionTests, workerBudget } from '../scripts/test-schedule.mjs';
import {
  assertCollectedTestFiles,
  assertUnfilteredUnitRun,
  collectBrowserCases,
  collectUnitCases,
  countBrowserCases,
  reportCaseCounts,
  validateCoreTestFiles,
} from '../scripts/check-test-suite.mjs';

const nodeModules = dirname(dirname(createRequire(import.meta.url).resolve('vitest/package.json')));

describe('test suite gate', () => {
  it('limits concurrent workers by available memory, CPU and an optional lower ceiling', () => {
    const workers = (cpus, mib, limit = '') => workerBudget({ cpus, bytes: mib * 1024 ** 2, limit });
    expect(workers(32, 0)).toBe(1);
    expect(workers(32, 1024)).toBe(1);
    expect(workers(32, 2048, '20')).toBe(2);
    expect(workers(2, 16384)).toBe(2);
    expect(workers(16, 16384, '1')).toBe(1);
    expect(workers(16, 16384, 'invalid')).toBe(6);
  });

  it('rejects missing or unreviewed unit and browser files', () => {
    const missingResult = validateCoreTestFiles({ files: [] });
    expect(missingResult.missing).toContain(CORE_TEST_FILES[0]);
    expect(missingResult.missing).toContain(E2E_TEST_FILES[0]);
    const unexpectedResult = validateCoreTestFiles({ files: ['test/new-regression.test.js', 'e2e/tests/new.spec.js'] });
    expect(unexpectedResult.unexpected).toEqual(['e2e/tests/new.spec.js', 'test/new-regression.test.js']);
    expect(validateCoreTestFiles({ files: REVIEWED_TEST_FILES })).toEqual({ missing: [], unexpected: [], count: REVIEWED_TEST_FILES.length });
    expect(REVIEWED_TEST_FILES).toEqual([...CORE_TEST_FILES, ...E2E_TEST_FILES]);
    expect(new Set(REVIEWED_TEST_FILES).size).toBe(REVIEWED_TEST_FILES.length);
    expect(() => assertCollectedTestFiles(CORE_TEST_FILES, { expectedFiles: CORE_TEST_FILES, label: 'Unit' })).not.toThrow();
    for (const files of [CORE_TEST_FILES.slice(1), [...CORE_TEST_FILES, CORE_TEST_FILES[0]], [...CORE_TEST_FILES, 'test/unreviewed.test.js']]) {
      expect(() => assertCollectedTestFiles(files, { expectedFiles: CORE_TEST_FILES, label: 'Unit' })).toThrow('incomplete or filtered');
    }
    for (const config of [
      { testNamePattern: /only this/ }, { related: ['source.js'] }, { changed: true },
      { shard: { index: 1, count: 2 } }, { project: ['subset'] }, { filters: ['subset'] },
      { tagsFilter: ['smoke'] }, { bail: 1 }, { experimental: { preParse: true } },
      { allowOnly: true }, { dangerouslyIgnoreUnhandledErrors: true }, { onUnhandledError() {} },
    ]) {
      expect(() => assertUnfilteredUnitRun({ config, projects: [] }, [])).toThrow('must not be filtered');
      expect(() => assertUnfilteredUnitRun({ config: {}, projects: [{ config }] }, [])).toThrow('must not be filtered');
    }
    for (const specification of [{ testNamePattern: /subset/ }, { testLines: [1] }, { testIds: ['id'] }, { testTagsFilter: ['smoke'] }]) {
      expect(() => assertUnfilteredUnitRun({ config: {}, projects: [] }, [specification])).toThrow('filtered specifications');
    }
  });

  it('collects real skip/todo/each cases without executing them and rejects collection errors', async () => {
    expect(isTestFile('e2e/tests/new.spec.js')).toBe(true);
    expect(isTestFile('test/helpers/support.js')).toBe(false);
    const root = await mkdtemp(join(tmpdir(), 'yeaft-suite-fixture-'));
    try {
      await symlink(nodeModules, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
      await writeFile(join(root, 'vitest.config.mjs'), 'export default { test: { include: ["probe.test.js"], pool: "forks", fileParallelism: false } };');
      await writeFile(join(root, 'probe.test.js'), `import { describe, it } from 'vitest';
        const never = () => { throw new Error('test bodies must not execute'); };
        it('normal', never);
        it.skip('skipped', never);
        it.todo('todo');
        it.each([1, 2])('expanded %s', never);
        describe.skip('skipped suite', () => { it('child', never); });
      `);
      expect(await collectUnitCases({ rootDir: root, configFile: 'vitest.config.mjs' })).toBe(6);
      await writeFile(join(root, 'probe.test.js'), 'throw new Error("fixture collection failed");');
      await expect(collectUnitCases({ rootDir: root, configFile: 'vitest.config.mjs' })).rejects.toThrow('fixture collection failed');

      // A real Vitest close hook that never settles must not block the isolated
      // CLI. Collection errors still fail and must never publish a count.
      await writeFile(join(root, 'vitest.config.mjs'), `export default {
        plugins: [{ name: 'blocked-close', configureVitest({ vitest }) {
          vitest.onClose(() => new Promise(() => {}));
        } }],
        test: { include: ['probe.test.js'], pool: 'forks', fileParallelism: false }
      };`);
      const cli = join(process.cwd(), 'scripts/check-test-suite.mjs');
      const output = join(root, 'count.json');
      const run = promisify(execFile);
      await writeFile(join(root, 'probe.test.js'), `import { it } from 'vitest';
        it.skip('must count', () => { throw new Error('must not run'); });`);
      const success = await run(process.execPath, [cli, '--collect-unit', output, 'vitest.config.mjs'], { cwd: root, timeout: 20000 });
      expect(success.stderr).toContain('teardown timed out');
      expect(JSON.parse(await readFile(output, 'utf8'))).toBe(1);
      await rm(output);
      await writeFile(join(root, 'probe.test.js'), 'throw new Error("blocked-close collection failure");');
      await expect(run(process.execPath, [cli, '--collect-unit', output, 'vitest.config.mjs'], { cwd: root, timeout: 20000 })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('blocked-close collection failure') });
      await expect(readFile(output, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60000);

  it('executes each module once and gates the live collection without masking failures or filters', async () => {
    const root = await mkdtemp(join(tmpdir(), 'yeaft-single-pass-fixture-'));
    const run = promisify(execFile);
    const runner = pathToFileURL(join(process.cwd(), 'scripts/run-test-gate.mjs')).href;
    const config = 'export default { test: { include: ["probe.test.js"], pool: "forks", fileParallelism: false CONFIG } };';
    const source = `import { describe, it } from 'vitest';
      import { appendFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(join(root, 'imports'))}, 'x');
      const body = () => appendFileSync(${JSON.stringify(join(root, 'bodies'))}, 'x');
      it('normal', body);
      it.skip('skip', () => { throw new Error('must not run'); });
      it.todo('todo');
      it.each([1, 2])('each %s', body);
      it.skip.each([1, 2])('skip each %s', body);
      it.todo.each([1, 2])('todo each %s');
      describe.skip('skipped suite', () => { it('child', body); });
      describe.skip.each([1, 2])('nested %s', () => { it.each([1, 2])('child %s', body); });
      it('dynamic skip', ctx => { body(); ctx.skip(); });
      it.each(Array.from({ length: 210 }, (_, index) => index))('extra case %s', body);
    `;
    try {
      await symlink(nodeModules, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
      await writeFile(join(root, 'run.mjs'), `import { runUnitTests } from ${JSON.stringify(runner)};
        try { await runUnitTests({ rootDir: process.cwd(), configFile: 'vitest.config.mjs', expectedFiles: ['probe.test.js'], browser: 2 }); }
        catch (error) { console.error(error.message); process.exitCode = 1; }
      `);
      await writeFile(join(root, 'vitest.config.mjs'), config.replace(' CONFIG', ''));
      await writeFile(join(root, 'probe.test.js'), source);
      const success = await run(process.execPath, ['run.mjs'], { cwd: root, timeout: 15000 });
      expect(success.stdout).toContain('225 Vitest cases + 2 browser cases = 227 cases');
      expect(await readFile(join(root, 'imports'), 'utf8')).toBe('x');
      expect(await readFile(join(root, 'bodies'), 'utf8')).toBe('x'.repeat(214));
      const rejectRun = (message) => expect(run(process.execPath, ['run.mjs'], { cwd: root, timeout: 15000 }))
        .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(message) });
      // Assertion, collection and unhandled errors still fail using fresh
      // execution, even after a larger suite passed.
      await writeFile(join(root, 'probe.test.js'), "import { it } from 'vitest'; it('failure', () => { throw new Error('fixture assertion failure'); });");
      await rejectRun('fixture assertion failure');
      await writeFile(join(root, 'probe.test.js'), "throw new Error('fixture import failure');");
      await rejectRun('fixture import failure');
      await writeFile(join(root, 'probe.test.js'), "import { describe } from 'vitest'; describe('broken suite', () => { throw new Error('fixture suite failure'); });");
      await rejectRun('fixture suite failure');
      await writeFile(join(root, 'probe.test.js'), "import { it } from 'vitest'; it('unhandled', async () => { Promise.reject(new Error('fixture unhandled failure')); await new Promise(resolve => setTimeout(resolve, 20)); });");
      await rejectRun('fixture unhandled failure');
      await writeFile(join(root, 'probe.test.js'), `${source}\nit.only('focused', () => {});`);
      await rejectRun('only');
      await writeFile(join(root, 'probe.test.js'), source);
      for (const extra of [', testNamePattern: "normal"', ', tagsFilter: ["smoke"]', ', exclude: ["probe.test.js"]', ', include: ["absent.test.js"]']) {
        await writeFile(join(root, 'vitest.config.mjs'), config.replace(' CONFIG', extra));
        await rejectRun(extra.includes('Pattern') || extra.includes('tagsFilter') ? 'must not be filtered' : 'incomplete or filtered');
      }
      // A lane must detect a missing file even when it belongs to another lane.
      await writeFile(join(root, 'lane.mjs'), `import { runUnitTests } from ${JSON.stringify(runner)};
        await runUnitTests({ configFile: 'vitest.config.mjs', expectedFiles: ['probe.test.js', 'other.test.js'], partition: ['probe.test.js'] });
      `);
      await writeFile(join(root, 'vitest.config.mjs'), config.replace(' CONFIG', ''));
      await expect(run(process.execPath, ['lane.mjs'], { cwd: root, timeout: 15000 }))
        .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('missing [other.test.js]') });
      await writeFile(join(root, 'other.test.js'), "import { it } from 'vitest'; it('other', () => {});");
      await writeFile(join(root, 'vitest.config.mjs'), config.replace('["probe.test.js"]', '["*.test.js"]').replace(' CONFIG', ', exclude: ["probe.test.js"]'));
      await rejectRun('incomplete or filtered');
      await rm(join(root, 'other.test.js'));
      await writeFile(join(root, 'vitest.config.mjs'), config.replace(' CONFIG', ''));
      await rm(join(root, 'probe.test.js'));
      await rejectRun('incomplete or filtered');
      await expect(run(process.execPath, [join(process.cwd(), 'scripts/run-test-gate.mjs'), '--exclude=anything'], { cwd: root, timeout: 15000 }))
        .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('does not accept filters/options') });
      // Vitest exit() may force-exit during a stuck teardown. A failed test
      // must not be reported as success even when that happens.
      await writeFile(join(root, 'probe.test.js'), "import { it } from 'vitest'; it('failure', () => { throw new Error('fixture teardown assertion failure'); });");
      await writeFile(join(root, 'global.mjs'), `export default function () {
        return () => { setInterval(() => {}, 1000); return new Promise(() => {}); };
      }`);
      await writeFile(join(root, 'vitest.config.mjs'), config.replace(' CONFIG', ', teardownTimeout: 100, globalSetup: ["./global.mjs"]'));
      const timedOut = await run(process.execPath, ['run.mjs'], { cwd: root, timeout: 15000 }).catch(error => error);
      expect(timedOut.code).toBe(1);
      expect(timedOut.stderr).toContain('fixture teardown assertion failure');
      expect(timedOut.stderr).toContain('close timed out');
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60000);

  it('assigns every reviewed file to exactly one CI lane, including uneven splits', () => {
    for (const total of [1, 2, 3, CORE_TEST_FILES.length]) {
      const lanes = Array.from({ length: total }, (_, index) => partitionTests(index, total));
      expect(lanes.flat().sort()).toEqual([...CORE_TEST_FILES].sort());
      expect(lanes.every(files => files.length > 0)).toBe(true);
    }
    for (const args of [[-1, 4], [4, 4], [0, 0], [0, NaN], [1.5, 4], [0, CORE_TEST_FILES.length + 1]]) {
      expect(() => partitionTests(...args)).toThrow('Invalid test partition');
    }
  });

  it('rejects invalid counts instead of reporting them', () => {
    expect(() => reportCaseCounts({ unit: NaN, browser: 0 })).toThrow('Invalid collected test count');
    expect(() => reportCaseCounts({ unit: 0, browser: -1 })).toThrow('Invalid collected test count');
  });

  it('counts all browser specs, including skipped/parameterized instances, but not project replicas', async () => {
    expect(countBrowserCases({ suites: [{ specs: [{ tests: [{ projectName: 'chromium' }, { projectName: 'smoke', expectedStatus: 'skipped' }] }], suites: [{ specs: [{}, {}] }] }] })).toBe(3);
    expect(() => countBrowserCases({ errors: [{ message: 'broken collection' }] })).toThrow('broken collection');
    const root = await mkdtemp(join(tmpdir(), 'yeaft-browser-suite-fixture-'));
    try {
      await symlink(nodeModules, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
      const config = `export default { testDir: '.', grep: /no match/, grepInvert: /normal/, projects: [{ name: 'one' }, { name: 'two' }] CONFIG };`;
      await writeFile(join(root, 'playwright.config.mjs'), config.replace(' CONFIG', ''));
      await writeFile(join(root, 'probe.spec.js'), `import { test } from '@playwright/test';
        test('normal', () => {});
        test.skip('skipped', () => {});
        test.fixme('todo', () => {});
        for (const n of [1, 2]) test('each ' + n, () => {});
        test.describe.skip('suite', () => { test('child', () => {}); });
      `);
      const collect = () => collectBrowserCases({ rootDir: root, configFile: 'playwright.config.mjs', expectedFiles: ['probe.spec.js'] });
      expect(await collect()).toBe(6);
      await writeFile(join(root, 'playwright.config.mjs'), config.replace(' CONFIG', ', testIgnore: ["probe.spec.js"]'));
      await expect(collect()).rejects.toThrow();
      await writeFile(join(root, 'playwright.config.mjs'), config.replace(' CONFIG', ''));
      await writeFile(join(root, 'probe.spec.js'), "throw new Error('browser fixture collection failure');");
      await expect(collect()).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60000);
});
