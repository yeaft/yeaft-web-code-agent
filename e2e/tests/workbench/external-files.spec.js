import { test as base, expect } from '@playwright/test';
import { parseUploadFrame } from '../../../agent/upload-frame.js';
import { createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useTestServer } from '../../fixtures/test-server.js';
import { handleUploadToDir, handleCreateFile, handleListDirectory, handleReadFile, handleWriteFile } from '../../../agent/workbench/file-ops.js';
import { handleFileSearch } from '../../../agent/workbench/file-search.js';
import { handleGitStatus } from '../../../agent/workbench/git-ops.js';
import { directRequest } from '../../../agent/workbench/direct.js';
import agentContext from '../../../agent/context.js';

// Component + Agent integration, not an authenticated Server/owner-relay test.
// Production WorkbenchPanel, FilesTab, chat/session stores and Agent handlers run
// unchanged. Only transport, Server-side preview storage and the session selector
// are a loopback harness. Fixtures live in a disposable tmpdir, never an instance.
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const OWNER = { runtimeProvider: 'yeaft', agentId: 'agent-b', sessionId: 'session-y' };
const ROUTE = 'yeaft:agent-b:session-y';
const ORIGINAL_TEXT = 'Real file outside the session workspace.\nOriginal disk content.\n';
const EDITED_TEXT = 'Edited through the real Files editor.\nSaved outside the session workspace.\n';

function bitmap(width, height) {
  const stride = Math.ceil(width * 3 / 4) * 4;
  const bytes = Buffer.alloc(54 + stride * height);
  bytes.write('BM');
  bytes.writeUInt32LE(bytes.length, 2);
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(width, 18);
  bytes.writeInt32LE(height, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  bytes.writeUInt32LE(stride * height, 34);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = 54 + y * stride + x * 3;
      bytes[offset] = 0x33; bytes[offset + 1] = 0x66; bytes[offset + 2] = 0xcc;
    }
  }
  return bytes;
}

