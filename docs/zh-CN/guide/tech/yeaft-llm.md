# Yeaft LLM 层

Yeaft 不绑死任何一个 LLM 厂商 — 通过 `agent/yeaft/llm/` 的适配器层，可以同时配 Anthropic / OpenAI / GitHub Copilot / 任意 OpenAI 兼容 proxy，并按 model 路由到对应 adapter。本章讲**架构**、**配置格式**、**协议解析**、**credential providers**。

## 设计目标

1. **多 provider** — 一份 config 同时支持多个 LLM 后端
2. **per-model 协议覆盖** — 同一个 provider 同时跑两种 wire 协议（典型场景：GitHub Copilot 同时拿 Claude 和 GPT 系）
3. **可热 reload** — 改完 `config.json` 不用重启 Agent
4. **凭证抽象** — 静态 apiKey 或动态 credential provider（如 GitHub OAuth）二选一

## Web 配置草稿

LLM 配置按需读取：打开编辑器、输入区首次连接或真正重连时加载；普通 Agent 状态列表更新不会触发重新读取，也没有定时轮询 LLM 配置。通过界面保存的配置变更会同步给同账户客户端。

Agent 设置中的 LLM 表单只在点击“保存”时提交。后台配置响应、重连读取和其他客户端更新不会覆盖当前未保存的输入；保存期间继续编辑的内容也会保留为未保存草稿，需要再次点击“保存”。保存失败或超时不会清空草稿。

草稿仅保留在当前打开的编辑器中，不写入浏览器持久存储。关闭表单、切换 Agent 或刷新页面不会保留未保存内容；请先显式保存。

### 子 Agent 的模型路由

在 **Agent 设置 → LLM** 选择**快速模型**，可用 **自动**清除手动配置。侦察（`explorer`）和研究（`researcher`）子 Agent 在没有场景规则时优先使用快速模型；部分内部任务也会用它。决策模型配置为 **自动** 时，会跟随快速模型或主模型。

**按场景指定子 Agent 模型**（`subAgentSceneModels`）只影响原生 Session 新派发的子 Agent。有效场景来自本次派发显式指定的 `scene`，不指定则继承父 Session。场景映射只接受配置中唯一可用的 `provider/model`。有匹配时，场景规则优先于派发时的 `model` 参数；设为 **自动** 或目标模型不再可用时，恢复原来的模型覆写、快速模型或父模型路由。场景规则不会改变父 Session 的模型、已启动的任务或数字人的固定模型。

**按角色设置子 Agent 推理强度**（`subAgentPersonaEfforts`）在选定模型后生效，只影响原生 Session 新派发的任务。已配置的角色强度优先于 `SpawnAgent.effort`。设为 **自动** 时，可以在单次委派里传入模型明确支持的档位；未传时，设计和审查默认以 `xhigh` 为目标，其他角色继续沿用继承策略。引擎选不高于目标的最高支持档位，例如走 Chat Completions 的 Carbon 会把 `xhigh` 目标落到 `high`。模型不支持 effort 时不发送该参数；如果手动配置的目标低于模型所有支持档位，则拒绝派发，不会偷偷升档。这个设置不改变父会话、已启动子任务或数字人原有的推理强度限制。

## 模块布局

```
agent/yeaft/llm/
  adapter.js              — Base LLMAdapter + error 类型 + createLLMAdapter()
  router.js               — AdapterRouter：按 model 路由到 provider
  anthropic.js            — Anthropic Messages API 适配器
  openai-responses.js     — OpenAI Responses API 适配器（/v1/responses）
  openai-chat-completions.js — OpenAI Chat Completions API 适配器（/v1/chat/completions）
  gemini.js               — Gemini GenerateContent API 适配器
  models-dev.js           — models.dev 注册表（UI 自动补全用）
  credentials/
    index.js              — credential provider registry
    github-copilot.js     — GitHub OAuth → Copilot API token
```

