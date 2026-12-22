# Yeaft 引擎配置

要运行 **Yeaft Code Agent**，需要让原生引擎知道**用哪些 LLM provider** + **用哪个 model 当 primary / fast**。这些配置属于一个 Agent instance。Default instance 使用 `~/.yeaft/config.json`；named `<name>` 默认使用 `~/.yeaft/instances/<name>/config.json`，除非 override 了 Yeaft directory。Anthropic、OpenAI Responses、GitHub Copilot 动态凭证、Azure/OpenAI-compatible gateway 和本地 proxy 可以共存在同一 instance config。

> 想看完整 schema、所有可选字段、Agent 端 `.env`，去 [配置文件参考](./reference/config-reference.md)。

## 文件位置

| Agent instance | 默认 config path |
| --- | --- |
| Default service instance | `~/.yeaft/config.json` |
| Named instance `<name>` | `~/.yeaft/instances/<name>/config.json` |
| 显式 Yeaft directory | `<yeaftDir>/config.json` |

`yeaft-agent local` 的默认 `<name>` 是经过清理的计算机 hostname；需要可预测路径时传 `--name`。`yeaft-agent llm` subcommand 不会推断该 instance，named/custom instance 必须传 `--config <path>`。如果 instance config 不存在或没有 provider，引擎可启动，但调用会以 `"No LLM adapter configured"` 失败。

## 最小可用配置

```json
{
  "providers": [
    {
      "name": "my-proxy",
      "baseUrl": "http://localhost:6628/v1",
      "apiKey": "sk-proxy-xxx",
      "models": ["claude-sonnet-4-20250514"]
    }
  ],
  "primaryModel": "my-proxy/claude-sonnet-4-20250514"
}
```

够了 — 引擎就能跑。

## 完整示例（推荐起手）

```json
{
  "providers": [
    {
      "name": "my-proxy",
      "baseUrl": "http://localhost:6628/v1",
      "apiKey": "sk-proxy-xxx",
      "protocol": "openai-responses",
      "models": [
        "claude-sonnet-4-20250514",
        "claude-haiku-3-20250414",
        "gpt-5",
        "deepseek-chat"
      ]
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
  "debug": false,
  "maxContextTokens": 200000,
  "messageTokenBudget": 32768
}
```

## 顶层字段说明

| 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | :---: | --- | --- |
| `providers` | `Provider[]` | ✓ | — | LLM provider 列表 |
| `primaryModel` | `string` | ✓ | — | 主 model，格式 `<provider>/<model-id>` |
| `fastModel` | `string` | — | `primaryModel` | 用于当前仍启用的分类等内部任务的轻量 model |
| `decisionModel` | `string` | — | `fastModel` → `primaryModel` | 用于系统内置决策场景（会话路由、活跃会话匹配、新建目录与场景选择）的低延迟 model |
| `language` | `'en' \| 'zh'` | — | `'en'` | System prompt 语言 |
| `debug` | `boolean` | — | `false` | 把每次 LLM raw request/response 打到 console |
| `maxContextTokens` | `number` | — | `200000` | Provider context window 的请求保护参考值 |
| `messageTokenBudget` | `number` | — | `32768` | Provider 请求前 deterministic history window 的预算；不修改 transcript |

## Provider 对象

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | :---: | --- |
| `name` | `string` | ✓ | provider 唯一标识，用于 `primaryModel` 引用 |
| `baseUrl` | `string` | ✓ | API 根 URL（不带 `/v1/messages` 这种 path 尾巴） |
| `apiKey` | `string` | △ | 静态 API key（和 `credentialProvider` 二选一） |
| `credentialProvider` | `string` | △ | 动态 credential provider 名（和 `apiKey` 二选一） |
| `protocol` | `'anthropic' \| 'openai-responses' \| 'openai-chat-completions' \| 'gemini'` | — | provider 级默认 wire 协议 |
| `models` | `(string \| ModelEntry)[]` | ✓ | 该 provider 支持的 model 列表 |

