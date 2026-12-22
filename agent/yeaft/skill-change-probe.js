import { Worker } from 'node:worker_threads';

/** One reusable, unreferenced worker per hot-reload timer. Skip overlapping polls. */
export class SkillChangeProbe {
  #worker = null;
  #pending = null;

  async changed(manager) {
    if (this.#pending) return false;
    const descriptor = manager.scanDescriptor();
    if (!this.#worker) {
      const worker = new Worker(new URL('./skill-change-worker.js', import.meta.url));
      this.#worker = worker;
      worker.on('message', changed => {
        if (worker === this.#worker) this.#finish(changed);
      });
      worker.on('error', error => {
        if (worker === this.#worker) this.stop(error);
      });
      worker.on('exit', () => {
        if (worker === this.#worker) this.stop(new Error('Skill scanner exited'));
      });
      worker.unref();
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => this.stop(new Error('Skill scan timed out')), 30_000);
      timeout.unref();
      this.#pending = { resolve, reject, timeout };
      try { this.#worker.postMessage(descriptor); }
      catch (error) { this.stop(error); }
    });
  }

  #finish(changed, error) {
    const pending = this.#pending;
    if (!pending) return;
    this.#pending = null;
    clearTimeout(pending.timeout);
    if (error) pending.reject(error);
    else pending.resolve(changed);
  }

  stop(error) {
    const worker = this.#worker;
    this.#worker = null;
    this.#finish(false, error);
    void worker?.terminate();
  }
}