> 当前支持四个 wire 协议：`anthropic`、`openai-responses`、`openai-chat-completions`、`gemini`。

## 适配器层

### LLMAdapter 基类（`adapter.js`）

```js
export class LLMAdapter {
  async *stream(params) { /* 流式生成事件 */ }
  async call(params)    { /* 单次调用，无 tool */ }
}
```

`stream()` 返回 async generator，事件类型：

```js
{ type: 'text_delta',     text }
{ type: 'thinking_delta', text }
{ type: 'thinking_block_end', thinking, signature }
{ type: 'tool_call',      id, name, input }
{ type: 'usage',          inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens? }
{ type: 'stop',           stopReason: 'end_turn' | 'tool_use' | 'max_tokens' }
{ type: 'error',          error, retryable }
```

### Error 类型

| 类 | HTTP code | 含义 | 重试策略 |
| --- | --- | --- | --- |
| `LLMRateLimitError` | 429 / 529 | 限流 | 指数退避 |
| `LLMAuthError` | 401 / 403 | 鉴权失败 | 不重试，提示用户 |
| `LLMContextError` | 413 / API-specific | 上下文超长 | 强制 compact 后重试 |
| `LLMServerError` | 500 / 502 / 503 | 服务端错 | 重试 |
| `LLMAbortError` | — | signal aborted | 不重试 |

### AnthropicAdapter (`anthropic.js`)
- 对 Anthropic Messages API `/v1/messages`
- 支持 thinking blocks（带 signature）
- 支持 prompt caching（`cache_control`）
- 支持 fine-grained tool_use
- 保留原始停止原因、`stop_details`、`stop_sequence`、`input_transformations`、引用与已知 fallback / 服务端工具 blocks；公开诊断只含状态、标识和引用，不复制服务端工具参数或结果。
- `pause_turn` 有界自动续接，不插入虚构用户输入；拒绝、上下文耗尽或未知停止原因不会冒充正常完成，也不会派发其中的工具。这类回复按 `llmRetry` 有限重试：上下文耗尽改走缩小请求或上下文恢复，其余重新请求一次回复；耗尽后报错，写明原始原因和重试次数。
- 官方 Claude 5+ 路由默认请求可读的 `summarized` thinking 摘要；显式 `extraBody.thinking.display` 保持优先。摘要不是原始内部思考。
- Effort 按最终生效的 API 类型提供，不按 model ID 白名单：`anthropic` 为 `medium / xhigh / max`，默认用 adaptive thinking + `output_config.effort`；`openai-responses` 为 `medium / high / xhigh / max / ultra`，发送 `reasoning.effort`。新增模型和网关别名不需要更新 Yeaft 才能选择 effort。协议仍按 model override → provider override → ID 推断 → Responses 默认解析。
- 这些是 Yeaft 对相应 API 暴露的档位，不保证每个上游模型/网关全部接受；不支持的组合仍由上游明确报错，不偷偷改为其他档位。可以在模型对象显式设置 `effortOptions: ["medium", "xhigh"]` 缩小范围，或 `supportsEffort: false` 禁用。旧版 Anthropic 模型只支持手动 thinking 时，显式设置 `thinkingProtocol: "anthropic"`，可配合 `maxBudgetTokens`；不会再从模型名猜测手动预算。Session 显式选择不依赖自动 thinking feature flag；自动场景开关保持不变；除原生 Gemini 档位外，旧 `minimal` / `low` 仍归一为 `medium`；Anthropic 的旧 `high` 仍归一为 `xhigh`。不改写历史记录。Work Center 保留 `medium / xhigh` 策略，子 Agent 默认上限为 `medium`，无法表示时明确失败，不放宽到 `xhigh`。

### OpenAIResponsesAdapter (`openai-responses.js`)
- 对 OpenAI Responses API `/v1/responses`
- 支持 reasoning models（o1 / o3 / o4 / gpt-5）
- **High** 与 **X-High** 是不同档位。GPT-6.3 Astra 等启用了 High 的 Responses 路由会发送 `reasoning.effort: "high"`。
- thinking 部分通过 reasoning summary 输出
- 工具调用走 `tools` + `function_call` 格式

