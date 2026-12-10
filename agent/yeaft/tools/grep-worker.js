import { parentPort, workerData } from 'node:worker_threads';
import { renderNodeGrep } from './grep.js';

try {
  const { pattern, searchPath, options, headLimit } = workerData;
  parentPort.postMessage({ output: await renderNodeGrep(pattern, searchPath, options, headLimit) });
} catch (error) {
  parentPort.postMessage({ error: error.message || String(error) });
}