function mountHarness(config) {
  const { createApp, nextTick } = Vue;
  const pinia = Pinia.createPinia();
  Pinia.setActivePinia(pinia);
  window.Pinia.useChatStore = useChatStore;
  window.Pinia.useSessionsStore = useSessionsStore;
  const store = useChatStore(pinia);
  const sessions = useSessionsStore(pinia);
  Object.assign(sessions, {
    inventoryIdentityMode: 'agent-scoped',
    activeSessionId: 'session-y', activeSessionKey: 'agent-b\u001fsession-y',
    sessionOrder: ['agent-b\u001fsession-y', 'agent-b\u001fsession-z', 'agent-a\u001fsession-y'],
    sessions: {
      'agent-b\u001fsession-y': { id: 'session-y', agentId: 'agent-b', workDir: config.workDir },
      'agent-b\u001fsession-z': { id: 'session-z', agentId: 'agent-b', workDir: config.otherSessionDir },
      'agent-a\u001fsession-y': { id: 'session-y', agentId: 'agent-a', workDir: config.otherAgentDir },
    },
  });
  const capabilities = ['workbench_upload_chunks', 'file_editor', 'workbench_session_routes'];
  Object.assign(store, {
    authenticated: !config.webSocket, connectionState: config.webSocket ? 'disconnected' : 'connected', currentView: 'yeaft',
    // Intentionally disagree with the selected Session owner.
    currentAgent: 'agent-a', currentAgentInfo: { id: 'agent-a', workDir: config.otherAgentDir, capabilities },
    agents: [
      { id: 'agent-a', workDir: config.otherAgentDir, capabilities },
      { id: 'agent-b', workDir: config.workDir, capabilities },
    ],
    yeaftActiveSessionFilter: 'session-y', yeaftConversationId: 'unrelated-page-conversation',
    yeaftConversationIdsByAgent: { 'agent-b': 'yeaft-agent-b', 'agent-a': 'yeaft-agent-a' },
    workbenchRouteProtocolSupported: config.webSocket ? null : true, workbenchExpanded: true,
    currentWorkDir: config.otherAgentDir, theme: 'light',
  });
  const sent = [];
  const received = [];
  const frames = [];
  const bridgeErrors = [];
  const pending = new Set();
  if (config.webSocket) {
    // Observe production message dispatch without replacing send/parse/handlers.
    window.addEventListener('workbench-message', event => received.push(event.detail));
    store.$onAction(({ name, args }) => {
      if (name === 'sendWsMessage') sent.push(structuredClone(args[0]));
      if (name === 'handleMessage') frames.push(structuredClone(args[0]));
    });
  } else store.sendWsMessage = message => {
    sent.push(structuredClone(message));
    // Agent dispatch is serialized, but replies may be delayed/reordered by a
    // test route without blocking independent requests from the real component.
    const request = (async () => {
      const response = await fetch('/bridge', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message),
      });
      if (!response.ok) throw new Error(await response.text());
      for (const result of await response.json()) {
        received.push(result);
        window.dispatchEvent(new CustomEvent('workbench-message', { detail: result }));
      }
    })().catch(error => { bridgeErrors.push(String(error)); });
    pending.add(request);
    request.finally(() => pending.delete(request));
    return true;
  };
  const t = (key, values = {}) => (translations[key] || key)
    .replace(/\{(\w+)\}/g, (_, name) => values[name] ?? `{${name}}`);
  // Panel deliberately unmounts unavailable capabilities when connect() resets
  // protocol flags. Keep the real FilesTab mounted in socket mode to exercise
  // its interruption/resume contract rather than Panel's capability gate.
  const route = { runtimeProvider: 'yeaft', agentId: 'agent-b', sessionId: 'session-y' };
  const routeKey = workbenchRouteKey(route);
  const app = createApp(config.webSocket && !config.panel ? {
    components: { FilesTab },
    setup: () => ({ mounted: Vue.ref(false), routeProps: Vue.reactive({
      ...route, routeKey, conversationId: `_workbench:${routeKey}`, workDir: config.workDir,
      workspaceGeneration: workbenchWorkspaceGeneration(routeKey, config.workDir),
    }) }),
    template: '<FilesTab v-if="mounted" v-bind="routeProps"/>',
  } : { components: { WorkbenchPanel }, template: '<WorkbenchPanel/>' });
  app.use(pinia);
  app.provide('t', t);
  app.config.globalProperties.$t = t;
  const root = app.mount('#app');
  window.harness = {
    unmountFiles() { root.mounted = false; },
    async mountFiles(owner = route) {
      const key = workbenchRouteKey(owner);
      Object.assign(root.routeProps, owner, {
        routeKey: key, conversationId: `_workbench:${key}`,
        workspaceGeneration: workbenchWorkspaceGeneration(key, config.workDir),
      });
      root.mounted = true;
      await nextTick();
    },
    store, sessions, sent, received, frames, bridgeErrors,
    async selectSession(agentId, sessionId) {
      sessions.activeSessionKey = `${agentId}\u001f${sessionId}`;
      sessions.activeSessionId = sessionId;
      store.yeaftActiveSessionFilter = sessionId;
      await nextTick();
    },
    async idle() { while (pending.size) await Promise.all([...pending]); await nextTick(); },
    async openFile(path, ownerKey = 'yeaft:agent-b:session-y') {
      window.dispatchEvent(new CustomEvent('workbench-open-file-in-active-view', { detail: {
        filePath: path, workbenchRouteKey: ownerKey, hideTree: true,
      } }));
      await nextTick();
    },
  };
  if (config.webSocket) store.connect();
}

