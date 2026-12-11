# 配置文件参考

本章是 Agent instance Yeaft `config.json` 与 Agent/Server 环境变量的**全字段**参考。Default instance 使用 `~/.yeaft/config.json`；named instance 默认使用 `~/.yeaft/instances/<name>/config.json`。日常配怎么填看 [Yeaft 引擎配置](../yeaft-config.md)；本章供查阅。

> 这里记录的 schema 是代码**当前**实际会读的字段（来自 `agent/yeaft/config.js`、`agent/browser-runtime/config.js`、`agent/index.js` 和 `server/config.js`）。代码不消费的字段一律不列；如果你印象中某个字段曾经存在却没出现在这里，几乎可以确定它从来没接进 codepath。

---

## Instance `config.json`

### 顶层

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `providers` | `Provider[]` | — (required) | LLM provider 列表 |
| `primaryModel` | `string` | — (required) | 主 model 引用 `<provider>/<model-id>` |
| `fastModel` | `string` | `primaryModel` | 用于当前仍启用的 compact、分类等内部任务的轻量 model |
| `decisionModel` | `string` | `fastModel` → `primaryModel` | 专用于系统内置决策场景（运行中/近期会话路由、新建会话目录与场景选择、并发线程归并）的低延迟 model |
| `fallbackModel` | `string` | `null` | 主 model 出现可重试错误时换用的 model |
| `language` | `'en' \| 'zh'` | `'en'` | System prompt 语言 |
| `debug` | `boolean` | `false` | 把 LLM raw req/resp + 引擎事件 verbose-log 到 stdout |
| `maxContextTokens` | `number` | model 注册表 → `200000` | 单 turn 注入的最大 token，超过触发 compact |
| `maxOutputTokens` | `number` | model 注册表 → `16384` | 单次调用的输出 token 上限 |
| `messageTokenBudget` | `number` | `32768` | compact 时单条 message 的渲染上限 |
| `maxContinueTurns` | `number` | `3` | `max_tokens` 后自动续写的最多次数 |
| `projectDocMaxBytes` | `number` | `32768` | CLAUDE.md / AGENTS.md 注入上限字节数（0 = 关闭） |
| `yeaft` | `YeaftSection` | 见下 | 引擎运行时上限 / feature flag |
| `browserRuntime` | `BrowserRuntimeSection` | 见下 | Agent instance 的 Browser Runtime 开关、可执行文件与资源上限 |
| `mcpServers` | `MCPServer[]` | `[]` | MCP server 配置（缺省时回落到 `~/.yeaft/mcp.json`） |

### Provider 对象

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | :---: | --- |
| `name` | `string` | ✓ | provider 唯一名；`<provider>/<model-id>` 里引用它 |
| `baseUrl` | `string` | ✓ | API 根 URL（不带 `/v1/...` 尾） |
| `apiKey` | `string` | △ | 静态 key（和 `credentialProvider` 二选一） |
| `credentialProvider` | `string` | △ | 动态凭证名（当前仅支持 `github-copilot`） |
| `protocol` | `'anthropic' \| 'openai-responses' \| 'openai-chat-completions' \| 'gemini'` | — | provider 级 wire 协议；per-model 覆盖优先 |
| `models` | `(string \| ModelEntry)[]` | ✓ | 该 provider 服务的 model |
| `credentialScopeId` | `string` | — | 原生 reasoning 回传与缓存的稳定、非敏感账号归属；动态凭据/自定义 endpoint 必填，官方静态 key 路径默认使用 key 指纹。换账号时更换；仅轮换 token 时保持 |
| `capabilities` | `object` | — | `nativeReasoningState`、`promptCaching`、`parallelToolCalls`、`eagerInputStreaming` 布尔开关；`translation: true` 强制关闭这些能力。模型级覆盖优先 |
| `streamIdleTimeoutMs` | `number` | — | provider 的流读取静默预算（0–900000ms）；绝对覆盖全局策略，模型级覆盖优先。Managed Copilot 保存时也保留 timeout 和 capability 覆盖 |

