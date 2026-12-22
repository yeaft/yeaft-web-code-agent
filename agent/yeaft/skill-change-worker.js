import { parentPort } from 'node:worker_threads';
import { SkillManager } from './skills.js';

// Use exactly the live loader's precedence, workspace checks and fingerprint.
// Return a hint, not a second source of truth for runtime skills.
parentPort.on('message', ({ dirs, options, fingerprint }) => {
  const manager = new SkillManager(dirs, options);
  const { errors } = manager.load();
  const changed = fingerprint !== manager.scanDescriptor().fingerprint;
  if (!changed && errors.length) console.warn('[Yeaft] skill scan errors:', errors.join('; '));
  parentPort.postMessage(changed);
});