**OpenAI Responses** 根据基础 URL 选择传输方式。保留 `https://` 走 HTTP/SSE，改成 `wss://proxy.example/v1` 走 WebSocket。本机未启用 TLS 的代理可用 `ws://127.0.0.1:6629/v1`（仅限回环）。Agent 会自动补上 `/responses`。**测试 WebSocket** 只验证握手，不调用模型。建议将支持 WebSocket 的模型单独配成一个提供商。不会静默切换回 HTTP。

普通 Web 对话按 Session 和 VP 缓存独立通道，CLI 按对话引擎和线程复用。每条通道一次只执行一个请求。成功结束后最多空闲 5 分钟，每个 Agent 进程最多保留 32 条已交卷的空闲通道，超出时优先释放最早归还的通道。

代理在握手中确认 `X-Yeaft-Responses-Mux: 1` 后，同一进程内实例、所有者、提供商、地址和凭据相同的并发对话可共用一条 WebSocket。每条连接最多容纳 16 条通道（含空闲通道），满后另建连接。Copilot 代理为各通道分别连接上游。取消一个对话不会取消其他对话，但底层连接中断会影响该连接上的所有通道，已发出的请求不会自动重放。旧代理未确认此扩展时，仍使用独立连接。

工具循环和连续追问都可增量续传。只有同一连接上请求设置与历史前缀匹配时，才用 `previous_response_id` 加新增输入；仍会发送工具定义等请求参数。若历史压缩、已完成的工具记录或推理项退出上下文，则重新发送当前完整输入，不必重新握手。连接已关闭时重新连接，不从磁盘恢复响应 ID。传输字节减少不代表计费 Token 等比例下降。

### Model entry

两种 shape 可混用：

```json
"models": [
  "gpt-5",                                              // 字符串：用 provider 默认 protocol
  { "id": "claude-sonnet-4.5", "protocol": "anthropic" }  // 对象：per-model 覆盖 protocol
]
```

| Model entry 字段 | 类型 | 必填 | 说明 |
| --- | --- | :---: | --- |
| `id` | `string` | ✓ | model id（vendor 端实际可识别的字符串） |
| `protocol` | `'anthropic' \| 'openai-responses' \| 'openai-chat-completions' \| 'gemini'` | — | 覆盖 provider 级 protocol |
| `contextWindow` | `number` | — | 覆盖 `models.js` 注册表默认 |
| `maxOutput` | `number` | — | 覆盖默认输出上限 |

> Model entry 上的其他字段会被静默忽略。模型显示名 / 价格信息在打包好的 registry 里，不走用户 config。

