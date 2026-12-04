/** Cooperative pause for one live user turn. Each execution parks only after
 * finishing the operation it has already dispatched. Stop wakes its waiter
 * via the execution's own signal without resuming this turn's other work. */
export function createTurnPause(onParked) {
  let requested = true;
  const parked = new Map();

  return {
    get requested() { return requested; },
    isParked: turnId => parked.has(turnId),
    setPaused(value) {
      requested = value;
      if (!requested) {
        for (const wake of parked.values()) wake();
      }
    },
    async wait(turnId, signal) {
      // A resume immediately followed by a new pause must not let an old
      // waiter slip across this checkpoint when its promise resumes.
      while (requested && !signal.aborted) {
        await new Promise(resolve => {
          const wake = () => {
            signal.removeEventListener('abort', wake);
            parked.delete(turnId);
            resolve();
          };
          parked.set(turnId, wake);
          signal.addEventListener('abort', wake, { once: true });
          try { onParked(); } catch { /* observation does not own execution */ }
        });
      }
    },
  };
}