### OpenAIChatCompletionsAdapter (`openai-chat-completions.js`)
- 对 OpenAI Chat Completions API `/v1/chat/completions`（`protocol: "openai-chat-completions"`）
- 支持 `max_completion_tokens`、顶层 `reasoning_effort`、`stream_options.include_usage`、`prompt_cache_key`（遇上游拒绝自动单次回退）、函数工具及多模态用户/工具图片
- Chat Completions 的 **High** 发送 `reasoning_effort: "high"`，与 **X-High** 是不同档位。`gemini-4-carbon` 可选 Medium、High；旧会话保存的 X-High、Max、Ultra 会按模型实际允许的最高档发送（不超过 High），不改写会话记录。其他协议沿用各自的档位。
- 通过受归属保护的 `providerState` 捕获并原样回传 `reasoning_opaque` 与 `reasoning_text` / `reasoning_content` / `reasoning`，保证 Copilot Proxy Gemini 及兼容网关在多轮工具循环中的思考签名与缓存连续性

## AdapterRouter（`router.js`）

把多 provider 配置路由到对应 adapter：

```js
const router = new AdapterRouter({ providers: config.providers });
const events = router.stream({ model: 'github-copilot/claude-sonnet-4.5', ... });
```

### Model 引用格式
`<provider-name>/<model-id>`，例如：
- `my-proxy/claude-sonnet-4-20250514`
- `github-copilot/gpt-5`
- `github-copilot/claude-sonnet-4.5`

router 解析 `<provider-name>` 找到 provider 配置，用 `<model-id>` 调对应 adapter。

### 协议解析（关键）

每个 (provider, model) 的有效 wire 协议按以下顺序解析：

1. **per-model `protocol`** 覆盖（在 model 对象上）
2. **provider-level `protocol`**（在 provider 上）
3. **按 model id 启发式**：
   - `claude-*` / `*/claude*` / `*.claude*` → `anthropic`
   - `gpt-*` / `o1*` / `o3*` / `o4*` / `chatgpt-*` / `codex-*` / `omni-*` → `openai-responses`
4. **默认** `openai-responses`

这允许同一个 provider（如 GitHub Copilot）同时跑两种协议，无需拆成两个 provider 项：

```json
{
  "name": "github-copilot",
  "baseUrl": "https://api.githubcopilot.com",
  "credentialProvider": "github-copilot",
  "protocol": "openai-responses",
  "models": [
    { "id": "claude-sonnet-4.5", "protocol": "anthropic" },  // 覆盖到 anthropic
    "gpt-5"                                                    // 用 provider 默认
  ]
}
```

### Model entry 两种 shape

`models[]` 可以混合写：
- **字符串**：`"gpt-5"` — 用 provider 默认 protocol
- **对象**：`{ id: "claude-sonnet-4.5", protocol: "anthropic" }` — per-model 覆盖

`normalizeModelEntry()` 把两种 shape 统一成对象形式。

## Prompt 缓存默认策略

原生 Yeaft Session 不需要单独配置缓存开关。具体行为取决于实际请求协议：

- **Anthropic Messages：** 官方和兼容网关只要有凭据作用域，就默认在工具、系统指令、最近符合条件的用户消息或工具结果上发送短时 `cache_control` 断点。Claude 的短时缓存写入与读取采用不同费率。
- **OpenAI Responses：** 支持的模型本来就由服务端自动缓存。请求和凭据归属明确时，官方和兼容网关都会收到稳定且不含明文内容的 `prompt_cache_key` 路由提示；不改变 `store: false`，也不请求延长缓存保留时间。
- **Gemini GenerateContent：** 支持的模型由 Google 隐式缓存，不需要请求字段。Yeaft 不主动创建显式 `cachedContents` 资源，避免额外存储收费。自定义网关是否缓存取决于它的上游实现。