function html(config) {
  return `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/styles/variables.css"><link rel="stylesheet" href="/styles/workbench.css"><link rel="stylesheet" href="/styles/files.css"><link rel="stylesheet" href="/styles/terminal.css"><link rel="stylesheet" href="/styles/chat-messages.css"><link rel="stylesheet" href="/vendor/codemirror.min.css">
<style>html,body,#app{height:100%;margin:0}#app{display:flex}.workbench-panel{height:100%}</style>
<script src="/vendor/vue.global.prod.js"></script><script src="/vendor/vue-demi.iife.js"></script><script src="/vendor/pinia.iife.prod.js"></script><script src="/vendor/codemirror.min.js"></script>
</head><body><div id="app"></div><script type="module">
import { useChatStore } from '/stores/chat.js';
import { useSessionsStore } from '/stores/sessions.js';
import WorkbenchPanel from '/components/WorkbenchPanel.js';
import FilesTab from '/components/FilesTab.js';
import { workbenchRouteKey, workbenchWorkspaceGeneration } from '/utils/workbench-route.js';
import translations from '/i18n/en.js';
(${mountHarness.toString()})(${JSON.stringify(config)});
</script></body></html>`;
}

class ExternalFilesServer {
  requests = [];
  results = [];
  previews = new Map();
  pending = Promise.resolve();
  sockets = [];
  socketFrames = [];
  socketErrors = [];
  heldListings = [];
  holdDirectories = new Set();

  constructor({ webSocket = false } = {}) { this.webSocket = webSocket; this.panel = false; }

  async start() {
    this.directory = await mkdtemp(join(tmpdir(), 'yeaft-external-files-e2e-'));
    this.workDir = join(this.directory, 'workspace');
    this.externalDir = join(this.directory, 'external');
    this.otherSessionDir = join(this.directory, 'other-session');
    this.otherAgentDir = join(this.directory, 'other-agent');
    for (const directory of [this.workDir, this.externalDir, this.otherSessionDir, this.otherAgentDir]) {
      await mkdir(directory);
    }
    this.textPath = join(this.externalDir, 'external.txt');
    this.imagePath = join(this.externalDir, 'external.bmp');
    this.deepDir = join(this.workDir, 'first-long-directory', 'second-long-directory', 'third-long-directory');
    this.deepPath = join(this.deepDir, 'deep-file.txt');
    await mkdir(this.deepDir, { recursive: true });
    await writeFile(this.deepPath, 'Deep file content.\n');
    this.image = bitmap(32, 24);
    await writeFile(this.textPath, ORIGINAL_TEXT);
    await writeFile(this.imagePath, this.image);
    await writeFile(join(this.workDir, 'workspace.txt'), 'Session workspace, not the external folder.\n');
    await writeFile(join(this.otherSessionDir, 'other-session.txt'), 'Another session.\n');
    await writeFile(join(this.otherAgentDir, 'other-agent.txt'), 'Same session id, another Agent.\n');
    this.server = createServer((request, response) => {
      this.serve(request, response).catch(error => {
        if (!response.headersSent) response.writeHead(500);
        response.end(String(error));
      });
    });
    if (this.webSocket) {
      this.wss = new WebSocketServer({ server: this.server });
      this.wss.on('connection', (socket, request) => {
        this.sockets.push(socket);
        if (new URL(request.url, 'http://localhost').searchParams.get('type') !== 'web') {
          this.socketErrors.push('Expected production web socket URL');
        }
        socket.on('error', error => this.socketErrors.push(String(error)));
        socket.on('message', (data, binary) => {
          const message = binary ? parseUploadFrame(data) : JSON.parse(data.toString());
          if (!message) { this.socketErrors.push('Invalid frame'); return; }
          if (binary) this.uploadBytes = (this.uploadBytes || 0) + data.length;
          this.socketFrames.push({ connection: this.sockets.indexOf(socket), message });
          const result = this.pending.then(async () => {
            if (message.type === 'client_hello') return; // Handshake stages are controlled by the test.
            if (message.type === 'get_agents') {
              // Do not replace the selected Session or use Server inventory to
              // synthesize directory/file responses. Complete only the handshake side request.
              this.sendFrame({ type: 'yeaft_session_hydrate_complete', requestId: message.requestId, ok: false, error: 'harness_no_inventory' }, socket);
              return;
            }
            if (message.type === 'ping') { this.sendFrame({ type: 'pong', requestId: message.requestId }, socket); return; }
            if (message.uploadChunk?.offset === 4194304) await this.holdSecond;
            const results = await this.dispatch(message);
            if (binary) delete message.uploadChunk.data;
            if (message.type === 'list_directory' && this.holdDirectories.delete(message.dirPath)) {
              this.heldListings.push({ message, results });
            } else for (const response of results) this.sendFrame(response, socket);
          });
          this.pending = result.catch(error => this.socketErrors.push(String(error)));
        });
      });
    }
    await new Promise((ok, fail) => {
      this.server.once('error', fail); this.server.listen(0, '127.0.0.1', ok);
    });
    this.url = `http://127.0.0.1:${this.server.address().port}`;
  }

