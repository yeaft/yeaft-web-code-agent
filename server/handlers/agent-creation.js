import { CONFIG } from '../config.js';
import { agents } from '../context.js';
import { resolveAuthoritativeClientRole } from '../auth/client-session.js';
import { handleCreationMediaChunk } from '../creation-media-relay.js';
import { forwardAgentEvent } from '../ws-utils.js';
import { deliverCreationResponse, hasClientRelayId } from './client-creation.js';

const PRIVATE_AI_EVENT_TYPES = new Set([
  'inline_edit_delta', 'inline_edit_complete',
  'review_lens_complete', 'review_complete',
  'reading_qa_delta', 'reading_qa_tool', 'reading_qa_complete',
]);

export async function handleAgentCreation(agentId, agent, msg) {
  switch (msg?.type) {
    case 'creation_response':
      return deliverCreationResponse(agentId, agent, msg);
    case 'creation_event':
      if (agents.get(agentId) === agent && agent.capabilities?.includes('creations')) {
        const { ownerId, targetClientId, event } = msg;
        const isDocVersionEvent = event?.type === 'doc_version_delta' || event?.type === 'doc_versions_changed';
        const writingEvent = (event?.type === 'inline_edit_delta' || event?.type === 'inline_edit_complete') && event.mode != null;
        if (isDocVersionEvent && !agent.capabilities?.includes('creation_doc_versions')) {
          return true;
        }
        const legacyDocDelta = event?.type === 'doc_version_delta' && !agent.capabilities?.includes('creation_doc_versions_enhanced');
        const targeted = PRIVATE_AI_EVENT_TYPES.has(event?.type) || legacyDocDelta || targetClientId != null;
        if (targeted && (typeof targetClientId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(targetClientId))) return true;
        await forwardAgentEvent(agentId, { type: 'creation_event', agentId, event },
          client => {
            if (agents.get(agentId) !== agent) return false;
            if (!CONFIG.skipAuth && !(typeof ownerId === 'string' && ownerId.length > 0 && client.userId === ownerId)) return false;
            if ((isDocVersionEvent || writingEvent) && !CONFIG.skipAuth) {
              const role = resolveAuthoritativeClientRole(client, { skipAuth: CONFIG.skipAuth, strict: true });
              if (role !== 'admin' && role !== 'pro') return false;
            }
            if (targeted && !hasClientRelayId(client, targetClientId)) return false;
            return true;
          });
      }
      return true;
    case 'creation_media_chunk':
      return handleCreationMediaChunk(agentId, agent, msg);
    default:
      return false;
  }
}
