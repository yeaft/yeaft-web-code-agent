const fields = ['subAgentInputTokens', 'subAgentOutputTokens'];
const known = value => Number.isSafeInteger(value) && value >= 0;

/** Cache-inclusive input and output actually reported by a child provider. */
export function projectSubAgentUsage(value) {
  return Object.fromEntries(fields.filter(key => known(value?.[key])).map(key => [key, value[key]]));
}

/** One execution, not the mutable Engine or thread. Shared by explicit retries
 * of that execution. Children may settle even after the execution has closed. */
export class TurnSubAgentUsage {
  #settled = new Set();
  #totals = {};
  #anchor = null;
  #publisher = null;
  #identity = null;

  get totals() { return { ...this.#totals }; }

  bindPublisher(identity, publisher) {
    this.#identity = identity;
    this.#publisher = typeof publisher === 'function' ? publisher : null;
    if (Object.keys(this.#totals).length) this.#publish();
  }

  #publish() {
    if (!this.#publisher) return;
    const warn = error => console.warn(`[sub-agent-usage] Cannot publish ${this.#identity.turnId}: ${error?.message || error}`);
    try {
      const delivery = this.#publisher({ type: 'turn_sub_agent_usage', ...this.#identity, ...this.#totals });
      if (delivery?.then) Promise.resolve(delivery).catch(warn);
    } catch (error) { warn(error); }
  }

  setAnchor(store, row, alreadySaved = false) {
    if (!store?.update || !row?.id) return;
    const { id, sessionId, chatId } = row;
    this.#anchor = { store, row: { id, sessionId, chatId } };
    if (!alreadySaved && Object.keys(this.#totals).length) this.#persist();
  }

  #persist() {
    if (!this.#anchor) return;
    try { this.#anchor.store.update(this.#anchor.row, this.totals); }
    catch (error) { console.warn(`[sub-agent-usage] Cannot update ${this.#anchor.row.id}: ${error.message}`); }
  }

  record = (settlementId, usage) => {
    if (this.#settled.has(settlementId)) return;
    const observed = projectSubAgentUsage({ subAgentInputTokens: usage?.inputTokens, subAgentOutputTokens: usage?.outputTokens });
    if (!Object.keys(observed).length) return;
    this.#settled.add(settlementId);
    for (const key of Object.keys(observed)) {
      const value = (this.#totals[key] || 0) + observed[key];
      if (known(value)) this.#totals[key] = value;
    }
    this.#persist();
    this.#publish();
  };
}