如果网关在请求校验时明确拒绝 Yeaft 添加的缓存字段，会去掉该字段重试一次。原有的 provider 或模型级 `capabilities.promptCaching: false`、`capabilities.translation: true` 仍可阻止发送 Yeaft 的缓存字段，但不能关闭上游自己的隐式缓存。是否实际命中以服务商返回的缓存读取 token 数为准；前缀太短、不同、过期，或上游不支持时可能为零。

## 原生 continuation 与 preserved thinking

原生引擎走 Anthropic Messages、且 `Bash` 已获授权时，发送精简的工具描述：同轮安排独立只读调用，合并不需要模型在中间决策的 Shell 检查，并用针对用户要求的断言和真实退出状态验证结果。此优化不改变工具权限、并行执行规则、推理档位或 Claude Code CLI provider。

Anthropic-compatible 网关的签名 thinking / redacted thinking 随同原始 assistant blocks 保存和重放；不要求网关使用官方域名，也不要求为普通静态 `apiKey` 手工设置 `nativeReasoningState` 或 `credentialScopeId`。静态凭据只保存 SHA-256 指纹；Copilot 使用本次交换所用 GitHub 源凭据的指纹，短期 API token 刷新不会改变 scope，切换源凭据则拒绝重放。provider、endpoint、model 和 instance / owner / Session / VP / thread 仍逐项隔离。

当有效协议为 Anthropic Messages API 时，对已知默认省略 thinking 摘要的 Claude 型号（Claude 5 / 5.5、Fable / Mythos 5–5.2、Mythos Preview，以及已启用 thinking 的 Opus 4.7 / 4.8），官方和兼容代理路由都默认补 `thinking.display: "summarized"`，不依赖上游域名。未知型号和 OpenAI Responses 不变；显式 `extraBody.thinking.display`（包括 `omitted`）优先，子 Agent 限制 effort 时也保留该设置，`disabled` / `between_tools` 不补 display。摘要不等于原始内部推理，也不保证在固定超时前一定有进展。

未知网关仍不会自动启用 eager input streaming。`capabilities.translation: true` 或 `capabilities.nativeReasoningState: false` 仍可明确禁用原生重放；如果响应已经包含签名 thinking 和工具调用，会报可诊断错误，而不是丢掉 thinking 后继续执行工具。Router 的 orphan 修复也不能悄悄删除这样的工具 turn。

[Claude preserved-thinking 官方文档](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking) 要求保持顶层 `system`、`tools` 和 thinking 前的消息 prefix；`cache_control` 标记、effort、输出预算不属于该 prefix。不能在保留后续签名的同时重写之前的工具结果、删改旧消息或在 thinking 链中挖空。客户端 compact 应建立明确的新上下文边界，而不是让仍在执行中的工具 turn 丢失 reasoning。

`provider-state.js` 提供内容不可见的 prefix 边界，供适配器使用：

- `createProviderState({ context, identity, items, responseId, requestBody })`：`requestBody` 必须是实际发送的、规范化后的请求；对 Anthropic thinking 保存 `requestPrefix` 摘要及 thinking 链指纹，不保存一份 prompt。
- `validateAnthropicRequestPrefixes(body, entries)`：在最终请求构造完成、fetch 之前调用。每个 entry 是 `{ state, messageIndex }`，index 指向**翻译后的 wire assistant 消息**，不是 UnifiedMessage index。签名自身仍由 replay 的 origin / owner / projection fence 校验；此 helper 校验对应请求的 prefix。允许移动 cache marker 和移除最旧的 thinking，不允许修改工具 input 中恰好同名的业务字段。
- 历史 envelope 没有 `requestPrefix` 时保持旧格式可读；新响应应始终绑定实际 wire 请求。prefix 校验失败不会自动选择服务端 `drop_block`，也不会隐式删除签名。

