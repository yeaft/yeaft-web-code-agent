// Only finished turns count against this process-wide idle budget. Never
// evict a running turn (including while it is waiting for a tool).
const parked = new Set();
const MAX_PARKED = 32;

/** One non-persistent checkout per logical conversation. Concurrent turns
 * never wait on each other or borrow a live socket. Only the newest turn
 * can return its connection; retirement invalidates outstanding checkouts. */
export class ResponsesSession {
  #generation = 0;
  #idle = null;

  close() {
    this.#generation++;
    this.#idle?.close();
    this.#idle = null;
  }

  begin(lane, replId) {
    const generation = ++this.#generation;
    let entry = this.#idle;
    this.#idle = null;
    parked.delete(entry);
    let updated = false;
    let finished = false;
    return {
      lane, replId,
      take() {
        const prior = entry;
        entry = null;
        return prior;
      },
      save(candidate) {
        if (finished) return candidate.close();
        entry?.close();
        updated = true;
        entry = candidate;
      },
      finish: success => {
        if (finished) return;
        finished = true;
        if (!entry) return;
        const candidate = entry;
        entry = null;
        if (!updated || !success || generation !== this.#generation || !candidate.final || !candidate.open()) {
          candidate.close();
          return;
        }
        this.#idle = candidate;
        candidate.park(() => {
          parked.delete(candidate);
          if (this.#idle === candidate) this.#idle = null;
        });
        parked.add(candidate);
        if (parked.size > MAX_PARKED) parked.values().next().value.close();
      },
    };
  }
}