### Protocol 解析顺序
（详见 [Yeaft LLM 层 § 协议解析](./tech/yeaft-llm.md#协议解析关键)）

1. per-model `protocol`
2. provider-level `protocol`
3. 按 model id 启发式
4. 默认 `openai-responses`

### Credential provider

填了 `credentialProvider` → 每次请求由它动态返回 token。**和 `apiKey` 二选一**。

当前内置：
- `github-copilot` — 读 `~/.config/github-copilot/hosts.json` 的 OAuth token → 换 Copilot API token

```json
{
  "name": "github-copilot",
  "baseUrl": "https://api.githubcopilot.com",
  "credentialProvider": "github-copilot",
  "models": ["claude-sonnet-4.5", "gpt-5"]
}
```

> 这里的 `github-copilot` credential provider 跟 [Copilot 模式](./user/copilot-mode.md)（spawn `copilot --acp` 子进程）是**两条完全不同的路径**。前者让 Yeaft 引擎**自己**调 Copilot API；后者把 Copilot CLI 作为 Yeaft Web Code Agent 的 1:1 chat 后端。两者都用同一份 GitHub OAuth 凭证。

## 引用 model 的格式

```
<provider-name>/<model-id>
```

例：
- `my-proxy/claude-sonnet-4-20250514`
- `github-copilot/gpt-5`
- `github-copilot/claude-sonnet-4.5`

## 常见 provider 配置 snippet

### Anthropic 官方
```json
{
  "name": "anthropic",
  "baseUrl": "https://api.anthropic.com",
  "apiKey": "sk-ant-xxx",
  "protocol": "anthropic",
  "models": ["claude-sonnet-4-20250514", "claude-haiku-3-20250414"]
}
```

### OpenAI 官方
```json
{
  "name": "openai",
  "baseUrl": "https://api.openai.com",
  "apiKey": "sk-xxx",
  "protocol": "openai-responses",
  "models": ["gpt-5", "gpt-5-mini", "o3"]
}
```

### Azure OpenAI（baseUrl 含 deployment path + api-version）
```json
{
  "name": "azure-openai",
  "baseUrl": "https://<resource>.openai.azure.com/openai/deployments/<deployment>?api-version=2024-12-01-preview",
  "apiKey": "<azure-key>",
  "protocol": "openai-responses",
  "models": ["gpt-5"]
}
```

> 引擎没有 per-provider header-injection 旋钮 — Azure 的 `api-version` 直接以 query string 形式拼在 `baseUrl` 上。

### 自建 OpenAI 兼容 proxy
```json
{
  "name": "my-proxy",
  "baseUrl": "http://localhost:6628/v1",
  "apiKey": "any-string-proxy-accepts",
  "protocol": "openai-responses",
  "models": [
    "claude-sonnet-4-20250514",
    "gpt-5",
    "deepseek-chat",
    "qwen-max"
  ]
}
```

### GitHub Copilot（动态凭证 + 双协议）
```json
{
  "name": "github-copilot",
  "baseUrl": "https://api.githubcopilot.com",
  "credentialProvider": "github-copilot",
  "protocol": "openai-responses",
  "models": [
    { "id": "claude-sonnet-4.5", "protocol": "anthropic" },
    "gpt-5",
    "gpt-5-mini",
    "o3-mini"
  ]
}
```

## 热 reload

Web Agent 会监听当前实例的 `config.json`。模型列表变化时，已打开的经典会话、统一世界快捷输入框和会话抽屉会同步刷新，不需刷新页面或等下一次轮询。如果 Docker 挂载目录或网络盘没有传递文件通知，打开 LLM Settings 即可触发一次核对。

需要**重启**才生效的改动：
- `language` / `debug`
- 全局 `maxContextTokens` / `messageTokenBudget`
- 其他启动时一次性读取的字段

## 验证配置

Yeaft Web 端：**设置 → Yeaft / LLM → 选 model → Test connection** — 发 ping 请求确认 endpoint + 鉴权 OK。

CLI：
```bash
node -e "
import('./agent/yeaft/config.js').then(async ({ loadConfig }) => {
  const cfg = await loadConfig();
  console.log(JSON.stringify(cfg, null, 2));
});
"
```

## 常见错误

| 错误 | 原因 | 解决 |
| --- | --- | --- |
| `No LLM adapter configured` | `providers: []` 或文件不存在 | 加一个 provider |
| `Cannot find model 'xxx/yyy'` | `primaryModel` 引用的 `<provider>/<model-id>` 在 `providers` 里找不到 | 加 model 到对应 provider 的 `models` 数组 |
| `The chat-completions adapter was removed in Phase 7` | 旧 config 用了 `"protocol": "openai"` 或 `"chat-completions"` | 改成 `"openai-responses"` 或 `"anthropic"` |
| `Cannot find credential provider github-copilot` | 没装 GitHub Copilot OAuth | 先 `gh auth login` + `copilot setup` |
| `LLMAuthError 401` | apiKey 错或过期 | 改 apiKey；动态 provider 重新登录 |

## 相关章节

- [Yeaft LLM 层](./tech/yeaft-llm.md) — adapter 实现细节、protocol 解析、错误处理
- [Yeaft 引擎](./tech/yeaft-engine.md) — config 怎么被引擎用
- [配置文件参考](./reference/config-reference.md) — 全字段表 + Agent .env


## Google Gemini 原生 API

`gemini` 对接 Google Gemini Developer API 的 `GenerateContent` / `StreamGenerateContent`，默认使用稳定版 `/v1`。显式填写的 `/v1beta` 或网关地址不会自动改写；Gemini 版 API 并不是 Vertex AI、OpenAI 转接、Interactions 或 Live API。

```json
{
  "providers": [{
    "name": "google",
    "protocol": "gemini",
    "baseUrl": "https://generativelanguage.googleapis.com/v1",
    "apiKey": "YOUR_GOOGLE_AI_STUDIO_KEY",
    "models": [
      {
        "id": "gemini-4-hydrogen",
        "geminiOptions": {
          "serviceTier": "standard",
          "generationConfig": { "temperature": 1, "thinkingConfig": { "includeThoughts": true } }
        }
      },
      "gemini-4-carbon"
    ]
  }],
  "primaryModel": "google/gemini-4-hydrogen",
  "fastModel": "google/gemini-4-carbon"
}
```

- 使用 Google AI Studio 密钥，Agent 通过 `x-goog-api-key` header 认证。CLI 示例：`yeaft-agent llm use gemini --api-key-env GEMINI_API_KEY --model gemini-4-hydrogen --fast gemini-4-carbon`。CLI 读取环境变量并将密钥保存在所选实例的本机配置中。Web 的“测试连接并刷新模型”仅在同一 API 版本分页查询 `/models`；不发起生成。模型可用性、配额和请求参数支持仍以账户及模型为准。
- **思考档位**：[Gemini 4 Neon](https://aistudio.google.com/docs/whats-new-gemini-4-neon#understanding-thinking-levels) 提供 `low / medium / high / xhigh`，默认 `high`；Gemini 4 Hydrogen 提供 `low / medium / high / xhigh`，默认 `xhigh`；4 Carbon、4 Argon 和 3.8 Flash 提供 `low / medium / high`。其他已确认的 Gemini 3 模型按各自能力展示（例如 3.6 Flash 支持 `minimal`）。请求用 `generationConfig.thinkingConfig.thinkingLevel`。Gemini 2.5 仍用 `thinkingBudget`：`medium / xhigh / max` 对应 8,192 / 16,384 / 模型预算上限（Pro 32,768，Flash 24,576）。两个字段不一起发。Gemini 3/4 菜单显示模型支持的 `Medium / High / X-High` 档位，不显示 `Low`、`Minimal` 或独立的 `Max`。可用 `supportsEffort: false` 禁用或 `effortOptions` 缩小范围；已有 Session 选择保留。
- **缓存**：Google 在支持的模型上自动使用隐式缓存，无需传请求参数。命中时 `usageMetadata.cachedContentTokenCount` 是输入 token 的一部分，不能重复计入。显式 `cachedContents` 资源和 `cachedContent` 请求字段只在支持的 **`v1beta` GenerateContent** 路径（且不是 Gemini 4）提供；Yeaft 不创建或管理显式缓存资源，也不为此自动切换 endpoint。
- **高级参数**：可在实例 `config.json` 的模型对象中设置 `geminiOptions`，支持 `safetySettings`、`serviceTier`、`toolConfig` 和 `generationConfig` 的文本参数（采样、stop sequences、结构化输出、logprobs、media resolution 和 thinking config）。具体组合受 Google 模型限制。Session 选择的 effort、Agent 的工具声明、输出上限及单候选约束仍由 Yeaft 决定。Web/CLI 编辑与刷新保留这些模型设置；当前没有独立表单。独立的 Files、Batch、Embeddings、Interactions、Live API 及非文本生成，不在这个会话适配器内。
- **Copilot Gemini 不变**：它使用自己的 `openai-responses` 协议和动态凭据，并不使用 Google 的地址、缓存或思考字段。

官方参考：[API 版本](https://aistudio.google.com/api-reference/api-versions)、[GenerateContent v1](https://aistudio.google.com/api-reference/generate-content/generate-content?api-version=v1)、[思考档位](https://aistudio.google.com/docs/thinking?generate-content=true#thinking-levels)、[上下文缓存](https://aistudio.google.com/docs/caching?generate-content=true)。