> 当前支持的协议：`anthropic`、`openai-responses`、`openai-chat-completions`、`gemini`。旧别名 `chat-completions` / `openai` 会自动规范化为 `openai-chat-completions`。

### Model entry（字符串简写也可）

model 项可以是裸字符串（`"gpt-5"`），也可以是对象：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | :---: | --- |
| `id` | `string` | ✓ | vendor 端识别的 model id |
| `protocol` | `'anthropic' \| 'openai-responses' \| 'openai-chat-completions' \| 'gemini'` | — | 覆盖 provider 协议 |
| `contextWindow` | `number` | — | 覆盖该 model 的注册表默认 |
| `maxOutput` | `number` | — | 覆盖该 model 的注册表输出默认 |
| `capabilities` | `object` | — | 逐字段覆盖 provider 的协议能力开关 |
| `streamIdleTimeoutMs` | `number` | — | 当前请求的流读取静默预算（0–900000ms）；绝对覆盖 provider 和全局策略，包括显式 `0` |

#### 流静默与长工具参数

全局 `llmRetry` 策略用于 Anthropic Messages、Gemini、OpenAI Responses 和 OpenAI Chat Completions：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `llmRetry.maxRequestRetryTimeMs` | `180000` | 单次模型请求等待响应头的超时预算（每次重试和切换模型都会重新计时）；`0` 关闭此响应头等待超时 |
| `llmRetry.streamIdleTimeoutMs` | `300000` | 普通请求每个 chunk 之间的静默预算（5 分钟；每次收到 chunk 重新计时，不是整次请求总时限）；`0` 在所有 effort 下关闭全局传输层 guard |
| `llmRetry.highEffortStreamIdleTimeoutMs` | `600000` | 最终 wire effort 为 `high`、`xhigh`、`max` 或 `ultra` 时的静默预算（10 分钟）；除非显式设为 `0`，否则不会低于 `streamIdleTimeoutMs` |

响应头等待超时按单次请求计算，不会中断正常返回的响应体、工具执行或整轮对话。每次重试和切换模型都会重新计时。只有空白或服务商图片分隔标记的回复不算作有效答复。

启用的流静默预算最多 900000ms（15 分钟）。每次收到 chunk 都重新计时，不是整次请求的总时限。超时重试临时降低 effort（例如 `xhigh` → `medium`）时，会保留上一次尝试的静默预算作为下限，不会在重试中缩减静默超时（当前步成功、触发上下文滚动或切换模型后恢复默认策略）。旧配置显式指定 `streamIdleTimeoutMs` 时，该值用于所有 effort，除非同时提供高 effort 预算。模型/provider 的绝对覆盖优先于全局配置（包括全局 `0`），且不会改变其他模型共用的缓存 adapter。独立的 Session watchdog 按最终请求 effort 调整，并比启用的传输层预算至少多留 30 秒处理超时。关闭传输层 guard 不会关闭 Session watchdog 或用户取消能力；原有有限重试次数仍有效。