原始 blocks 中已知的 `fallback`、`server_tool_use`、`mcp_tool_use`、server / MCP tool result 和 `container_upload` 可原样保留，但不投影成客户端工具调用或正文。只接受明确列出的类型及必要字段，不因类型名以 `_tool_result` 结尾就接受未知 blocks，也不会因此允许无签名 thinking。

官方提供 `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` 作为临时恢复方式，需要 `thinking-binding-controls-2026-08-01` beta header；它可能提高输出 token 和延迟，不能作为掩盖每轮 prefix 编辑的默认开关。若实现这种显式降级，应按 Session 持久化选择，在重启和后续请求中保持一致，并记录、计数响应 `input_transformations` 中的 `prefix_binding_mismatch`。不得让它绕过 provider / endpoint / model / credential / owner 的本地 origin fence。另一种客户端删除失效 block 及所有后续 thinking 的恢复同样需要持久化且不可恢复已删 blocks；当前未自动实现两种降级，更不会在活动工具 turn 中静默删 thinking。活动 Session 工具循环使用 append-only provider tape，已经发送的历史和工具结果不再被重复归档或缩短；超出窗口时明确停止，而不是重写签名 prefix。支持的模型通过追加原生 `role: "system"` 消息更新运行指令，通过 `tool_addition` / `tool_removal`（`inline-tools-2026-09-15` beta）更新工具。顶层 system/tools 不变，撤回的工具也不会因固定顶层定义而重新获得执行权限。不支持该协议的模型明确报错，不静默丢弃更新。普通新 turn 仍使用确定性历史窗口建立新的上下文边界。

## Credential Providers

provider 的 `apiKey` 和 `credentialProvider` **二选一**：

### 静态 apiKey
```json
{
  "name": "my-proxy",
  "baseUrl": "http://localhost:6628/v1",
  "apiKey": "sk-proxy-key-here",
  "models": [...]
}
```

每次请求带 `Authorization: Bearer <apiKey>`（或 `x-api-key`，按 adapter）。

### 动态 credentialProvider
```json
{
  "name": "github-copilot",
  "baseUrl": "https://api.githubcopilot.com",
  "credentialProvider": "github-copilot",
  "models": [...]
}
```

每次请求由 credential provider 返回当前有效 token。

#### `github-copilot` provider（`credentials/github-copilot.js`）
- 读 GitHub Copilot OAuth token（`~/.config/github-copilot/hosts.json`）
- 换 short-lived Copilot API token（缓存 ~25min）
- 添加必需的 header（`Copilot-Integration-Id`、`Editor-Version` 等）
- 自动续期

> **重要**：这个 credential provider 跟 [Copilot 模式](../user/copilot-mode.md)（spawn `copilot --acp` 子进程）是**完全不同**的两条路径，只是共用同一个 GitHub OAuth token。前者给 Yeaft 引擎直接调 Copilot API 用；后者把 Copilot CLI 作为 Yeaft Web Code Agent 的 1:1 chat 后端。

#### 写自定义 credential provider
1. 在 `credentials/` 加 `<name>.js`，导出 `getToken({ provider })`
2. 在 `credentials/index.js` 注册
3. 在 config 里 `credentialProvider: "<name>"` 引用

## 配置示例

所选 Agent instance 解析出的 `config.json`（default instance 是 `~/.yeaft/config.json`）：

```json
{
  "providers": [
    {
      "name": "my-proxy",
      "baseUrl": "http://localhost:6628/v1",
      "apiKey": "proxy",
      "protocol": "openai-responses",
      "models": ["claude-sonnet-4-20250514", "gpt-5", "deepseek-chat"]
    },
    {
      "name": "github-copilot",
      "baseUrl": "https://api.githubcopilot.com",
      "credentialProvider": "github-copilot",
      "protocol": "openai-responses",
      "models": [
        { "id": "claude-sonnet-4.5", "protocol": "anthropic" },
        "gpt-5"
      ]
    }
  ],
  "primaryModel": "my-proxy/claude-sonnet-4-20250514",
  "fastModel": "my-proxy/claude-haiku-3-20250414",
  "language": "zh",
  "maxContextTokens": 200000,
  "messageTokenBudget": 32768
}
```

