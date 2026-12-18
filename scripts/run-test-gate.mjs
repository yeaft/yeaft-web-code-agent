import process from 'node:process';
import { resolve } from 'node:path';
import { CORE_TEST_FILES } from './test-suite-manifest.mjs';
import {
  assertCollectedTestFiles,
  assertReviewedTestFiles,
  assertUnfilteredUnitRun,
  collectBrowserCases,
  countUnitCases,
  isMainModule,
  reportCaseCounts,
} from './check-test-suite.mjs';

/** Execute once; only this run's public Vitest collection can satisfy the gate. */
export async function runUnitTests({
  rootDir = process.cwd(), configFile = 'vitest.config.js', expectedFiles: inventory = CORE_TEST_FILES,
  browser, partition,
} = {}) {
  const expectedFiles = partition ?? inventory;
  // Match Vitest CLI's environment before config/module imports.
  process.env.TEST = 'true';
  process.env.VITEST = 'true';
  process.env.NODE_ENV ??= 'test';
  const { createVitest } = await import('vitest/node');
  let context;
  let reason;
  const reporter = {
    onTestRunStart(specifications) {
      assertUnfilteredUnitRun(context, specifications);
      assertCollectedTestFiles(specifications.map(specification => specification.moduleId), { rootDir, expectedFiles, label: 'Unit' });
    },
    onTestRunEnd(_modules, _errors, endReason) { reason = endReason; },
  };
  context = await createVitest('test', {
    root: rootDir, config: resolve(rootDir, configFile), watch: false,
    allowOnly: false, reporters: ['default', reporter],
  });
  try {
    assertUnfilteredUnitRun(context, []);
    if (partition) {
      // Check the whole unfiltered inventory before narrowing execution. Glob
      // only discovers paths; tests are still imported and executed once.
      const all = await context.globTestSpecifications();
      assertUnfilteredUnitRun(context, all);
      assertCollectedTestFiles(all.map(spec => spec.moduleId), { rootDir, expectedFiles: inventory, label: 'Unit' });
    }
    // With only one worker, don't overlap another Node process with the suite.
    if (!partition && browser == null && context.config.maxWorkers === 1) {
      browser = await collectBrowserCases({ rootDir });
    }
    // Finish both paths before Vitest teardown, even if discovery fails first.
    const [tests, listed] = await Promise.allSettled([
      context.start(partition),
      partition ? undefined : browser ?? collectBrowserCases({ rootDir }),
    ]);
    if (tests.status === 'rejected') throw tests.reason;
    if (listed.status === 'rejected') throw listed.reason;
    const unit = countUnitCases(tests.value, { rootDir, expectedFiles, executed: true });
    if (reason !== 'passed') throw new Error(`Unit test run did not complete successfully: ${reason || 'no end event'}`);
    if (partition) {
      console.log(`Partition passed: ${unit} Vitest cases`);
      return { unit };
    }
    return reportCaseCounts({ unit, browser: listed.value });
  } catch (error) {
    // exit() can terminate the process on teardown timeout. Commit failure
    // before cleanup so an all-green assertion run cannot mask a gate error.
    process.exitCode = 1;
    throw error;
  } finally {
    // Use Vitest's own CLI teardown/timeout semantics; never force success.
    await context.exit();
  }
}

if (isMainModule(import.meta.url)) {
  try {
    if (process.argv.length > 2) throw new Error('npm test does not accept filters/options; use npm run test:focus -- <files/options>');
    assertReviewedTestFiles();
    await runUnitTests();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
