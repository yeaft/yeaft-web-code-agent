import { randomUUID } from 'crypto';
import { agents, consumeAgentSettingsRequest, deleteAgentSettingsRequest, registerAgentSettingsRequest, webClients } from '../context.js';
import { forwardToAgent, sendToAgent, sendToWebClient, verifyAgentOwnership } from '../ws-utils.js';

const operations = new Set(['create_conversation', 'resume_conversation']);

export function sendCliConversationStartRejection(client, agentId, operation, details, code) {
  return sendToWebClient(client, {
    type: 'conversation_start_rejected', agentId, operation,
    conversationId: details.conversationId, requestId: details.browserRequestId, code,
  });
}

// Register before forwarding: a rejected start has no conversation row to route by.
export async function forwardCliConversationStart(clientId, client, agentId, browserRequestId, command) {
  const agent = agents.get(agentId);
  if (!Array.isArray(agent?.capabilities) || !agent.capabilities.includes('conversation_start_correlation')) return forwardToAgent(agentId, command);

  const requestId = randomUUID(); // Never trust a browser-supplied ID as the Agent relay token.
  const operation = command.type;
  const details = {
    browserRequestId: typeof browserRequestId === 'string' && browserRequestId.length <= 128 ? browserRequestId : null,
    conversationId: command.conversationId, userId: client.userId, agent,
  };
  if (!registerAgentSettingsRequest({ agentId, operation, requestId, clientId, details })) {
    await sendCliConversationStartRejection(client, agentId, operation, details, 'request_rejected');
    return false;
  }
  try {
    if (await sendToAgent(agent, { ...command, requestId }, { shouldSend: () => agents.get(agentId) === agent })) return true;
  } catch (error) {
    console.warn(`[CLI] Failed to forward ${operation}: ${error.message}`);
  }
  if (deleteAgentSettingsRequest({ agentId, requestId, clientId })) {
    await sendCliConversationStartRejection(client, agentId, operation, details, 'agent_unavailable');
  }
  return false;
}

export function consumeCliConversationStart(agentId, agent, msg, operation) {
  if (!operations.has(operation) || typeof msg.requestId !== 'string' || !msg.requestId) return null;
  return consumeAgentSettingsRequest({
    agentId, operation, requestId: msg.requestId,
    matches: ({ details }) => details?.agent === agent && details.conversationId === msg.conversationId,
  });
}

export async function handleCliConversationStartRejection(agentId, agent, msg) {
  if (msg.code !== 'agent_busy') return;
  const pending = consumeCliConversationStart(agentId, agent, msg, msg.operation);
  if (!pending) return;
  const client = webClients.get(pending.clientId);
  if (!client?.authenticated || client.userId !== pending.details.userId
    || !verifyAgentOwnership(agentId, client.userId, client.role)) return;
  await sendCliConversationStartRejection(client, agentId, pending.operation, pending.details, 'agent_busy');
}
