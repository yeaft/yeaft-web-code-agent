/** Navigation preferences only. Storage failures must never block the workbench. */
export function creationResumeKey(ownerId, ...scope) {
  return ownerId && scope.every(Boolean) ? `yeaft.creation.resume:${JSON.stringify([ownerId, ...scope])}` : '';
}

export function readCreationResume(key) {
  if (!key) return null;
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function writeCreationResume(key, value) {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode or quota: navigation still works without persistence.
  }
}
