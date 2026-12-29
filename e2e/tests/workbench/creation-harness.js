export const workDir = '/workspace/story';
export const harness = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/styles/variables.css"><link rel="stylesheet" href="/styles/canvas.css"><link rel="stylesheet" href="/styles/creation-workbench.css">
<style>html,body,#app {height:100%;margin:0} #app {display:flex;flex-direction:column} #app > .workbench-capability-host {min-height:0;flex:1;display:flex} .creation-wb {min-width:0;min-height:0;flex:1}</style>
<script src="/vendor/marked.min.js"></script><script src="/vendor/vue.global.prod.js"></script><script src="/vendor/vue-demi.iife.js"></script><script src="/vendor/pinia.iife.prod.js"></script>
</head><body><div id="app"></div><script type="module">
import WorkbenchCapabilityHost from '/components/WorkbenchCapabilityHost.js';
import ChatInput from '/components/ChatInput.js';
import { addCanvasContextRef, provideCanvasComposerDraft } from '/utils/canvas-context.js';
import { yeaftSessionIdentityKey } from '/stores/helpers/yeaft-session-identity.js';
import { useChatStore } from '/stores/chat.js';
import { useAuthStore } from '/stores/auth.js';
import { useVpStore } from '/stores/vp.js';
import { useSessionsStore } from '/stores/sessions.js';
import { useCreationsStore } from '/stores/creations.js';
import { useCreationDocVersionsStore } from '/stores/creation-doc-versions.js';
import { workbenchRouteKey, workbenchWorkspaceGeneration } from '/utils/workbench-route.js';
import translations from '/i18n/en.js';
const pinia = Pinia.createPinia();
Pinia.setActivePinia(pinia);
Pinia.useChatStore = useChatStore;
Pinia.useAuthStore = useAuthStore;
Pinia.useVpStore = useVpStore;
Pinia.useSessionsStore = useSessionsStore;
const chat = useChatStore(pinia);
const creations = useCreationsStore(pinia);
const query = new URLSearchParams(location.search);

Object.assign(useAuthStore(pinia), { isAuthenticated: true, userId: query.get('account') || 'writer-user' });
const route = { runtimeProvider: 'yeaft', agentId: 'writer', sessionId: 'drafting' };
const routeKey = workbenchRouteKey(route);
const workDir = ${JSON.stringify(workDir)};
creations.byAgent.writer = { loaded: true, list: [
  { id: 'story', title: 'Story', category: 'book', rootDir: workDir, sessionId: 'drafting', workspaceBindingRevision: query.get('binding') || 'rev-story-1' },
  { id: 'other', title: 'Other Story', category: 'book', rootDir: '/workspace/other', workspaceBindingRevision: 'rev-other-1' },
] };
window.openCreationTarget = creationId => window.dispatchEvent(new CustomEvent('workbench-creation-target', {
  detail: { agentId: route.agentId, routeKey, creationId },
}));
Object.assign(chat, { currentAgent: 'writer', currentView: 'yeaft', yeaftActiveSessionFilter: 'drafting',
  connectionState: 'connected', authenticated: true, workbenchRouteProtocolSupported: true, creationDocVersionsSupported: true,
  yeaftStatusByAgent: { writer: { availableModels: [
    { id: 'model-a', ref: 'provider/model-a', provider: 'provider', label: 'Model A', effortOptions: ['medium', 'xhigh'] },
    { id: 'model-b', ref: 'provider/model-b', provider: 'provider', label: 'Model B', effortOptions: ['medium'] },
    { id: 'model-c', ref: 'provider/model-c', provider: 'provider', label: 'Model C', effortOptions: ['high', 'max'] },
  ] } },
  agents: [{ id: 'writer', online: true, capabilities: ['creation_workbench_files', 'creation_doc_versions', 'creation_doc_versions_enhanced', 'creation_reference_chunks', 'creation_reference_safe_write', ...(window.writingRPC || query.has('writing') ? ['creation_inline_writing'] : [])] }] });