官方 Anthropic 请求会对自定义工具发送 `eager_input_streaming: true`，启用[细粒度工具流](https://platform.claude.com/docs/en/agents-and-tools/tool-use/fine-grained-tool-streaming)，无需 beta header。未知代理默认**不发送**该字段；确认代理支持后，才可在 provider/model 设置 `capabilities.eagerInputStreaming: true`。设为 `false` 可退出；`translation: true` 始终关闭该能力。此选项不影响 OpenAI Responses。

工具参数只累积，不会在完整 Anthropic message 结束前执行。无效 JSON、非对象输入、未关闭的 block、提前 EOF 或 `max_tokens` 工具响应会使整批失败；已完成的同批其他工具也不会执行或按完整调用持久化。合法的无参数工具仍可使用 `{}`。取消、有限重试和 fallback 保持有效，不会把截断参数修补成可执行输入。

OpenAI Responses 在未收到 `response.completed` / `response.incomplete` 等原生结束事件前提前 EOF，且尚未交付任何工具调用时，按传输错误使用 `llmRetry` 的有限退避重试。截断的工具参数整批丢弃，不修补、不执行；已有可见文本按 continuation 续写。重试期间可取消；耗尽后沿用既有 fallback（如配置）或以错误结束，不会无限重试。

即使已经收到 HTTP 200，OpenAI Responses 流里的 `response.failed` 也会立即结束该次尝试，不必等连接关闭。

可恢复的模型请求失败按 `llmRetry` 有限重试：默认在首次请求之外最多重试 3 次，从 1 秒开始退避，`maxRetries: 0` 可关闭。范围包括服务错误、过载和限流；不涉及内容政策拒绝的 `response.failed`；以及回复本身不可用的情况：未知或缺失的结束原因（如 Gemini 的 `OTHER`）、空回复、格式错误或被截断的工具调用（如 Gemini 的 `MALFORMED_FUNCTION_CALL`）。不可用回复里的工具调用一律不执行；重试时追加一句只给模型看的提示，要求给出答案或带完整参数的调用。这句提示不算用户消息，加在历史末尾，后续重试不重复追加。对可重试的错误，优先使用有效的 `Retry-After`，最长不超过 `llmRetry.maxDelayMs`；限流还可以使用明确的「多久后再试」提示。已显示的文本从断点续写，已完成的本地工具只传回结果，不重新执行。重试用完后，配置了备用模型就换它接着做；否则报错，并写明服务商给出的原始原因和重试次数。

模型明确拒答或服务商因内容政策拦截时，本轮立即结束，不会自动重试、切换备用模型或生成重试点。已完成的工具结果仍保留在会话里。

以下情况不会原样重发：服务商可能已经执行过自己的工具时的失败——带 OpenAI 托管工具的请求在 HTTP 2xx 之后的任何失败，或者 Anthropic 已经开始 server / MCP 工具块之后的失败——重发可能让这些工具再执行一遍；已经交付工具调用的回复；确定的 HTTP 400 请求参数或 schema 拒绝（如 `INVALID_ARGUMENT`），原样重发结果不变（如果配置了 `fallbackModel`，仍可切到备用模型）；上下文窗口、请求体或图片超限，原样重发必然再次失败，这类改走已有的缩小请求或上下文恢复。临时的 HTTP 403 沿用自己更慢的重试节奏（`forbiddenRetryDelaysMs`）。在 Work Center 里，已经发出的请求能否重发由 Work Center 自己决定；它拒绝重发时，Action 报告服务商的原始错误。

#### Reasoning 连续性与缓存

官方 `https://api.openai.com/v1` 和 `https://api.anthropic.com` 默认启用协议能力；未知代理默认关闭。仅在确认代理和上游完整支持后设置 `capabilities`，不要根据模型名称推断能力。Messages 转 Chat Completions 不等于原生 Anthropic 透传。

```json
{
  "name": "verified-proxy",
  "baseUrl": "https://proxy.example/v1",
  "protocol": "openai-responses",
  "credentialScopeId": "account-a",
  "capabilities": {
    "nativeReasoningState": true,
    "promptCaching": true,
    "parallelToolCalls": true
  },
  "models": ["gpt-5"]
}
```

这是能力配置片段；凭据沿用已有 `apiKey` 或 `credentialProvider`。不会自动探测或修改在线配置。Responses 使用 `store: false`、加密 reasoning 原生 output 回传和隔离到实例/Session/VP/thread 的稳定 cache key。Anthropic 保留 thinking/signature/redacted block 顺序，并在 system、tools、最近 user/tool result 设置最多三个 ephemeral 缓存断点；不对 thinking block 设置缓存。

私有状态随实例 transcript 保存，不进入普通消息、搜索、跨 VP 或子 Agent 的上下文投影。原生 Anthropic 签名工具回合在模型、账号、归属或消息投影不一致时终止，不能通过丢弃签名静默继续。官方 endpoint 使用静态 API key 时，缺失的 `credentialScopeId` 默认使用完整密码学 key 指纹（不保存 key 本身），重启保持一致，换 key 后失效。动态凭据与自定义 endpoint 仍需显式 scope；缺失时不会发送缓存或保存无归属的 reasoning。旧 `thinkingBlocks` 可以读取，但不再直接回传；含旧签名的工具历史会提示开启新上下文。原生 signed thinking 工具响应缺少能力/归属配置时也会明确终止，需先配置已验证的直通路径。原始请求/响应调试数据是单独的数据层，仍应视为敏感数据。

调试原始请求/响应按 loop 独立保存，不挂入普通 assistant 历史或下一轮消息快照。活跃调试 trace 在成功写入后释放旧 loop/tool 的大正文，只保留最新请求快照、轻量索引和未写成功的数据；详情按需从文件恢复。这个内存优化不截断原始调试数据，也不会清理既有历史文件。

发送缓存字段只表示请求了缓存；以 provider 返回的 cache usage 判断命中。缓存通常减少计费输入和延迟，不减少 HTTP 请求数。`reasoningTokens` 仅在上游提供时记录，是 output tokens 的子集，不重复计入总量。

子 Agent 使用生成 SpawnAgent/PromptAgent 工具调用的父请求实际 effort 快照，最高 `medium`（不因移除 `high` 放宽到 `xhigh`）；未知父默认保守 `medium`，不同模型选择不高于上限的支持档位，无法表示时显式报错。`/max`、配置 boost、`extraBody` 和关闭 thinking feature flag 均不能绕过最终 payload 上限。

安全只读工具按共享段并发，不再统一限制为四个；写入、未知工具及控制工具保持独占 barrier。读取路径时提前补载对应项目规则，但同一模型响应里的写入仍不能使用尚未进入模型上下文的规则 scope。`projectDocMaxBytes: 0` 仍禁用规则加载。

其他字段会被静默忽略。模型显示名等 UI 元数据来自打包好的 `models.js` / `models-dev.js`，不走用户 config。

### `yeaft` 段（引擎运行时上限）

```json
"yeaft": {
  "maxConcurrentThreads": 6,
  "autoArchiveIdleDays":  30,
  "recentTurnsLimit":     10,
  "relatedTurnsLimit":    5,
  "multiVp": { "enabled": true }
}
```

| 字段 | 类型 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- | --- |
| `maxConcurrentThreads` | `number` | `6` | `1–50` | ThreadEngineRegistry 并发上限；含常驻的 `main` thread |
| `autoArchiveIdleDays` | `number` | `30` | `1–3650` | thread 自动归档的空闲天数 |
| `recentTurnsLimit` | `number` | `10` | `1–500` | 保留冷启回放配置兼容；provider 默认争取最近 10 turn，预算不足时从最旧端缩减并尽量保护 3 turn。连 3 个完整 turn 也装不下时，取消相关召回，只压缩这 3 个 turn 的临时 provider 副本，并将工具回放收窄到最新 1 turn |
| `relatedTurnsLimit` | `number` | `5` | `0–5` | 当前 Session 自动相关召回上限；只选明显相关的完整问答，实际可为 0–5 个 turn。0 关闭召回；旧值 8/10 读取时收敛到 5 |
| `multiVp.enabled` | `boolean` | `false` | — | 为兼容保留的 legacy feature flag；当前 Session UI 不把它作为 mode gate |


数值超范围会被**钳制**到合法范围（而不是悄悄回落默认），所以手写一个 `maxConcurrentThreads: 100` 会被读成 `50`，不是默认的 `6`。

### `browserRuntime` 段

交互式设置优先使用 **Workbench → 浏览器**；无人值守设置使用 `yeaft-agent browser ... --name <instance>`。也可以手改 JSON，但这不会刷新已经运行的 Agent 进程。

```json
"browserRuntime": {
  "enabled": false,
  "executablePath": null,
  "cacheDir": null,
  "headless": true,
  "maxSessions": 2,
  "maxPeersPerSession": 2,
  "maxWidth": 1920,
  "maxHeight": 1080,
  "maxFps": 30,
  "maxBitrate": 4000000,
  "noViewerIdleMs": 120000,
  "interactiveIdleMs": 2100000,
  "startupProbeTimeoutMs": 20000
}
```

| 字段 | 默认 | 范围 / 行为 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `false` | 只有字面量 `true` 才启用 | 为当前 Agent instance 启用启动探测 |
| `executablePath` | `null` | 必须是兼容的固定 Chrome build | 显式 Chrome for Testing 路径；`null` 使用 managed install |
| `cacheDir` | `null` | runtime 默认：`<yeaftDir>/managed-browser` | managed Chrome cache 根目录 |
| `headless` | `true` | boolean | 以 headless 方式运行探测和 Browser Session |
| `maxSessions` | `2` | `1–4` | Browser Session 并发数 |
| `maxPeersPerSession` | `2` | `1–4` | 每个 Browser Session 的 viewer 并发数 |
| `maxWidth` / `maxHeight` | `1920` / `1080` | `320–3840` / `240–2160` | capture viewport 上限 |
| `maxFps` | `30` | `1–60` | capture 帧率上限 |
| `maxBitrate` | `4000000` | `100000–8000000` | 视频 bitrate 上限（bit/s） |
| `maxQueuedActionsPerSession` | `128` | `1–256` | 每个 Session 的 action queue 条数上限 |
| `maxQueuedActionsPerProducer` | `32` | `1–64` | 每个 producer 的 action queue 条数上限 |
| `maxActionQueueBytes` | `1048576` | `65536–4194304` | 每个 Session 的 action queue 字节上限 |
| `maxActionRuntimeMs` | `30000` | `1000–120000` | 单次 Browser action deadline |
| `producerCreditBurst` | `16` | `1–64` | producer action rate burst credit |
| `producerCreditRefillPerSecond` | `8` | `1–64` | producer action rate credit 恢复速度 |
| `noViewerIdleMs` | `120000` | `10000–1800000` | 最后一个 viewer detach 后的回收延迟 |
| `interactiveIdleMs` | `2100000` | `60000–28800000` | 交互式 Browser Session 空闲上限 |
| `maxDownloadsBytes` | `536870912` | `0–2147483648` | 每个 Session 的下载字节上限；`0` 禁止下载 |
| `startupProbeTimeoutMs` | `20000` | `5000–60000` | 启动媒体探测总 deadline |

手改的数值会在读取时钳制；UI/API 写入则会拒绝未知或超范围字段。Ready viewer 数据面目前要求 Linux x64 Agent 且 tab-capture probe 成功；仅有 `enabled: true` 不代表 ready。

### `mcpServers`

```json
"mcpServers": [
  { "name": "playwright", "command": "npx", "args": ["-y", "@playwright/mcp-server"] }
]
```

每项至少需要 `name` 和 `command`，缺一个就被静默过滤。如果整个字段缺失，引擎会回落到 `~/.yeaft/mcp.json`（同一形状，但外面包一层 `{ "servers": [...] }`）。

---

## Agent 环境变量 / `.env`

Agent 启动时读环境变量。多数值也可以写在 Agent 的 `config.json`（`fileConfig`）里；两边都有时，env 胜出。

### 连接

| 变量 | `fileConfig` key | 默认 | 说明 |
| --- | --- | --- | --- |
| `SERVER_URL` | `serverUrl` | — | Server WebSocket URL（如 `wss://chat.example.com`） |
| `AGENT_NAME` | `agentName` | — | Agent 唯一名（server 端用来识别） |
| `AGENT_SECRET` | `agentSecret` | — | 鉴权 secret；必须和 server 端配的一致 |
| `WORK_DIR` | `workDir` | `~/.yeaft/instances/<agentName>` | provider session 默认工作目录；显式 env/file 配置优先 |

### Yeaft 引擎

| 变量 | `fileConfig` key | 默认 | 说明 |
| --- | --- | --- | --- |
| `YEAFT_DIR` | `yeaftDir` | default: `~/.yeaft`；named: `~/.yeaft/instances/<name>` | Override 当前 instance 的 Yeaft data root |
| `MAX_CONTEXT_TOKENS` | `maxContextTokens` | `128000` | Agent 端 context 百分比展示的分母 |
| `AUTO_COMPACT_THRESHOLD` | `autoCompactThreshold` | `110000` | Chat-mode wrapper 触发 compact 的 token 阈值 |
| `YEAFT_THINKING_V1` | — | `"0"` | 设为 `"1"` 启用 v1 thinking/reasoning 协议路径 |

### 工具门控

| 变量 | `fileConfig` key | 默认 | 说明 |
| --- | --- | --- | --- |
| `DISALLOWED_TOOLS` | `disallowedTools` | — | 逗号分隔的禁用工具名（设为 `"none"` 可清空列表） |
| `ALLOWED_MCP_SERVERS` | `allowedMcpServers` | `"playwright"` | 逗号分隔的 MCP server 白名单 |

### Eval 脚本（可选）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `YEAFT_API_KEY` | — | `agent/yeaft/eval/run-eval.js` 用的 Anthropic key |
| `YEAFT_OPENAI_API_KEY` | — | 同上，OpenAI key |

> 如果你有 Anthropic / OpenAI key，优先写进所选 instance `config.json` 的 provider `apiKey` 字段 — 引擎本身不会去读 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`。

---

## Server 环境变量 / `.env`

| 变量 | 必填 | 默认 | 说明 |
| --- | :---: | --- | --- |
| `PORT` | — | `3456` | HTTP/WS 监听端口 |
| `SKIP_AUTH` | — | `false` | **仅开发**：跳过所有鉴权；生产严禁开启 |
| `JWT_SECRET` | 生产必填 | `'default-secret-change-in-production'` | JWT 签名密钥；非 skipAuth 模式下用默认值会拒启 |
| `JWT_EXPIRES_IN` | — | `'3d'` | JWT 有效期（`jsonwebtoken` 包接受的任意格式） |
| `JWT_RENEW_THRESHOLD_MS` | — | `86400000`（1 天） | sliding-renew 阈值；离过期不足这么久的 token 会自动续 |
| `TEMP_TOKEN_EXPIRES_IN` | — | `'10m'` | 临时 token 寿命（如邮箱验证 handoff） |
| `AGENT_SECRET` | ✓ | `'agent-shared-secret'` | 必须和 Agent 端的 `AGENT_SECRET` 一致 |
| `AUTH_USERS` | — | — | `username:passwordHash:email,...` 启动期 bootstrap 用户列表 |
| `BROWSER_RUNTIME_ENABLED` | — | `true` | 设置为 `false` 时全局关闭 Browser setup、信令和 viewer route |
| `BROWSER_STUN_URLS` | — | — | Browser WebRTC peer 使用的 STUN URL，英文逗号分隔 |
| `BROWSER_TURN_URLS` | — | — | TURN URL，英文逗号分隔；跨 NAT/受限网络的远程 Browser Viewer 要稳定工作必须配置，并同时设置 `BROWSER_TURN_SECRET` |
| `BROWSER_TURN_SECRET` | 配置 TURN URL 时必填 | — | coturn REST API shared secret，用于生成短期 endpoint credential；必须与 TURN 服务一致，且不能暴露给 Web/Agent endpoint |
| `BROWSER_TURN_TTL_SECONDS` | — | `600` | TURN credential TTL，钳制到 `60–3600` 秒 |
| `BROWSER_ICE_TRANSPORT_POLICY` | — | `all` | `all` 或 `relay`；`relay` 至少需要一个 TURN URL |
| `BROWSER_ROUTE_TTL_MS` | — | `900000` | Browser peer route TTL，钳制到 `60000–3600000` ms |
| `MAX_FILE_SIZE` | — | `52428800`（50 MB） | 单次上传字节上限 |
| `FILE_CLEANUP_INTERVAL` | — | `600000`（10 分钟） | 临时文件清扫间隔 ms |

### 邮件 / 验证

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `EMAIL_CODE_LENGTH` | `6` | 邮箱验证码位数 |
| `EMAIL_CODE_EXPIRES_IN` | `300000`（5 分钟） | 验证码 TTL ms |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | — | 标准 SMTP 设置；`SMTP_HOST`/`SMTP_USER`/`SMTP_PASS` 全配齐了邮件功能才开启 |

### TOTP

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `TOTP_ENABLED` | `true` | 全局启用 TOTP 2FA |
| `TOTP_ISSUER` | `'Claude Web Chat'`（legacy default） | otpauth URI 里的 issuer label；新部署建议设为 `Yeaft Web Code Agent` |
| `TOTP_WINDOW` | `1` | 允许的时间步漂移 |

### SSO

Azure AD 加四家 OAuth provider 走同一套 enable + credential 模式。每家 SSO 路径在所列变量全部填齐前都保持关闭。

| Provider | enable 开关 | 凭证变量 |
| --- | --- | --- |
| Azure AD | `AAD_ENABLED=true` | `AAD_CLIENT_ID`、`AAD_TENANT_ID`、`AAD_AUTO_CREATE_USER`、`AAD_DEFAULT_ROLE` |
| GitHub | `SSO_GITHUB_ENABLED=true` | `SSO_GITHUB_CLIENT_ID`、`SSO_GITHUB_CLIENT_SECRET`、`SSO_GITHUB_CALLBACK_URL`、`SSO_GITHUB_AUTO_CREATE_USER`、`SSO_GITHUB_DEFAULT_ROLE` |
| Google | `SSO_GOOGLE_ENABLED=true` | `SSO_GOOGLE_CLIENT_ID`、`SSO_GOOGLE_CLIENT_SECRET`、`SSO_GOOGLE_CALLBACK_URL`、`SSO_GOOGLE_AUTO_CREATE_USER`、`SSO_GOOGLE_DEFAULT_ROLE` |
| WeChat | `SSO_WECHAT_ENABLED=true` | `SSO_WECHAT_APP_ID`、`SSO_WECHAT_APP_SECRET`、`SSO_WECHAT_CALLBACK_URL`、`SSO_WECHAT_AUTO_CREATE_USER`、`SSO_WECHAT_DEFAULT_ROLE` |
| Alipay | `SSO_ALIPAY_ENABLED=true` | `SSO_ALIPAY_APP_ID`、`SSO_ALIPAY_PRIVATE_KEY`、`SSO_ALIPAY_PUBLIC_KEY`、`SSO_ALIPAY_CALLBACK_URL`、`SSO_ALIPAY_AUTO_CREATE_USER`、`SSO_ALIPAY_DEFAULT_ROLE` |

---

## 兼容性矩阵

| 字段 / 变量 | 在哪个 release 引入 |
| --- | --- |
| `providers[].credentialProvider` | v0.1.420+ |
| `providers[].models[].protocol`（per-model 覆盖） | v0.1.430+ |
| `yeaft.multiVp.enabled` | v0.1.560+ |
| `yeaft.maxConcurrentThreads` / `autoArchiveIdleDays`（task-318） | v0.1.580+ |
| `yeaft.recentTurnsLimit` | v0.1.590+ |
| 移除 `protocol: "chat-completions"` | v0.1.590（Phase 7） |
| 移除 `protocol: "openai"` 别名 | v0.1.590（Phase 7） |

老版本 config 升级时如果碰到 `Phase 7 removed ...` 错误，照上面映射改即可。


## Gemini 原生协议补充

协议值为 `gemini`，默认地址 `https://generativelanguage.googleapis.com/v1`，静态 `apiKey` 通过 `x-goog-api-key` 认证，不使用 OpenAI 兼容 `/openai` 路径。model 显式协议优先于 provider，之后才按模型 ID 推断。GitHub Copilot 的 Gemini 目录项显式保留 `openai-responses`，不改用 Google 地址或凭据。

配置、CLI / Web 模型目录发现、2.5 token 预算三档和窗口优先级见 [Gemini 配置](../yeaft-config.md#google-gemini-原生-api)。目录测试仅执行分页 GET，不发起生成。Gemini 2.5 用 `thinkingBudget`；Gemini 3/4 按模型用 `thinkingLevel`，二者互斥。显式 beta 地址不迁移；v1 隐式缓存由 Google 管理。图片输入复用原生附件链路。
