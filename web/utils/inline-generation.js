import { getLocale } from './i18n.js';

// A job belongs to one mounted document. A late start ACK must also be cancelled.
export function writingGenerator(store, scope) {
  const { agentId, creationId, filePath, modelSessionId, category, bindingRevision } = scope;
  const running = new Map();
  let closed = false;
  const cancel = id => running.get(id)?.abort();
  Vue.onBeforeUnmount(() => {
    closed = true;
    for (const controller of running.values()) controller.abort();
  });
  async function generate({ id = Symbol(), selectedText, instruction, mode = 'extract', ...context }) {
    if (closed || running.has(id)) throw new Error('STALE');
    const controller = new AbortController();
    running.set(id, controller);
    const { signal } = controller;
    let jobId, stop;
    try {
      const response = await store.startInlineEdit(agentId, {
        creationId, filePath, category, selectedText, instruction, locale: getLocale(),
        ...(modelSessionId ? { modelSessionId } : {}),
        writing: { mode, ...context, expectedBindingRevision: bindingRevision },
      });
      jobId = response?.jobId;
      if (!jobId) throw new Error('Missing writing job');
      signal.throwIfAborted();
      return await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        stop = Vue.watch(() => store.inlineEditJobs[jobId], job => {
          if (!job || job.agentId !== agentId || job.creationId !== creationId || job.filePath !== filePath) {
            reject(new Error('STALE'));
          } else if (job.status === 'completed' && typeof job.revisedText === 'string') {
            if (job.mode !== mode || job.canApply !== !['extract', 'diagnose', 'explore', 'commentReview'].includes(mode)) reject(new Error('Invalid writing response'));
            else resolve(job.revisedText);
          } else if (job.status !== 'running') reject(new Error(job.error || job.status));
        }, { immediate: true });
      });
    } finally {
      stop?.();
      running.delete(id);
      if (jobId) {
        if (signal.aborted) void store.cancelAiJob(agentId, jobId).catch(() => {});
        store.clearAiJob(jobId);
      }
    }
  }
  return { generate, cancel };
}
