# WebSocket Protocol

Yeaft's server / agent / web client talk over **WebSocket**. Every message is a JSON envelope, with **`type`** identifying the message kind. This chapter lists the **core wire types**, **envelope shapes**, and **bidirectional flows**.

> Audience: developers writing **server handlers / agent drivers / frontend stores**.

## Design Principles

1. **Type is a protocol name, not a brand name** — `claude_output` is the Claude stream-json envelope shape; **all** providers (including Copilot and the Yeaft engine) translate into it. The frontend doesn't need to know what's downstream
2. **Flat envelope** — top-level `type` + routing fields (`conversationId` / `sessionId` / `agentId`); the rest of the payload lives in `data` or named fields
3. **Server is a dumb relay** — Server doesn't parse message content, only routes by `agentId` / `userId`
4. **Wire-level backward compat** — old field names (`yeaft_*`, `unify_*`) are kept as aliases; no batch-renaming for cosmetic reasons

## Generic Envelope

```js
{
  type: 'claude_output' | 'yeaft_output' | 'send_message' | ...,
  conversationId?: string,       // which chat session
  agentId?: string,              // which agent (for server routing)
  sessionId?: string,            // provider-specific session id
  // ... type-specific fields
}
```

## Three Directions

```
┌─────────┐                  ┌──────────┐                  ┌──────────┐
│  Web    │  ◄── server ──►  │  Server  │  ◄── agent ──►   │  Agent   │
│ Client  │     forward      │  (relay) │     forward      │ (driver) │
└─────────┘                  └──────────┘                  └──────────┘
   ▲                                                            ▲
   │                                                            │
   └──── user input / render output ─────────────── provider impl ─┘
```

## Core Wire Types

### Client → Agent (user input)

| Type | Fields | Meaning |
| --- | --- | --- |
| `send_message` | `conversationId, text, attachments?` | User sends a message in Chat mode |
| `yeaft_session_send` | `sessionId, text, mentions?, attachments?` | Send to Yeaft Code Agent Session (with @mention) |
| `cancel_execution` | `conversationId` | Abort current turn |
| `ask_user_answer` | `requestId, answer` | User responds to an ask-user prompt |
| `create_conversation` | `provider, workDir, options?` | Start a new session |
| `resume_conversation` | `conversationId, sessionId` | Resume historical session |
| `delete_conversation` | `conversationId` | Delete session |
| `list_history_sessions` | `provider, workDir` | List resumable historical sessions |
| `list_folders` | `provider` | List working dirs that have sessions |

### Agent → Client (output)

| Type | Fields | Meaning |
| --- | --- | --- |
| `claude_output` | `conversationId, data` | **Shared output envelope** for all providers (see below) |
| `yeaft_output` | `conversationId, data` | Yeaft engine output (same shape as `claude_output`, separate type for per-VP routing) |
| `session_ready` | `conversationId, sessionId, ...` | Session started |
| `agent_status` | `state, ...` | Agent heartbeat |
| `ask_user_question` | `requestId, prompt, choices?` | Tool requests user input |
| `llm_config` / `mcp_servers_list` / `yeaft_settings` | ... | Various settings query responses |

### claude_output `data` field (core)

`data` is shaped like a Claude **stream-json** envelope, regardless of whether upstream is Claude / Copilot / Yeaft:

```js
// Assistant message (with text / thinking / tool_use blocks)
{
  type: 'assistant',
  message: {
    role: 'assistant',
    content: [
      { type: 'text', text: '...' },
      { type: 'thinking', thinking: '...', signature: '...' },
      { type: 'tool_use', id: 'tool_xxx', name: 'bash', input: {...} },
    ],
  },
}

// User message (with tool_result echo)
{
  type: 'user',
  message: {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'tool_xxx', content: '...' },
    ],
  },
}

// Turn end
{
  type: 'result',
  subtype: 'success' | 'error_max_turns' | 'error_during_execution',
  session_id: '...',
  is_error: false,
  duration_ms: 1234,
  total_cost_usd: 0.012,
  usage: { input_tokens, output_tokens, ... },
}

// System event
{
  type: 'system',
  subtype: 'init' | 'compact' | 'error' | ...,
  ...
}
```

**Key**: because the envelope shape is unified, the frontend `MessageList` / `AssistantTurn` / `ToolLine` pipeline **needs no branching**.

## Provider Translation Examples

### Claude Code → claude_output
Claude CLI emits stream-json natively; the driver forwards almost verbatim:
```js
// Each JSON line on stdout
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"hi"}]}}
// Wrap in envelope
sendToServer({ type: 'claude_output', conversationId, data: parsedLine });
```

### Copilot → claude_output (ACP translation)
Copilot speaks ACP JSON-RPC; the driver translates:

