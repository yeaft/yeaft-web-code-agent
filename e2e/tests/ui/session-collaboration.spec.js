import { expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, useMockAgent } from '../../fixtures/test-server.js';
import { MockAgent } from '../../fixtures/mock-agent.js';
import ctx from '../../../agent/context.js';
import * as bridge from '../../../agent/yeaft/web-bridge.js';
import { ConversationStore } from '../../../agent/yeaft/conversation/persist.js';
import { closeConversationHistoryIndexes } from '../../../agent/yeaft/conversation/history-index.js';
import { NullTrace } from '../../../agent/yeaft/debug-trace.js';
import { createSessionFromSpec } from '../../../agent/yeaft/sessions/session-crud.js';
import { handleMessage } from '../../../agent/connection/message-router.js';
import { createFullRegistry } from '../../../agent/yeaft/tools/index.js';

// Real browser components, owner authentication, Server relay, and Agent Engine.
// Only model inference and the Agent's service boot are scripted.
test.use({ serverEnv: { SKIP_AUTH: 'false', TOTP_ENABLED: 'false', JWT_SECRET: 'isolated-session-collaboration-browser-test',
  SERVE_DIST: process.env.SERVE_DIST || 'false' } });

test('collaborates twice, attributes the peer in B and restores the replies in A after reload', async ({ page, serverUrl, testServer }, info) => {
  test.setTimeout(60_000);
  const logs = [];
  for (const stream of [testServer.process.stdout, testServer.process.stderr]) {
    stream.on('data', data => { logs.push(data.toString()); });
  }
  page.on('pageerror', error => logs.push(error.message));
  const username = `session_${randomUUID().slice(0, 8)}`, password = randomUUID();
  const post = async (url, data) => (await fetch(`${serverUrl}${url}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  })).json();
  expect(await post('/api/auth/register', { username, password })).toMatchObject({ success: true });
  const { token } = await post('/api/auth/login', { username, password });
  expect(token).toBeTruthy();
  const { agentSecret } = await (await fetch(`${serverUrl}/api/user/agent-secret`, {
    headers: { Authorization: `Bearer ${token}` },
  })).json();
  expect(agentSecret).toBeTruthy();
  const root = await mkdtemp(join(tmpdir(), 'session-collaboration-browser-'));
  const previous = { ...ctx };
  const agent = new MockAgent(serverUrl, 'collaboration browser Agent');
  const send = agent.send.bind(agent);
  agent.send = msg => send(msg.type === 'auth'
    ? { ...msg, secret: agentSecret, capabilities: [...msg.capabilities, 'session_collaboration', 'session_collaboration_natural', 'session_history_outline'] }
    : msg);
  const mainRequest = 'Check the rollout and ask the rollout Session to confirm verification.';
  const answer = 'Both checks passed. The rollout is verified.';
  const reply1 = 'The deployment went through.';
  const reply2 = 'Verification passed on the same release.';
  const actor = name => createSessionFromSpec(root, { name, sceneId: 'general', workDir: root });
  const source = actor('Planning A');
  const target = actor('Rollout B');
  const store = new ConversationStore(root);
  let sourceCalls = 0;
  let targetCalls = 0;
  const adapter = { async *stream(params) {
    const prompt = JSON.stringify(params.messages.at(-1));
    if (prompt.includes('Collaboration round:')) {
      expect(params.tools || []).toEqual([]);
      yield { type: 'text_delta', text: ++targetCalls === 1 ? reply1 : reply2 };
      yield { type: 'stop', stopReason: 'end_turn' };
    } else if (++sourceCalls === 1) {
      yield { type: 'tool_call', name: 'SessionList', id: 'list-rollout', input: { query: 'Rollout' } };
      yield { type: 'stop', stopReason: 'tool_use' };
    } else if (sourceCalls <= 3) {
      const roundIndex = sourceCalls - 1;
      const listToolRow = params.messages.find(row => row.role === 'tool' && row.toolCallId === 'list-rollout');
      const listed = JSON.parse(listToolRow.content);
      expect(listed.status).toBe('ok');
      expect(listed.sessions).toHaveLength(1);
      expect(listed.sessions[0].name).toBe('Rollout B');
      const discoveredId = listed.sessions[0].sessionId;
      yield { type: 'tool_call', name: 'SessionCollaborate', id: `call-${roundIndex}`,
        input: { sessionId: discoveredId, mode: 'ask', message: roundIndex === 1 ? 'Confirm the rollout.' : 'Verify the release checks.' } };
      yield { type: 'stop', stopReason: 'tool_use' };
    } else {
      expect(JSON.stringify(params.messages)).toContain(reply2);
      yield { type: 'text_delta', text: answer };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
  } };
  try {
    await useMockAgent(agent, async () => {
      Object.assign(ctx, { ws: agent.ws, CONFIG: { yeaftDir: root, workDir: root },
        serverCapabilities: new Set(['session_collaboration', 'session_collaboration_natural', 'session_send_receipt', 'session_history_chunk_errors']),
        serverEncryptionRequired: false, outboundSendQueue: [], outboundSendQueueBytes: 0, outboundSendQueueActive: false,
        messageBuffer: [], messageBufferBytes: 0 });
      bridge.__testSetSession({ adapter, conversationStore: store, trace: new NullTrace(), toolRegistry: createFullRegistry(), yeaftDir: root,
        config: { model: 'fixture-model', maxOutputTokens: 1024, projectDocMaxBytes: 0, yeaft: { relatedTurnsLimit: 0 } } });
      bridge.__testHooks.ensureYeaftConversationIdForTest();
      const engineFrames = new Set(['session_collaboration_authorized', 'session_collaboration_checked',
        'session_collaboration_listed', 'yeaft_load_history', 'yeaft_load_history_outline', 'yeaft_load_history_window']);
      const listener = msg => { if (engineFrames.has(msg.type)) void handleMessage(msg); };
      agent._messageHandlers.push(listener);
      agent.send({ type: 'yeaft_output', event: { type: 'session_list_updated', sessions: [source, target] } });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.addInitScript(authToken => {
        localStorage.setItem('locale', 'en');
        localStorage.setItem('authToken', authToken);
      }, token);
      await page.goto(serverUrl);
      const openSession = async sessionId => {
        await page.waitForFunction(id => window.Pinia?.useChatStore?.().sessionCatalog
          .some(row => row.routeRef.sessionId === id), sessionId);
        await page.evaluate(id => {
          const chat = window.Pinia.useChatStore();
          chat.openCatalogSession(chat.sessionCatalog.find(row => row.routeRef.sessionId === id));
          chat.closeSessionSidebar();
        }, sessionId);
      };
      await openSession(source.id);
      await expect(page.locator('.session-collaboration-picker')).toHaveCount(0);
      const composer = page.locator('[data-message-composer]');
      await composer.getByRole('textbox').fill(mainRequest);
      await composer.getByRole('button', { name: 'Send', exact: true }).click();
      await expect.poll(() => agent.messages('session_collaboration_authorized').length).toBe(1);
      await expect.poll(() => [sourceCalls, targetCalls]).toEqual([4, 2]);
      await expect(page.getByText(answer, { exact: true })).toBeVisible();

      await openSession(target.id);
      const attribution = page.getByRole('button', { name: 'From Session: Planning A', exact: true });
      await expect(attribution).toHaveCount(2);
      await expect(page.getByText(reply2, { exact: true })).toBeVisible();
      await attribution.last().click();
      await expect(page.getByText(mainRequest, { exact: true })).toBeVisible();

      await page.reload();
      await openSession(source.id);
      await expect(page.getByText(answer, { exact: true })).toBeVisible();
      const receipt = page.locator('button, [role="button"]').filter({ hasText: 'Rollout B' }).filter({ hasText: 'completed' }).last();
      await receipt.click();
      await expect(page.getByText(reply2, { exact: false }).filter({ visible: true }).last()).toBeVisible();
    });
  } catch (error) {
    const diagnostic = logs.join('').replace(/token=[^&\s]+/g, 'token=[redacted]').slice(-7000);
    await info.attach('relay logs', { body: diagnostic, contentType: 'text/plain' });
    throw error;
  } finally {
    bridge.invalidateYeaftProjectContexts();
    await bridge.__testResetVpState();
    bridge.__testSetSession(null);
    await closeConversationHistoryIndexes();
    Object.assign(ctx, previous);
    await rm(root, { recursive: true, force: true });
  }
});
