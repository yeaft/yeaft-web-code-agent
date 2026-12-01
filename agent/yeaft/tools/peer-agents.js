/**
 * agent/yeaft/tools/peer-agents.js — Built-in tools for Agent-to-Agent
 * encrypted collaboration and remote shell execution.
 *
 * Tools:
 *   - PeerAgentList   : Discover online same-owner Yeaft Agents
 *   - PeerAgentAsk    : Converse/collaborate with a peer Agent in a dedicated Peer Session
 *   - PeerAgentExec   : Run a remote shell command directly on a peer Agent (E2E encrypted)
 *   - PeerSendMessage : Send an intermediate message back to the calling peer Agent
 */

import { defineTool } from './types.js';
import agentCtx from '../../context.js';

function getPeerService(toolCtx) {
  const service = toolCtx?.peerService || agentCtx?.peerService || null;
  if (!service) {
    throw new Error('Peer Agent collaboration is unavailable in this runtime (Agent is not connected to a Yeaft Server).');
  }
  return service;
}

export const peerAgentListTool = defineTool({
  name: 'PeerAgentList',
  description: {
    en: `List other online Yeaft Agents belonging to the same user account.

Returns each peer Agent's agentId, name, instanceId, platform, workDir, status,
and whether end-to-end encryption is ready. Use this before calling PeerAgentAsk
or PeerAgentExec when you do not yet know the exact target Agent name or ID.`,
    zh: `列出当前账号下其他在线的 Yeaft Agent。

返回每个对端 Agent 的 agentId、name、instanceId、platform、workDir、status 以及是否已就绪端到端加密。在不知道目标 Agent 名称或 ID 时，先调用此工具发现可用 Agent。`,
  },
  parameters: {
    type: 'object',
    properties: {},
  },
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  async execute(_input, ctx) {
    const service = getPeerService(ctx);
    const peers = await service.listPeers();
    return JSON.stringify({
      count: peers.length,
      peers: peers.map(p => ({
        agentId: p.agentId,
        name: p.name,
        instanceId: p.instanceId,
        platform: p.platform,
        workDir: p.workDir,
        version: p.version,
        status: p.status,
        e2eReady: Boolean(p.peerPublicKey),
      })),
    }, null, 2);
  },
});

export const peerAgentAskTool = defineTool({
  name: 'PeerAgentAsk',
  description: {
    en: `Send an end-to-end encrypted collaboration message to another online Yeaft Agent owned by the same user.

Runs inside a dedicated Peer Session shared between the two Agents so multi-turn
context persists across calls without polluting normal user sessions. The remote
Agent can use its own local tools (read config/files, inspect environment, execute
tasks) and may also send intermediate messages back during the turn.

Use this when you want the remote Agent to reason, gather configuration/data,
or perform multi-step tasks on its machine.`,
    zh: `向当前账号下另一个在线 Yeaft Agent 发送端到端加密的协作对话请求。

交互运行在两个 Agent 专用的 Peer Session 中，支持多轮上下文延续且不污染普通用户会话。对端 Agent 可使用其本地工具读取配置/数据、检查环境或执行任务，并在处理过程中通过 PeerSendMessage 主动回传中间信息。`,
  },
  parameters: {
    type: 'object',
    properties: {
      target: {
        type: 'string',
        description: {
          en: 'Target peer Agent name, instanceId, or agentId (from PeerAgentList)',
          zh: '目标 Agent 的名称、instanceId 或 agentId（可从 PeerAgentList 获取）',
        },
      },
      message: {
        type: 'string',
        description: {
          en: 'The request, question, or task for the remote Agent to handle',
          zh: '要交给远程 Agent 处理的问题、指令或任务',
        },
      },
      peerSessionId: {
        type: 'string',
        description: {
          en: 'Optional dedicated Peer Session ID to reuse or separate contexts (defaults to the pair session)',
          zh: '可选的专用 Peer Session ID，用于复用或隔离不同协作上下文（默认使用双方的默认 Peer Session）',
        },
      },
      cwd: {
        type: 'string',
        description: {
          en: 'Optional working directory on the remote Agent',
          zh: '可选的远程 Agent 工作目录',
        },
      },
      timeout_ms: {
        type: 'number',
        description: {
          en: 'Optional timeout in milliseconds (default 300000)',
          zh: '可选超时时间（毫秒，默认 300000）',
        },
      },
    },
    required: ['target', 'message'],
  },
  timeoutMs: 0,
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  async execute(input, ctx) {
    const service = getPeerService(ctx);
    const result = await service.askPeer({
      target: input.target,
      message: input.message,
      conversationTopic: input.peerSessionId || null,
      cwd: input.cwd || '',
      timeoutMs: input.timeout_ms,
      hopChain: ctx?.peerTurnContext?.hopChain || [],
      signal: ctx?.signal,
    });
    return JSON.stringify(result, null, 2);
  },
});

