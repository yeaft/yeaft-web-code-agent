// A process-local fence for top-level execution, not a filesystem or service lock.
export const UPGRADE_ADMISSION_ERROR = 'Agent is handing off an upgrade and is not accepting new work. Try again after it reconnects.';
export const UPGRADE_ADMISSION_CODE = 'agent_busy';

let reservation = null;
let pending = 0;

export const isUpgradeAdmissionClosed = () => reservation !== null;

// Track dispatches that may yield before their runtime publishes active work.
export async function dispatchUpgradeGuardedWork(run, reject) {
  if (reservation) return reject();
  pending += 1;
  try { return await run(); }
  finally { pending -= 1; }
}

export function reserveUpgradeAdmission(isBusy) {
  if (reservation || pending || isBusy()) return null;
  // No await between checking work and closing admission.
  const owner = Symbol('upgrade admission');
  reservation = owner;
  return () => { if (reservation === owner) reservation = null; };
}
