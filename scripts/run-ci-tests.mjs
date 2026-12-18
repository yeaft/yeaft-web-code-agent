import { assertReviewedTestFiles, collectBrowserCases } from './check-test-suite.mjs';
import { runUnitTests } from './run-test-gate.mjs';
import { partitionTests } from './test-schedule.mjs';

// Deliberately separate from npm test: local gates never accept a subset.
const index = Number(process.argv[2]);
const total = Number(process.argv[3]);
const partition = partitionTests(index, total);
assertReviewedTestFiles();
if (index === 0) console.log(`Browser collection: ${await collectBrowserCases()} cases`);
console.log(`Unit partition ${index + 1}/${total}: ${partition.length} files`);
await runUnitTests({ partition });