  sendFrame(message, socket = this.sockets.at(-1)) {
    if (socket?.readyState === 1) socket.send(JSON.stringify(message));
    else throw new Error(`Cannot send ${message.type}: loopback socket is not open`);
  }

  authenticate() {
    this.sendFrame({ type: 'auth_result', success: true, acceptPlaintext: true, workbenchUploadProtocol: 1, yeaftSessionInventoryComplete: true });
  }

  acknowledgeHello(workCenterWorkbenchProtocol = 1) {
    this.sendFrame({ type: 'client_hello_ack', workbenchRouteProtocol: 1, workCenterWorkbenchProtocol });
  }

  async dispatch(message) {
    this.requests.push(message);
    // Tab persistence belongs to Server, not these Agent file handlers. It is
    // synthesized only for the tab-restore test; file/directory replies are real.
    if (message.type === 'restore_file_tabs' && this.restoreFiles) return [{ ...message, type: 'file_tabs_restored', openFiles: this.restoreFiles.map(path => ({ path })), activeIndex: this.restoreIndex || 0 }];
    if (['restore_file_tabs', 'update_file_tabs'].includes(message.type)) return [];
    const handler = { direct_file: message => directRequest(message, this.sockets.at(-1)), upload_to_dir: handleUploadToDir, create_file: handleCreateFile, list_directory: handleListDirectory, read_file: handleReadFile, write_file: handleWriteFile, file_search: handleFileSearch, git_status: handleGitStatus }[message.type];
    if (!handler) throw new Error(`Unexpected bridge request: ${message.type}`);
    const results = [];
    const previous = { ws: agentContext.ws, sendToServer: agentContext.sendToServer, CONFIG: agentContext.CONFIG };
    try {
      agentContext.CONFIG = { workDir: this.workDir };
      agentContext.sendToServer = result => { results.push(result); return 'sent'; };
      agentContext.ws = this.sockets.at(-1);
      await handler({ ...message, _requestClientId: 'client', _requestUserId: 'owner', _workbenchRequestId: 'server-id' });
    } finally { Object.assign(agentContext, previous); }
    this.results.push(...results);
    return results.map(result => {
      // Mimic only Server preview storage, using bytes returned by the real
      // Agent. Never re-read the source or synthesize a successful file reply.
      const relayed = { ...result, agentId: message.agentId, requestId: message.requestId };
      if (result.type === 'file_content' && result.binary && !result.error) {
        const id = `asset-${this.previews.size + 1}`;
        this.previews.set(id, { bytes: Buffer.from(result.content, 'base64'), mimeType: result.mimeType });
        delete relayed.content;
        relayed.previewUrl = `/preview/${id}`;
      }
      return relayed;
    });
  }