window.enableChapterReview = () => chat.agents[0].capabilities.push('creation_comment_review');
window.useReadOnlyReferenceAgent = () => {
  chat.agents[0].capabilities = chat.agents[0].capabilities.filter(key => key !== 'creation_reference_safe_write');
};
window.writingEvent = event => creations.handleCreationEvent({ agentId: route.agentId, event });
window.sessionSends = [];
window.editRequests = [];
window.focusSessionBatch = (batchId, versionCount, filePath = 'README.md') => useCreationDocVersionsStore(pinia).requestFocusBatch({
  agentId: route.agentId, creationId: 'story', bindingRevision: 'rev-story-1', filePath, batchId, versionCount,
});
window.referenceNotes = () => addCanvasContextRef(routeKey, { kind: 'source', fileName: 'notes.md', filePath: workDir + '/sources/notes.md' });
window.setSessionProcessing = async value => {
  chat.yeaftProcessingSessions[yeaftSessionIdentityKey(route.agentId, route.sessionId)] = value;
  await Vue.nextTick();
};
window.emitEdit = (type, fields) => creations.handleCreationEvent({ agentId: route.agentId,
  event: { type, jobId: 'edit-1', creationId: 'story', ...fields },
});
chat.sendWsMessage = msg => {
  if (msg.type === 'creation_request') {
    if (['inline_edit', 'cancel_ai_job'].includes(msg.op)) window.editRequests.push(msg);
    if (window.writingRPC && ['get_writing_state','set_writing_state','inline_edit','review_document','cancel_ai_job'].includes(msg.op)) {
      window.writingRPC(msg).then(reply => creations.handleCreationResponse({ ...msg, type: 'creation_response', ...reply }));
      return true;
    }
    if (msg.op.includes('doc_version') || msg.op.endsWith('_writing_state')) {
      fetch('/creation-rpc', { method: 'POST', body: JSON.stringify(msg) }).then(res => res.json()).then(reply => {
        creations.handleCreationResponse({ ...msg, type: 'creation_response', ...reply });
      });
      return true;
    }
    const data = msg.op === 'inline_edit' ? { jobId: 'edit-1', status: 'running' } : {};
    queueMicrotask(() => creations.handleCreationResponse({ ...msg, type: 'creation_response', ok: true, data }));
    return true;
  }
  fetch('/workbench', { method: 'POST', body: JSON.stringify(msg) }).then(res => res.json()).then(result => {
    window.dispatchEvent(new CustomEvent('workbench-message', { detail: { ...msg, ...result } }));
  });
  return true;
};
const t = (key, values = {}) => (translations[key] || key).replace(/\\{(\\w+)\\}/g, (_, name) => values[name] ?? name);
const CapabilityHost = { ...WorkbenchCapabilityHost, components: { ...WorkbenchCapabilityHost.components,
  TerminalTab: { template: '<div>Test terminal</div>' } } };
const app = Vue.createApp({ setup() {
  const draftKey = Vue.ref('story-chat');
  const creationRouteVisible = Vue.ref(true);
  const activeCapability = Vue.ref('creation');
  const panelVisible = Vue.ref(true);
  window.showCreationRoute = visible => { creationRouteVisible.value = visible; };
  window.setActiveCapability = value => { activeCapability.value = value; };
  window.setPanelVisible = visible => { panelVisible.value = visible; };
  const routeProps = { ...route, routeKey, workDir, conversationId: '_workbench:' + routeKey,
    workspaceGeneration: workbenchWorkspaceGeneration(routeKey, workDir) };
  if (query.has('open')) Vue.provide('workbench-creation-target', {
    ...routeProps, seq: 1, creationId: query.get('open'),
  });
  provideCanvasComposerDraft(chat, draftKey);
  return () => [Vue.h(Vue.KeepAlive, null, { default: () => creationRouteVisible.value
    ? Vue.withDirectives(Vue.h(CapabilityHost, { key: routeKey, routeProps, activeCapability: activeCapability.value,
      panelVisible: panelVisible.value, retainedCapabilities: ['creation', 'terminal'] }), [[Vue.vShow, panelVisible.value]])
    : Vue.h('div', { key: 'other-route' }, 'Other route') }),
    Vue.h(ChatInput, { class: 'test-composer', draftKey: draftKey.value, canvasRouteKey: routeKey,
      sendFn: text => { window.sessionSends.push(text); return true; } })];
} });
app.use(pinia);
if (window.writingRPC || query.has('writing')) {
  const { createI18n } = await import('/utils/i18n.js');
  createI18n(app, { en: translations, 'zh-CN': (await import('/i18n/zh-CN.js')).default });
} else {
  app.provide('t', t);
  app.config.globalProperties.$t = t;
}
document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme');
app.mount('#app');
</script></body></html>`;