export const peerAgentExecTool = defineTool({
  name: 'PeerAgentExec',
  description: {
    en: `Execute a shell command directly on another online Yeaft Agent owned by the same user.

Works like local Bash or remote SSH command execution, routed over Yeaft's
end-to-end encrypted Agent-to-Agent channel without requiring SSH ports or keys.
Returns stdout, stderr, exitCode, timedOut, cwd, and platform.`,
    zh: `在当前账号下另一个在线 Yeaft Agent 上直接执行 Shell 命令。

类似本地 Bash 或远程 SSH 命令执行，直接复用 Yeaft 的端到端加密通道，无需配置 SSH 端口或密钥。返回 stdout、stderr、exitCode、timedOut、cwd 和 platform。`,
  },
  parameters: {
    type: 'object',
    properties: {
      target: {
        type: 'string',
        description: {
          en: 'Target peer Agent name, instanceId, or agentId (from PeerAgentList)',
          zh: '目标 Agent 的名称、instanceId 或 agentId（可从 PeerAgentList 获取）',
        },
      },
      command: {
        type: 'string',
        description: {
          en: 'The shell command to execute on the remote Agent',
          zh: '要在远程 Agent 上执行的 Shell 命令',
        },
      },
      cwd: {
        type: 'string',
        description: {
          en: 'Optional working directory on the remote Agent',
          zh: '可选的远程 Agent 工作目录',
        },
      },
      timeout_ms: {
        type: 'number',
        description: {
          en: 'Optional timeout in milliseconds (default 120000, max 600000)',
          zh: '可选超时时间（毫秒，默认 120000，最大 600000）',
        },
      },
    },
    required: ['target', 'command'],
  },
  timeoutMs: 0,
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  async execute(input, ctx) {
    const service = getPeerService(ctx);
    const result = await service.execOnPeer({
      target: input.target,
      command: input.command,
      cwd: input.cwd || '',
      timeoutMs: input.timeout_ms,
      hopChain: ctx?.peerTurnContext?.hopChain || [],
      signal: ctx?.signal,
    });
    return JSON.stringify(result, null, 2);
  },
});

export const peerSendMessageTool = defineTool({
  name: 'PeerSendMessage',
  description: {
    en: `Send an encrypted message back to the calling peer Agent (or another peer Agent) inside a Peer Session.

When handling an incoming PeerAgentAsk request, you can call this tool to send
intermediate updates, extracted data, or follow-up notes to the initiator before
finishing your final reply.`,
    zh: `在 Peer Session 中向发起调用的对端 Agent（或指定对端 Agent）发送端到端加密消息。

当本机正在处理来自另一个 Agent 的协作请求时，可使用此工具在最终回复之前主动向发起者回传中间进度、数据片段或补充信息。`,
  },
  parameters: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description: {
          en: 'Message text to send to the peer Agent',
          zh: '要发送给对端 Agent 的消息内容',
        },
      },
      target: {
        type: 'string',
        description: {
          en: 'Optional target peer Agent (defaults to the active calling peer in the current Peer Session)',
          zh: '可选的目标对端 Agent（默认发回当前 Peer Session 的发起者）',
        },
      },
      kind: {
        type: 'string',
        enum: ['info', 'progress', 'question', 'data'],
        description: {
          en: 'Optional semantic kind of the message (default: info)',
          zh: '可选消息类型（默认 info）',
        },
      },
    },
    required: ['text'],
  },
  isConcurrencySafe: () => true,
  isReadOnly: () => false,
  async execute(input, ctx) {
    const peerTurn = ctx?.peerTurnContext || null;
    if (!input.target && typeof peerTurn?.sendMessage === 'function') {
      const res = await peerTurn.sendMessage(input.text, input.kind || 'info');
      return JSON.stringify(res, null, 2);
    }
    const target = input.target || peerTurn?.peerAgentId;
    if (!target) {
      throw new Error('target is required when not inside an active Peer Session turn.');
    }
    const isSameOriginPeer = Boolean(peerTurn?.peerAgentId && target === peerTurn.peerAgentId);
    const service = getPeerService(ctx);
    const res = await service.sendPeerMessage({
      target,
      conversationTopic: isSameOriginPeer ? (peerTurn?.conversationTopic || null) : null,
      requestId: isSameOriginPeer ? (peerTurn?.requestId || null) : null,
      text: input.text,
      kind: input.kind || 'info',
    });
    return JSON.stringify(res, null, 2);
  },
});

export const peerAgentTools = [
  peerAgentListTool,
  peerAgentAskTool,
  peerAgentExecTool,
  peerSendMessageTool,
];