  async serve(request, response) {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/bridge' && request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const message = JSON.parse(Buffer.concat(chunks).toString());
      const result = this.pending.then(() => this.dispatch(message));
      this.pending = result.catch(() => {});
      const results = await result;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(results));
      return;
    }
    if (url.pathname === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end(html({ workDir: this.browserWorkDir || this.workDir, otherSessionDir: this.otherSessionDir, otherAgentDir: this.otherAgentDir, webSocket: this.webSocket, panel: this.panel }));
      return;
    }
    if (url.pathname.startsWith('/preview/')) {
      const preview = this.previews.get(url.pathname.split('/').pop());
      if (!preview) { response.writeHead(404).end(); return; }
      response.writeHead(200, { 'Content-Type': preview.mimeType, 'Content-Length': preview.bytes.length });
      response.end(preview.bytes);
      return;
    }
    // Match server/index.js: web/ is the static root, not a URL prefix.
    const file = resolve(ROOT, 'web', `.${url.pathname}`);
    if (!file.startsWith(join(ROOT, 'web') + sep)) { response.writeHead(404).end(); return; }
    try {
      // Optional read-only candidate used for red/green validation from an
      // independent test worktree; no production source is copied or modified.
      const body = await readFile(url.pathname === '/components/FilesTab.js'
        && process.env.E2E_FILES_TAB_SOURCE ? process.env.E2E_FILES_TAB_SOURCE : file);
      response.writeHead(200, { 'Content-Type': extname(file) === '.css' ? 'text/css' : 'text/javascript' });
      response.end(body);
    } catch { response.writeHead(404).end(); }
  }

  async stop() {
    if (this.wss) {
      for (const socket of this.wss.clients) socket.terminate();
      await new Promise(ok => this.wss.close(ok));
    }
    if (this.server) {
      this.server.closeIdleConnections();
      await new Promise(ok => this.server.close(ok));
    }
    await this.pending;
    if (this.directory) await rm(this.directory, { recursive: true, force: true });
  }
}

const test = base.extend({ harness: async ({}, use) => useTestServer(new ExternalFilesServer(), use) });

async function openFiles(page) {
  // Panel restores route-local expansion on mount/switch, just as the app does.
  await page.evaluate(() => { window.harness.store.workbenchExpanded = true; });
  await page.locator('[data-workbench-capability="files"]').click();
  await expect(page.locator('.files-tab')).toBeVisible();
}

async function selectExternalFolder(page, harness) {
  await page.goto(harness.url);
  await openFiles(page);
  await expect(page.locator('.vscode-folder-name')).toHaveAttribute('title', harness.workDir);
  await expect(page.locator('.tree-name').filter({ hasText: /^workspace\.txt$/ })).toBeVisible();
  await page.locator('.vscode-action-btn[title="Open Folder"]').click();
  await expect(page.locator('.folder-picker-current')).toHaveText(harness.workDir);
  // Both directories are siblings under the disposable root. Navigate the
  // real picker, rather than injecting an external path or file into a tab.
  await page.locator('.folder-picker-path button').click();
  await expect(page.locator('.folder-picker-current')).toHaveText(harness.directory);
  await page.locator('.folder-picker-item').filter({ hasText: /^external$/ }).click();
  await page.locator('.folder-picker-footer button').click();
  await expect(page.locator('.folder-picker-overlay')).toHaveCount(0);
  await expect(page.locator('.vscode-folder-name')).toHaveAttribute('title', harness.externalDir);
  await expect(page.locator('.tree-name').filter({ hasText: /^external\.txt$/ })).toBeVisible();
  const picker = harness.requests.filter(message => message.workbenchScope === 'files-folder-picker');
  expect(picker).toHaveLength(2);
  for (const message of picker) {
    expect(message).toMatchObject({
      agentId: OWNER.agentId, workbenchRoute: OWNER, workDir: harness.workDir,
      workbenchRouteKey: ROUTE, conversationId: `_workbench:${ROUTE}:files-folder-picker`,
    });
  }
}

async function expectRealRead(page, harness, path) {
  await expect.poll(() => harness.results.some(result => result.type === 'file_content' && result.requestedFilePath === path)).toBe(true);
  const result = harness.results.find(result => result.type === 'file_content' && result.requestedFilePath === path);
  await page.evaluate(() => window.harness.idle());
  expect(await page.evaluate(() => window.harness.bridgeErrors)).toEqual([]);
  // A baseline failure explicitly exposes the Agent error instead of timing out
  // on a missing editor/image or hiding the outside-workspace response.
  if (result.error) await expect(page.locator('.file-load-error')).toContainText(result.error);
  expect(result.error, JSON.stringify(result)).toBeFalsy();
  expect(result.filePath).toBe(path);
  expect(result.workbenchRouteKey).toBe(ROUTE);
  const request = harness.requests.find(message => message.type === 'read_file' && message.filePath === path);
  expect(request).toMatchObject({
    agentId: OWNER.agentId, workbenchRoute: OWNER, workDir: harness.workDir,
    workbenchRouteKey: ROUTE, conversationId: `_workbench:${ROUTE}`, workbenchScope: 'main',
  });
  expect(request.workbenchWorkspaceGeneration).toMatch(new RegExp(`^${ROUTE}@`));
  return result;
}

