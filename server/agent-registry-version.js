// Match the registry used by `yeaft-agent upgrade`. The browser never queries npm directly.
const AGENT_DIST_TAGS_URL = 'https://pkg.yeaft.com/-/package/@yeaft%2fwebchat-agent/dist-tags';
export const AGENT_VERSION_REFRESH_MS = 60_000;

function parseSemver(version) {
  const match = String(version || '').trim().match(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    core: match.slice(1, 4).map(Number),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

export function isNewerAgentVersion(candidate, current) {
  const next = parseSemver(candidate);
  const installed = parseSemver(current);
  if (!next || !installed) return false;
  for (let index = 0; index < 3; index += 1) {
    if (next.core[index] !== installed.core[index]) return next.core[index] > installed.core[index];
  }
  if (next.prerelease.length === 0 || installed.prerelease.length === 0) {
    return next.prerelease.length === 0 && installed.prerelease.length > 0;
  }
  const length = Math.max(next.prerelease.length, installed.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const left = next.prerelease[index];
    const right = installed.prerelease[index];
    if (left === right) continue;
    if (left === undefined || right === undefined) return right === undefined;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) return Number(left) > Number(right);
    if (leftNumeric !== rightNumeric) return !leftNumeric;
    return left > right;
  }
  return false;
}

/** Registry availability is independent of whether the runtime can restart safely. */
export function projectAgentUpgradeVersion(latest, installed) {
  const known = Boolean(parseSemver(latest) && parseSemver(installed));
  const upgradeAvailable = known && isNewerAgentVersion(latest, installed) ? latest : null;
  return { upgradeAvailable, upToDate: known && !upgradeAvailable };
}

export function createAgentRegistryVersionMonitor({ fetchTags = (...args) => fetch(...args), logger = console } = {}) {
  let latest = null;
  let previouslyFailed = false;
  return {
    current: () => latest,
    async refresh() {
      let next = null;
      try {
        const response = await fetchTags(AGENT_DIST_TAGS_URL, {
          signal: AbortSignal.timeout(4_000), redirect: 'error', headers: { accept: 'application/json' },
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const tags = await response.json();
        if (typeof tags?.latest !== 'string' || !parseSemver(tags.latest)) throw new Error('Invalid latest dist-tag');
        next = tags.latest.trim().replace(/^v/, '');
        if (previouslyFailed) logger.info('[Agent versions] Registry lookup recovered');
        previouslyFailed = false;
      } catch (error) {
        if (!previouslyFailed) logger.warn(`[Agent versions] Registry lookup failed: ${error.message}`);
        previouslyFailed = true;
      }
      // A lookup failure means unknown, not current. Do not retain a stale upgrade CTA.
      const changed = latest !== next;
      latest = next;
      return changed;
    },
  };
}

export const agentRegistryVersion = createAgentRegistryVersionMonitor();
