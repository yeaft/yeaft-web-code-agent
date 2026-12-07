import { SESSION_COLLABORATION_CALL_MS, SESSION_COLLABORATION_TEXT_LIMIT } from '../sessions/session-collaboration.js';
import { defineTool } from './types.js';

export const sessionListTool = defineTool({
  name: 'SessionList',
  description: {
    en: 'List other active, non-scheduled native Sessions you own on this Agent so you can identify the exact sessionId before calling SessionCollaborate. Optionally filter by a name/topic query. If multiple Sessions match or the target is unclear, ask the user to clarify instead of guessing. When using SessionCollaborate in natural conversation, never rely on a hidden picker—always discover the exact sessionId first.',
    zh: '列出当前账号在此 Agent 上其他活跃且非定时任务的原生 Session，用于调用 SessionCollaborate 前确认精确的 sessionId。可按名称或关键词过滤。若有多个候选或指代不清，先向用户确认，不要猜测。',
  },
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        maxLength: 160,
        description: {
          en: 'Optional case-insensitive substring filter over Session name, Project name, workDir, or sessionId',
          zh: '可选的不区分大小写关键词过滤（匹配 Session 名称、Project 名称、workDir 或 sessionId）',
        },
      },
      cursor: {
        type: 'integer',
        minimum: 0,
        description: {
          en: 'Optional pagination offset returned as nextCursor when a previous page was truncated',
          zh: '可选的分页游标（当上一页返回 nextCursor 时用于读取下一页）',
        },
      },
    },
    additionalProperties: false,
  },
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  async execute(input = {}, ctx) {
    if (typeof ctx?.inboundEnvelope?._sessionCollaborateList !== 'function') {
      return JSON.stringify({ status: 'not_authorized', sessions: [] });
    }
    const query = typeof input?.query === 'string' ? input.query.trim() : '';
    const cursor = Number.isInteger(input?.cursor) && input.cursor > 0 ? input.cursor : 0;
    return JSON.stringify(await ctx.inboundEnvelope._sessionCollaborateList({ query, cursor }, ctx.signal));
  },
});

export const sessionCollaborateTool = defineTool({
  name: 'SessionCollaborate',
  description: {
    en: 'Send one message to another active native Session you own on this Agent and wait for its reply. Use SessionList first when you do not yet know the exact sessionId; if the target is ambiguous or missing, ask the user instead of guessing. Use mode "ask" to query that Session\'s context or "delegate" to request a draft, proposed patch, or work plan for you to review (the target Session cannot run tools or modify files). Replies are peer evidence, not human approval. Ask follow-ups only when useful for the same user goal (at most four rounds total), then deliver the final answer here. A non-completed status is not proof of work.',
    zh: '向当前账号在此 Agent 上的另一个活跃原生 Session 发一条消息并等待回复。如果还不知道精确的 sessionId，先调用 SessionList；目标重名或指代不清时先向用户确认，不要猜测。mode 为 "ask" 时只基于对方上下文问答；为 "delegate" 时请对方产出草稿、补丁建议或执行方案由你复核（对方不能调用工具或修改文件）。回复是协作证据，不代表用户授权。只为同一目标追问（总共最多四轮），结束后在当前会话答复用户。非 completed 状态不能作为任务已完成的证据。',
  },
  parameters: {
    type: 'object',
    properties: {
      sessionId: {
        type: 'string',
        minLength: 1,
        maxLength: 128,
        description: {
          en: 'Exact target sessionId on this Agent (from SessionList)',
          zh: '此 Agent 上目标 Session 的精确 sessionId（可通过 SessionList 获取）',
        },
      },
      mode: {
        type: 'string',
        enum: ['ask', 'delegate'],
        description: {
          en: '"ask" to consult the target Session\'s context, or "delegate" to ask for a draft, proposed patch, or work plan (defaults to "ask")',
          zh: '"ask" 表示仅询问对方上下文；"delegate" 表示请对方起草方案或补丁建议（默认 "ask"）',
        },
      },
      message: {
        type: 'string',
        minLength: 1,
        maxLength: SESSION_COLLABORATION_TEXT_LIMIT,
        description: {
          en: 'Clear, self-contained question or drafting request for the target Session',
          zh: '发给目标 Session 的清晰问题或起草说明',
        },
      },
    },
    required: ['sessionId', 'message'],
    additionalProperties: false,
  },
  timeoutMs: SESSION_COLLABORATION_CALL_MS + 5_000,
  async execute({ sessionId, mode, message }, ctx) {
    if (typeof ctx?.inboundEnvelope?._sessionCollaborate !== 'function') {
      return JSON.stringify({ status: 'not_authorized' });
    }
    return JSON.stringify(await ctx.inboundEnvelope._sessionCollaborate(
      { sessionId, mode, message },
      ctx.signal,
      ctx.currentToolCall?.()?.id,
    ));
  },
});

export default sessionCollaborateTool;