async function expectOriginalOwner(page, harness) {
  expect(await page.evaluate(() => ({
    route: window.harness.store.activeSessionRoute,
    workDir: window.harness.store.effectiveWorkDir,
    currentAgent: window.harness.store.currentAgent,
    session: window.harness.sessions.sessionById('session-y', 'agent-b'),
  }))).toMatchObject({
    route: OWNER, workDir: harness.workDir, currentAgent: 'agent-a',
    session: { id: 'session-y', agentId: 'agent-b', workDir: harness.workDir },
  });
}

test('overflowing file breadcrumbs keep a themed draggable scrollbar', async ({ page, harness }) => {
  await selectExternalFolder(page, harness);
  await page.locator('.tree-name').filter({ hasText: /^external\.txt$/ }).click();
  const path = page.locator('.file-content-path');
  await expect(path).toContainText('external.txt');
  for (const theme of ['light', 'dark']) {
    const style = await path.evaluate((nav, theme) => {
      document.documentElement.dataset.theme = theme;
      nav.style.maxWidth = '120px';
      nav.scrollLeft = nav.scrollWidth;
      return {
        scrolled: nav.scrollLeft > 0,
        height: getComputedStyle(nav, '::-webkit-scrollbar').height,
        track: getComputedStyle(nav, '::-webkit-scrollbar-track').backgroundColor,
        thumb: getComputedStyle(nav, '::-webkit-scrollbar-thumb').backgroundColor,
        border: getComputedStyle(nav.parentElement).borderBottomColor,
      };
    }, theme);
    expect(style).toMatchObject({ scrolled: true, height: '8px', track: 'rgba(0, 0, 0, 0)', thumb: style.border });
  }
});

test('ordinary Session Files selects, reads and saves outside workDir without moving Agent/session ownership', async ({ page, harness }) => {
  await selectExternalFolder(page, harness);
  await expectOriginalOwner(page, harness);
  await page.locator('.tree-name').filter({ hasText: /^external\.txt$/ }).click();
  const result = await expectRealRead(page, harness, harness.textPath);
  expect(result.content).toBe(ORIGINAL_TEXT);
  await expect(page.locator('.CodeMirror')).toContainText('Original disk content.');
  await page.locator('.CodeMirror').click();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText(EDITED_TEXT);
  await expect(page.locator('.file-content-dirty')).toBeVisible();
  const save = page.locator('.file-content-actions button[title="Save (Ctrl+S)"]');
  await save.click();
  await expect.poll(() => readFile(harness.textPath, 'utf8')).toBe(EDITED_TEXT);
  await expect(page.locator('.file-content-dirty')).toHaveCount(0);
  await expect(save).toBeDisabled();
  expect(harness.requests.find(message => message.type === 'write_file')).toMatchObject({
    filePath: harness.textPath, content: EDITED_TEXT, workDir: harness.workDir,
    agentId: OWNER.agentId, workbenchRoute: OWNER, workbenchRouteKey: ROUTE,
    conversationId: `_workbench:${ROUTE}`,
  });
  expect(harness.results.find(message => message.type === 'file_saved')).toMatchObject({ success: true, filePath: harness.textPath });
  await expectOriginalOwner(page, harness);

  // The same mounted Panel must not expose this external tree/tab to another
  // Session, or to an identically named Session on another Agent.
  for (const [agentId, sessionId, directory, file] of [
    ['agent-b', 'session-z', harness.otherSessionDir, 'other-session.txt'],
    ['agent-a', 'session-y', harness.otherAgentDir, 'other-agent.txt'],
  ]) {
    await page.evaluate(([agentId, sessionId]) => window.harness.selectSession(agentId, sessionId), [agentId, sessionId]);
    await openFiles(page);
    await expect(page.locator('.vscode-folder-name')).toHaveAttribute('title', directory);
    await expect(page.locator('.tree-name').filter({ hasText: file })).toBeVisible();
    await expect(page.locator('.workbench-item-tab').filter({ hasText: 'external.txt' })).toHaveCount(0);
    await expect(page.locator('.CodeMirror')).toHaveCount(0);
    expect(harness.requests.some(message => message.type === 'list_directory' && message.dirPath === directory
      && message.agentId === agentId && message.workbenchRoute.sessionId === sessionId)).toBe(true);
  }
  await page.evaluate(() => window.harness.selectSession('agent-b', 'session-y'));
  await expect(page.locator('.vscode-folder-name')).toHaveAttribute('title', harness.externalDir);
  await expect(page.locator('.CodeMirror')).toContainText('Edited through the real Files editor.');
  await expect(page.locator('.file-content-dirty')).toHaveCount(0);
  await expectOriginalOwner(page, harness);
  expect(await page.evaluate(() => window.harness.bridgeErrors)).toEqual([]);
});