| ACP event | claude_output `data` |
| --- | --- |
| `session/agent_text { text }` | `{ type: 'assistant', message: { content: [{ type: 'text', text }] } }` |
| `session/agent_thought { text }` | `{ type: 'assistant', message: { content: [{ type: 'thinking', thinking: text }] } }` |
| `session/tool_call { id, name, input }` | `{ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }` |
| `session/tool_result { id, content }` | `{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } }` |
| `session/turn_complete` | `{ type: 'result', subtype: 'success', ... }` |
| `session/request_permission` | dedicated wire type `ask_user_question` (not via claude_output) |

### Yeaft → claude_output (web-bridge translation)
The Yeaft engine emits its own events (`text_delta` / `thinking_delta` / `tool_call` / `usage` / `stop`); `web-bridge.js` translates into stream-json:

| Engine event | claude_output `data` |
| --- | --- |
| `text_delta { text }` | `{ type: 'assistant', message: { content: [{ type: 'text', text }] } }` |
| `thinking_delta { text }` | `{ type: 'assistant', message: { content: [{ type: 'thinking', thinking: text }] } }` |
| `tool_call { id, name, input }` | `{ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }` |
| tool result (after registry executes) | `{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id, content }] } }` |
| `stop { stopReason }` + `usage` | `{ type: 'result', subtype, usage, total_cost_usd }` |

Yeaft uses the `yeaft_output` type (payload same as claude_output `data`); frontend store handles it with `handleYeaftOutput()` → internally routes to `handleClaudeOutput()`. The extra type layer is purely for per-VP / per-Session fan-out.

## yeaft_session_send (Yeaft Code Agent Session send channel)

```js
{
  type: 'yeaft_session_send',
  conversationId: 'yeaft-virtual-xxx',
  sessionId: 'session-abc',
  text: '@alice take a look at this bug',
  mentions: ['alice'],            // parsed @mention VP names
  attachments: [{ name, mime, base64 }],
}
```

Agent flow on receipt:
1. `message-router.js` dispatches to `handleYeaftSessionSend()`
2. `coordinator.ingest({ sessionId, text, mentions, attachments })`
3. Resolve VP set from mentions (no mentions → default VP)
4. `Promise.all(vps.map(runVpTurn))` in parallel
5. Each VP's Engine events translated to `yeaft_output` via `web-bridge` and pushed back
6. Frontend fans out per VP id into per-thread views

Legacy aliases: `yeaft_session_chat` and `unify_group_chat` are accepted for compatibility, and some old payloads still contain `groupId`. New code should send `yeaft_session_send` with `sessionId`. **Do not use `unify_*` or introduce new `group*` names in new code.**

新 Web 会带上 `id`（客户端消息 ID）和 `deliveryReceipt: 1`。支持 `session_send_receipt` 的 Server 会把 Agent 在 VP 接受入队或追加后返回的 `yeaft_session_send_accepted` 只交给发起请求的连接。回执不是执行完成确认。旧 Agent / Server 不发送这个回执，浏览器仍可从同一 Agent、Session 和消息 ID 的执行入队、追加事件或持久历史确认送达。断线、超时且无法确认时，保留消息但不自动重发；历史分页没有找到该 ID 不代表 Agent 没收到。支持 `session_send_retry` 时，用户可显式用同一 ID 和原始 payload 加 `deliveryRetry: 1` 重试。Server 校验归属，Agent 在 Session 的入队序列里核对已有提交，已收则仅补回执。附件引用过期时只允许核对已有提交，不降级为纯文本发送。

新的 Agent 与 Server 协商 `session_turn_pause`。Web 对明确的 `{agentId, sessionId, userTurnId}` 发送 `yeaft_session_pause { paused: boolean }`；Server 校验 Agent 和未归档 Session 的归属，再转发 `session_turn_pause_authorized`。Agent 在 `session_turns.turns` 中上报 `canPause` 和实际 `pauseState`（`pausing` 或 `paused`）；实时更新与历史重连使用同一投影。暂停不写进 transcript，停止或进程退出后无可继续的暂停点。

新 Web 建立连接时带 `inventory=request`，只走认证后的 `get_agents` 清单同步，不再额外接收认证定时器推送的完整快照。旧客户端仍可在原连接上收到定时推送。已认证的旧连接从后台恢复时，用带 `probeId` 的心跳探测；等待 3 秒无匹配响应才换连接，换连接后仍按现有规则补拉当前 Session 历史。

### Session 历史加载

Web 通过 `yeaft_load_history` 拉取最近消息或增量，收到最新页（或最后一段增量）后，如果还不足 10 轮，最多再自动请求一次 `yeaft_load_more_history`。单轮工具记录过长时，首屏可能少于 10 轮；主动上翻仍沿已提交的游标继续。刷新最新消息会取代同一 Agent、同一 Session 正在进行的旧页请求，不取消 Agent 已开始的读取；Web 按请求 ID 丢弃迟到的旧页和错误。已有最新页或增量请求时，重复刷新复用该请求。

