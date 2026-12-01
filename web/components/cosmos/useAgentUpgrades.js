import { alertDialog, confirmDialog } from '../../utils/dialog.js';
import { LIVE_SESSION_TURN_STATES } from '../../stores/helpers/yeaft-session-turns.js';
import { YEAFT_RUNNING_VP_STATES } from '../../stores/helpers/yeaft-runtime-state.js';
import { parseYeaftSessionIdentity } from '../../stores/helpers/yeaft-session-identity.js';

// Cosmos adds a session-activity guard to the shared upgrade capability/operation contract.
export function useAgentUpgrades(store, projectedAgents, agentsLive, t, planetForAgent, getDialogFocusOptions = null) {
  const confirming = Vue.ref(false);
  const dialogOptions = (key, planetTheme, agentId = null, focusOpts = undefined) => ({
    planetTheme,
    title: t(`cosmos.upgrade.${key}`),
    ...(getDialogFocusOptions ? getDialogFocusOptions(agentId, focusOpts) : null),
  });
  const result = (message, planetTheme = 'system', agentId = null) => (
    alertDialog(message, dialogOptions('resultTitle', planetTheme, agentId, { consumeParked: true }))
  );
  const connectionReady = () => agentsLive.value && !store.wsVerifying && !store.networkOffline
    && navigator.onLine !== false && store.ws?.readyState === WebSocket.OPEN;

  const activeAgentIds = Vue.computed(() => {
    const active = new Set(Object.values(store.activeVpTurns || {}).map(turn => turn?.agentId));
    const generation = Number(store.chatHistoryConnectionGeneration || 0);
    for (const [key, running] of Object.entries(store.yeaftProcessingSessions || {})) {
      if (running) active.add(parseYeaftSessionIdentity(key).agentId);
    }
    for (const [key, snap] of Object.entries(store.yeaftSessionTurnsBySession || {})) {
      if (snap?.connectionGeneration != null && snap.connectionGeneration !== generation) continue;
      if (snap?.turns?.some(turn => LIVE_SESSION_TURN_STATES.has(turn.state))) active.add(parseYeaftSessionIdentity(key).agentId);
    }
    for (const status of Object.values(store.vpStatuses || {})) {
      if (status && (Array.isArray(status.threads) ? status.threads : [status]).some(thread => YEAFT_RUNNING_VP_STATES.has(thread?.state))) active.add(status.agentId);
    }
    return active;
  });

  function reason(agent) {
    if (store.agentOperations?.[agent.id]?.upgrade?.pending) return 'upgrading';
    if (agent.raw?.upToDate) return 'current';
    if (!agent.raw?.upgradeAvailable) return 'versionUnknown';
    if (!connectionReady()) return 'disconnected';
    if (!agent.online) return 'offline';
    if (!store.idleAgentUpgradeSupported) return 'serverUnsupported';
    if (agent.raw?.status === 'syncing') return 'syncing';
    if (agent.capabilities.includes('container_agent')) return 'container';
    if (!agent.capabilities.includes('remote_upgrade_safe')) return 'unsupported';
    if (!agent.capabilities.includes('remote_upgrade_idle')) return 'idleUnsupported';
    if (store.agentOperations?.[agent.id]?.restart?.pending) return 'restarting';
    if (activeAgentIds.value.has(agent.id) || agent.liveSessions.length || agent.raw?.status === 'busy'
        || agent.raw?.conversations?.some(conv => conv.processing || store.processingConversations?.[conv.id])) return 'active';
    return '';
  }

  const reasons = Vue.computed(() => Object.fromEntries(projectedAgents.value.map(agent => [agent.id, reason(agent)])));
  const candidates = Vue.computed(() => projectedAgents.value.filter(agent => reasons.value[agent.id] === ''));
  const batchPending = Vue.computed(() => Boolean(store.agentUpgradeBatch?.pending));
  const singleRequests = Vue.shallowReactive(new Map());
  const ownBatch = Vue.shallowRef(null);
  let disposed = false;

  function failureMessage(name, detail) {
    if (detail.reason === 'agent_busy') return `${name}\n${t('cosmos.upgrade.active')}`;
    if (detail.reason === 'agent_syncing') return `${name}\n${t('cosmos.upgrade.syncing')}`;
    if (detail.reason === 'idle_upgrade_unsupported') return `${name}\n${t('cosmos.upgrade.idleUnsupported')}`;
    if (detail.reason === 'node_incompatible') {
      return `${name}\n${t('chat.agent.nodeIncompatible', {
        current: detail.currentNode || '?', required: detail.requiredNode || '?', version: detail.version || '',
      })}`;
    }
    if (detail.reason === 'container_image_upgrade_required' || detail.reason === 'manual_upgrade_required') {
      const key = detail.reason === 'container_image_upgrade_required' ? 'containerImageUpgradeRequired' : 'manualUpgradeRequired';
      return `${name}\n${t(`chat.agent.${key}`, { version: detail.version || '?' })}`;
    }
    return `${t('cosmos.upgrade.failed', { name })}${detail.error ? `\n${detail.error}` : ''}`;
  }

  function onAck({ detail }) {
    const request = singleRequests.get(detail.agentId);
    if (!request || detail.requestId !== request.id || (detail.success && !detail.alreadyLatest)) return;
    singleRequests.delete(detail.agentId);
    result(detail.success
      ? `${request.name}\n${t('chat.agent.alreadyLatest', { version: detail.version || '?' })}`
      : failureMessage(request.name, detail), request.planetTheme, detail.agentId);
  }

  Vue.watch(() => store.agentOperations, (operations) => {
    for (const [agentId, request] of singleRequests) {
      const operation = operations[agentId]?.upgrade;
      if (operation?.requestId !== request.id || operation.pending) continue;
      singleRequests.delete(agentId);
      const key = operation.error === 'version_unconfirmed' ? 'versionUnconfirmed' : (operation.error ? 'timeout' : 'completed');
      result(t(`cosmos.upgrade.${key}`, { name: request.name, version: operation.targetVersion || '—' }), request.planetTheme, agentId);
    }
  });
  Vue.watch([() => store.agentUpgradeBatch, ownBatch], ([batch, own]) => {
    if (!own || batch?.id !== own.id || batch.pending) return;
    ownBatch.value = null;
    const results = Object.values(batch.results);
    const failures = batch.agentIds.filter(id => batch.results[id]?.status === 'failed');
    const summary = t('chat.agent.upgradeAllSummary', {
      upgraded: results.filter(item => item.status === 'upgraded').length,
      latest: results.filter(item => item.status === 'already_latest').length,
      failed: failures.length,
      skipped: own.skipped + results.filter(item => item.status === 'skipped').length,
    });
    const details = failures.map(id => {
      const outcome = batch.results[id];
      const name = own.names.get(id) || id;
      if (outcome.error === 'version_unconfirmed') return t('cosmos.upgrade.versionUnconfirmed', { name, version: outcome.version || '—' });
      if (outcome.error === 'timeout') return t('cosmos.upgrade.timeout', { name });
      return failureMessage(name, outcome);
    });
    result([summary, ...details].join('\n\n'));
  });

  Vue.onMounted(() => window.addEventListener('agent-upgrade-ack', onAck));
  Vue.onBeforeUnmount(() => {
    disposed = true;
    window.removeEventListener('agent-upgrade-ack', onAck);
  });

  // Resolve the theme once so delayed results still match the original confirmation.
  async function upgradeOne(agentId, planetTheme = planetForAgent(agentId) || 'system') {
    const agent = candidates.value.find(item => item.id === agentId);
    if (!agent || confirming.value || batchPending.value || singleRequests.size) return;
    confirming.value = true;
    try {
      const version = agent.raw.upgradeAvailable;
      if (!await confirmDialog(t('chat.agent.upgradeConfirm', { name: agent.name }), {
        ...dialogOptions('single', planetTheme, agentId), confirmLabel: t('cosmos.upgrade.confirm'),
      }) || disposed) return;
      if (!candidates.value.some(item => item.id === agentId && item.raw.upgradeAvailable === version) || !store.upgradeAgent(agentId, null, { requireIdle: true })) {
        result(t('cosmos.upgrade.notStarted'), planetTheme, agentId);
        return;
      }
      singleRequests.set(agentId, {
        id: store.agentOperations[agentId].upgrade.requestId,
        name: agent.name,
        planetTheme,
      });
    } finally {
      confirming.value = false;
    }
  }

  async function upgradeBulk() {
    if (confirming.value || batchPending.value || singleRequests.size || !candidates.value.length) return;
    const snapshot = candidates.value.map(agent => ({ id: agent.id, name: agent.name, version: agent.raw.upgradeAvailable }));
    // Current and unknown versions are not upgrade targets, not 'skipped' upgrades.
    const skipped = projectedAgents.value.filter(agent => agent.raw?.upgradeAvailable && reasons.value[agent.id])
      .map(agent => ({ name: agent.name, reason: reasons.value[agent.id] }));
    confirming.value = true;
    try {
      const message = t('cosmos.upgrade.bulkConfirm', { count: snapshot.length });
      const targets = snapshot.map(agent => `• ${agent.name}  ·  v${agent.version}`);
      const exclusions = skipped.length ? [t('cosmos.upgrade.skippedHeading'), ...skipped.map(agent => (
        `• ${agent.name} — ${t(`cosmos.upgrade.${agent.reason}`)}`
      ))] : [];
      if (!await confirmDialog([message, targets.join('\n'), exclusions.join('\n')].filter(Boolean).join('\n\n'), {
        ...dialogOptions('bulk', 'system'), confirmLabel: t('cosmos.upgrade.confirm'),
      }) || disposed) return;
      const confirmedVersions = new Map(snapshot.map(({ id, version }) => [id, version]));
      const canStart = id => !disposed && candidates.value.some(agent => (
        agent.id === id && agent.raw.upgradeAvailable === confirmedVersions.get(id)
      ));
      const ids = snapshot.map(agent => agent.id).filter(canStart);
      const started = ids.length && store.upgradeAllAgents(ids, { canStart });
      if (!started) {
        result(t('cosmos.upgrade.notStarted'));
        return;
      }
      ownBatch.value = { id: store.agentUpgradeBatch.id, skipped: skipped.length + snapshot.length - started, names: new Map(snapshot.map(({ id, name }) => [id, name])) };
    } finally {
      confirming.value = false;
    }
  }

  const upgrading = Vue.computed(() => batchPending.value ? 'batchPending' : singleRequests.size ? 'anotherPending' : '');
  const bulkUnavailable = Vue.computed(() => {
    if (!connectionReady() || !projectedAgents.value.some(agent => agent.online)) return '';
    if (!store.idleAgentUpgradeSupported) return 'serverUnsupported';
    const outdated = projectedAgents.value.filter(agent => agent.raw?.upgradeAvailable);
    if (outdated.length === 1) return reasons.value[outdated[0].id];
    return outdated.length > 1 ? 'noneEligible' : '';
  });
  const buttonReasons = Vue.computed(() => upgrading.value
    ? Object.fromEntries(Object.entries(reasons.value).map(([id, value]) => [id, value || upgrading.value]))
    : reasons.value);
  return { reasons: buttonReasons, count: Vue.computed(() => candidates.value.length), bulkUnavailable, upgrading, upgradeOne, upgradeBulk };
}