完整字段说明见 [配置文件参考](../reference/config-reference.md)。

## Models 注册表

`models.js` 维护每个 model 的元数据：
- contextWindow（输入 + 输出 token 上限）
- maxOutputTokens（单次输出上限）
- inferProviderFromModel（用 model id 推断 provider name）
- pricing（input/output/cache hit 价格，供 cost 计算）

`models-dev.js` 是 [models.dev](https://models.dev) 抓的更完整列表，供 UI 模型选择器自动补全。

## Token 计数 / Cost 统计

每次 `stream()` 完成时返回 `usage` 事件，引擎累计：
- `inputTokens` / `outputTokens`
- `cacheReadTokens` / `cacheWriteTokens`（仅 Anthropic）
- 按 model 价格算出 `costUSD`

VP 级 / group 级 / user 级累计在 `web/stores/chat.js` 的 store state 里，Debug 面板可视化。

## 热 reload 配置

Agent 在每个 turn 开始时重新读取其 resolved instance `config.json`，所以 **model 和 provider 的改动通常不需要重启**。下一次 `engine.query()` 会读取正确的 instance file，并为新的 (provider, model) 组合 lazy-build adapter。

需要**重启** Agent 才生效的改动（这些是启动时一次性读的，不是 per-turn 读的）：`language`、`debug`、全局 `maxContextTokens` / `messageTokenBudget`。

## 调试

### 看 raw request / response
Web 端 Debug 面板的每个 turn 详情可以**导出 raw request**（headers + body），方便 reproducible curl 复现问题。Token 已经被 `redactRawRequest()` redact 掉。

### 测试 endpoint
设置 → Yeaft / LLM → 选 model → **Test connection** — 发 ping 请求确认 endpoint + 鉴权 OK。

## 常见问题

**"No LLM adapter configured"**
- 所选 Agent instance 解析出的 `config.json` 不存在或含 `providers: []`
- 加一个 provider 即可

**"The chat-completions adapter was removed in Phase 7"**
- 旧 config 用了 `protocol: "openai"` 或 `protocol: "chat-completions"`
- 改成 `protocol: "openai-responses"` 或 `protocol: "anthropic"`

**"Cannot find credential provider github-copilot"**
- GitHub Copilot OAuth token 不存在 — 先在本机用 GitHub CLI 登录 `gh auth login`
- 或缺少 `~/.config/github-copilot/hosts.json` — 先用 Copilot CLI 登录

## 关键文件

- `agent/yeaft/llm/adapter.js` — 基类 + factory
- `agent/yeaft/llm/router.js` — 多 provider 路由
- `agent/yeaft/llm/anthropic.js` — Anthropic adapter
- `agent/yeaft/llm/openai-responses.js` — OpenAI Responses adapter
- `agent/yeaft/llm/credentials/github-copilot.js` — GitHub OAuth → Copilot token


## Gemini 原生协议补充

协议值为 `gemini`，默认地址 `https://generativelanguage.googleapis.com/v1`，静态 `apiKey` 通过 `x-goog-api-key` 认证，不使用 OpenAI 兼容 `/openai` 路径。model 显式协议优先于 provider，之后才按模型 ID 推断。GitHub Copilot 的 Gemini 目录项显式保留 `openai-responses`，不改用 Google 地址或凭据。

配置、CLI / Web 模型目录发现、2.5 token 预算三档和窗口优先级见 [Gemini 配置](../yeaft-config.md#google-gemini-原生-api)。目录测试仅执行分页 GET，不发起生成。Gemini 2.5 用 `thinkingBudget`；Gemini 3/4 按模型用 `thinkingLevel`，二者互斥。显式 beta 地址不迁移；v1 隐式缓存由 Google 管理。图片输入复用原生附件链路。