排查慢加载时，用同一 `perfTraceId` 对照 Web、Server 和 Agent 的记录。Agent 的 `history.outbound_send` 包含排队到 WebSocket 接受消息的时间；`history.socket_write` 从调用 `ws.send` 计到本机写回调，`bufferedBytes` 是写入前的积压量。两段时间可能重叠，不能简单相加，写回调也不代表对端已经收到。对照 `history.outbound_tick` 和 Server 的 `relay.agent_output_received` 区分本机事件循环延迟、发送积压与中继延迟。

## ask-user Round-Trip

A tool can prompt the user via a dedicated wire:

```
Agent → Web:                                Web → Agent:
{                                           {
  type: 'ask_user_question',                  type: 'ask_user_answer',
  conversationId,                              conversationId,
  requestId: 'q-xxx',                          requestId: 'q-xxx',
  prompt: '...',                               answer: '...',
  choices: ['A', 'B'],         (optional)    }
  multiSelect: false,
}
```

UI pops a modal → user selects → answer sent back → tool resolves → turn continues.

## Conversation Lifecycle

```
1. create_conversation        Web → Agent
   { provider, workDir, options }
                              ↓
2. session_ready              Agent → Web
   { conversationId, sessionId, capabilities, modelInfo }
                              ↓
3. send_message               Web → Agent
   { conversationId, text, attachments? }
                              ↓
4. claude_output × N          Agent → Web
   { conversationId, data: { type: 'assistant'/'user'/'result'/'system', ... } }
                              ↓
5. (turn complete; send_message again)
                              ↓
   delete_conversation        Web → Agent
   { conversationId }
```

## Server's Role

The server is a dumb relay:
- **Doesn't** parse `data` content
- Receives `claude_output` / `yeaft_output` → finds the web client owning that `conversationId` → forwards
- Receives `send_message` etc. → finds the agent pinned to that conversation (`session-pin-router.js`) → forwards
- Only server-side logic: auth (JWT), message buffering (when agent temporarily offline), heartbeat

`server/handlers/agent-output.js` handles agent → web; `server/handlers/client-conversation.js` handles web → agent.

## Session Pin (agent routing)

A user may have multiple agents online. Server uses `session-pin-router.js` to bind each conversation to **the agent that first created it**:
- On `create_conversation` server picks an agent → records `conversationId → agentId` mapping
- All subsequent `send_message`s route to that agent
- If the agent is offline, the conversation is temporarily unusable (user can view history, can't send)

## Heartbeat / Buffering

- **浏览器链路保活**：Server 每 30 秒发送原生 WebSocket `ping`，浏览器的协议栈自动回复 `pong`，不依赖网页的 JavaScript 定时器。连续 90 秒未收到原生 `pong` 才回收连接；Server 事件循环明显延迟时最多多等一个心跳周期。手机休眠或切网仍可能断开，不能靠心跳保证后台常连。
- **浏览器恢复**：前台网页用应用层 `ping { probeId }` / `pong { probeId }` 检查端到端链路。后台暂停探测；回前台、从页面缓存恢复或重新联网时，先验证旧连接（等 10 秒），不通则重连。旧 Server 不回传 `probeId`，恢复时直接换连接，以免把缓存的旧响应误当成新响应。断开时可继续编辑草稿；用户消息不自动重发，重连后按既有 Session 历史同步补齐。
- **Agent 链路**：独立于浏览器链路，Server 和 Agent 分别检测连接存活。Agent 短暂离线时，已有的消息缓冲与回放规则不变。

## Debugging

### Inspect raw wire
Browser DevTools → Network → WS → select WebSocket connection → Messages tab to see every envelope.

Agent side: set `"debug": true` in the selected Agent instance's resolved `config.json` to verbose-log Yeaft engine events to the Agent stdout. Connection-level WebSocket traffic is logged by the Agent's connection layer regardless.

### Inspect envelope translation
The Web Debug panel for each turn has a "raw envelope log" — including provider's original events before translation + translated envelopes.

## Key Files

- `agent/connection/message-router.js` — agent inbound dispatcher
- `agent/connection/buffer.js` — `sendToServer()` outbound buffer
- `server/handlers/agent-output.js` — server-side agent → web dispatcher
- `server/handlers/client-conversation.js` — server-side web → agent dispatcher
- `agent/yeaft/web-bridge.js` — Yeaft engine events → claude_output translator
- `agent/providers/copilot.js` — Copilot ACP events → claude_output translator

> Wire compatibility: every type name above is in widespread production use — renaming one = breaking all old agents / old web clients. New types are fine, but **deletion / renaming requires a deprecation cycle** (dual-emit, grace migration, then sunset).