// A loopback frame barrier drains production onmessage + Vue's batched watchers,
// then the serialized Agent dispatcher. Negative assertions need not sleep for
// a reconnect timeout or mistake "not sent yet" for "never retried".

// One real Files -> Agent bytes -> worker -> shared table workflow, across themes
// and narrow layouts. This is not a mocked sheet_to_html/component harness.

const socketTest = base.extend({ harness: async ({}, use) => useTestServer(new ExternalFilesServer({ webSocket: true }), use) });

socketTest('Files drop reports each confirmed slice, queued files and oversize errors', async ({ page, harness }) => {
  const count = process.env.LARGE_UPLOAD_TEST ? 50 : 2;
  socketTest.setTimeout(120000);
  await page.goto(harness.url);
  await expect.poll(() => harness.sockets.length).toBe(1);
  harness.authenticate();
  harness.acknowledgeHello();
  await page.waitForFunction(() => window.harness.store.workbenchRouteProtocolSupported);
  await page.evaluate(() => window.harness.mountFiles());
  await expect(page.locator('.tree-name').filter({ hasText: /^workspace\.txt$/ })).toBeVisible();
  let release;
  harness.holdSecond = new Promise(resolve => { release = resolve; });
  const started = Date.now();
  await page.locator('.file-col-tree').evaluate((el, count) => {
    const dataTransfer = new DataTransfer();
    const block = new Blob([new Uint8Array(4194304).fill(42)]);
    dataTransfer.items.add(new File(Array(count).fill(block), 'first.bin'));
    dataTransfer.items.add(new File([], 'empty.txt'));
    dataTransfer.items.add(new File(Array(65).fill(block), 'large.bin'));
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }, count);
  const rows = page.locator('.files-upload');
  try {
    await expect.poll(() => harness.results.some(r => r.written === 4194304)).toBe(true);
    await expect(rows.nth(0)).toContainText(`${Math.floor(1000 / count) / 10}%`);
    await expect(rows.nth(1)).toHaveAttribute('data-state', 'queued');
    await expect(rows.nth(2)).toContainText('256 MiB');
  } finally { release(); }
  await expect(page.locator('.files-upload[data-state="done"]')).toHaveCount(2, { timeout: 90000 });
  const durationMs = Date.now() - started;
  let size = 0;
  for await (const part of createReadStream(join(harness.workDir, 'first.bin'))) {
    size += part.length;
    expect(part.equals(Buffer.alloc(part.length, 42))).toBe(true);
  }
  expect(size).toBe(count * 4194304);
  expect(harness.uploadBytes).toBeLessThan(size + (count + 1) * 2048);
  expect(await readFile(join(harness.workDir, 'empty.txt'))).toHaveLength(0);
  expect(harness.requests.filter(r => r.type === 'upload_to_dir')).toHaveLength(count + 1);
  if (process.env.LARGE_UPLOAD_TEST) console.log({ size, frameBytes: harness.uploadBytes, durationMs });
});

test('legacy Agent accepts a 2 MiB subfolder drop once, without a duplicate at root', async ({ page, harness }) => {
  await page.goto(harness.url);
  await openFiles(page);
  await page.evaluate(() => { window.harness.store.agents[1].capabilities = ['file_editor', 'workbench_session_routes']; });
  await page.locator('.tree-dir').filter({ hasText: 'first-long-directory' }).evaluate(el => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([new Uint8Array(2097152).fill(255)], 'legacy.bin'));
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  });
  await expect(page.locator('.files-upload[data-state="done"]')).toHaveCount(1);
  await page.evaluate(() => window.harness.idle());
  expect(harness.requests.filter(r => r.type === 'upload_to_dir')).toHaveLength(1);
  expect((await readFile(join(harness.workDir, 'first-long-directory', 'legacy.bin'))).equals(Buffer.alloc(2097152, 255))).toBe(true);
});

socketTest('Direct Files reuses one peer across remounts and round trips binary slices', async ({ page, harness }) => {
  socketTest.skip(!process.env.DIRECT_FILES_TEST, 'Requires optional Agent WebRTC binding');
  socketTest.setTimeout(150000);
  await page.goto(harness.url);
  await expect.poll(() => harness.sockets.length).toBe(1);
  harness.authenticate();
  harness.acknowledgeHello();
  await page.waitForFunction(() => window.harness.store.workbenchRouteProtocolSupported);
  await page.evaluate(() => {
    const { store } = window.harness;
    store.workbenchDirectSupported = true;
    store.agents[1].capabilities.push('workbench_direct_v1');
    return window.harness.mountFiles();
  });
  await expect.poll(() => harness.results.some(r => r.answer), { timeout: 10000 }).toBe(true);
  // A second Session on the same Agent must reuse this peer, not the first route.
  const shared = await page.evaluate(async () => {
    const { directFiles } = await import('/components/files/direct.js');
    const { createRouteBoundWorkbenchStore } = await import('/utils/workbench-route.js');
    const route = sessionId => createRouteBoundWorkbenchStore(window.harness.store, {
      agentId: 'agent-b', sessionId, runtimeProvider: 'yeaft', workDir: '/other',
    });
    const first = await directFiles(route('session-y'));
    return !!first && first === await directFiles(route('session-z'));
  });
  expect(shared).toBe(true);
  const size = process.env.LARGE_UPLOAD_TEST ? 200 * 1048576 : 4194311;
  await page.locator('.file-col-tree').evaluate((el, size) => {
    const dataTransfer = new DataTransfer();
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = i % 251;
    dataTransfer.items.add(new File([bytes], 'direct.bin'));
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }, size);
  await expect.poll(() => harness.results.some(r => r.written === 4194304), { timeout: 15000 }).toBe(true);
  await page.evaluate(() => window.harness.unmountFiles());
  await page.evaluate(() => window.harness.mountFiles());
  await expect.poll(() => harness.results.some(r => r.written === size), { timeout: 60000 }).toBe(true);
  const bytes = await readFile(join(harness.workDir, 'direct.bin'));
  expect(bytes.length).toBe(size);
  expect(bytes.every((v, i) => v === i % 251)).toBe(true);
  const item = page.locator('.tree-name').filter({ hasText: /^direct\.bin$/ });
  await item.click({ button: 'right' });
  const download = page.waitForEvent('download', { timeout: 60000 });
  await page.locator('.ctx-menu').getByText(/download/i).click();
  const result = await download;
  expect((await readFile(await result.path())).equals(bytes)).toBe(true);
  expect(harness.requests.filter(r => r.action === 'offer')).toHaveLength(1);
  expect(harness.requests.filter(r => r.action === 'get')).toHaveLength(Math.ceil(size / 4194304));
  expect(harness.requests.filter(r => r.type === 'upload_to_dir')).toHaveLength(0);
});
