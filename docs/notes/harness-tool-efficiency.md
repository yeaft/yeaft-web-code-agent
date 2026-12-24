# 工具执行与上下文效率

本轮改进针对无效重试、重复读取、冗长工具结果和默认子 Agent 预算误杀，不改变持久 transcript，也不增加摘要 LLM。

## 工具契约

- `GitRead` 将严格 schema 常见的空占位参数视为省略；非 `log` 操作忽略 schema 范围内的整数 `limit`（1～50），不再只兼容默认值 20。越界或非整数值、未知字段、有实际语义的跨 operation 参数及危险 revision/path 仍被拒绝。校验错误明确标注尚未执行，并给出最小调用示例。同一 query 中同参数的确定性校验错误重复两次后，Engine 提醒改正参数；网络、测试、运行时失败不被误判成参数错误。
- `GitRead` 的 Git 非零退出、超时、捕获阶段截断及退出未确认使用有界 JSON error envelope；Engine 据此标记 `tool_end.isError`，不再把文本中的失败退出码算成功。诊断包含 operation、失败阶段、实际 cwd 与 stderr；显示层裁剪已成功完成的输出仍是成功，不能与因捕获上限终止混淆。
- 范围较大的 `GitRead diff` 可先用 `diff_format: "summary"` 获取相对仓库根目录的有界变更路径清单，再用 `paths` 读取指定补丁；省略格式仍读取补丁。补丁触及捕获上限时，在剩余预算内尝试附上同一范围的真实路径样本。`Grep` 则应先指定已存在的文件或最小相关目录：`head_limit` 仅限制展示，不能当作扫描预算；内部截止时间早于工具的外层超时，超时不会返回「无匹配」。
- `GitRead show` 先通过固定 `rev-parse --verify --end-of-options <revision>^{commit}` 解析唯一 commit，再按 SHA 读取；支持 tag，拒绝范围、tree、blob 等对象。`log` 保留有界范围读取。只有 status 和默认工作区 diff 检查并覆盖内容 filter，log/show/显式 base...head diff 只读对象，不做无意义的 filter 查询。
- 主 Agent 的 `GitRead` schema 随 Git、diff、review、提交、分支等近期意图激活；未匹配时仍可通过 `DiscoverTools` 获取。reviewer 子 Agent 始终可见已授权的 GitRead，不要求 Bash，也不因使命正文缺少关键词而隐藏；激活不突破 registry/allowlist。`EnterWorktree`／`ExitWorktree` 只随工作树意图或显式发现激活。已激活的部分意图型内置工具在同一 Session、VP、线程和工作目录的存活 Engine 内保持可见；任务、协作、对端与插件仍按现有规则动态激活。
- `Bash` 与 `ExitWorktree` 的相对工作路径以执行上下文的 `cwd` 为基准，而不是服务进程目录。Bash 失败结果包含解析后的目录；权限、目录隔离和终止确认不因此放宽。
- `FileRead` 返回内容 hash 及当前 query 已读取的重叠范围提示。关闭跨 loop 文件内容缓存，始终读取当前内容，不抑制显式复核；提示不是缓存命中承诺，文件修改后旧版本的范围记录失效。

## 输出预算

- Bash 前台输出按流有界捕获首尾，不因为日志量达到上限就终止命令。命令仍受显式超时、取消和进程清理约束。模型侧 32 KiB 截断也保留首尾，以免丢失测试或构建的最终结论。
- 前台捕获不是完整日志存储；需要持久完整日志或跨 turn 的命令应使用后台任务；短时启服、探活、验证与清理优先在同一条前台命令中完成。模型投影不会改写已保存的工具记录，但无法找回捕获阶段已省略的内容。
- WebFetch 可读 HTML 输出先移除导航和页脚，再应用长度预算；不移除 `aside` 中可能重要的说明。仅有导航的页面回退保留内容；raw、JSON 和纯文本路径不受影响。

## 减少工具往返

- Responses 对 Bash、Grep、FileRead、WebFetch、ReadTaskLog 的常用内置签名保留 Strict，在传输层将可选标量收进 `options`，未使用时传 `null`。执行层和界面仍使用扁平输入。旧参数可以回放，不能把两种格式混在一次调用中。使用高级选项时多一层包装，不保证每个调用都更短。
- `ViewImage` 单图仍用 `file_path`，也可用 `file_paths` 一次打开 1–5 张图。按原顺序返回各项状态，部分失败不重新编号。可用 `crop: {x,y,width,height}` 按原图编码像素裁切，再用 `resize: {width,height}` 等比适配，整批采用相同设置。变换取首帧，需要可用的 sharp；失败不发送原图代替。输入整批上限 20 MiB，单图最多 3200 万像素，变换结果边长不超过 2048、单张不超过 2 MiB。模型请求仍受视觉预算约束。
- `stream-json` CLI 在同一进程内按来源查询关联后台任务。源查询失败后，任务唤回可获得原目标、近期写入回执、工具状态、失败原因和任务结果的有界脱敏摘录，不回放工具协议，也不混入随后发起的无关问题。摘录不是完整历史或新的授权，缺少关键上下文时需核实。不是进程重启恢复或对外部操作的恰好一次保证。
- `node scripts/benchmark-responses-first-delta.mjs . 250` 在内存中模拟 SSE，测量请求准备至首个非空文本增量的耗时；不能替代相同模型、代理和请求轨迹的线上对照。

### 受限 Code Mode 实验

默认关闭。仅在启动测试 Agent 或 CLI 时设置环境变量 `YEAFT_EXPERIMENTAL_CODE_MODE=1`，移除变量后重新启动即可退出实验。普通对话可通过 `CodeMode` 运行 2–6 步声明式程序，不解释 JavaScript，不在步骤间替换变量，也不共享执行状态。仅支持多次 `FileRead`（可用 `contains` 按字面量筛行），或可选的一次 `FileEdit` / `ApplyPatch`、一次前台 `Bash`、可选的一次 `ViewImage`。例如：

```json
{"steps":[{"op":"Bash","command":"node render.js"},{"op":"ViewImage","file_path":"out.png"}]}
```

子操作必须已授权且可用，执行前检查整个计划，失败即停。每步文本回执最多 4096 字符，完整调用作为一对工具消息进入协议。Bash 仍具有宿主 Shell 权限；这不是系统沙箱，也不是事务，验证失败不会回滚已经完成的写入。

## 安全批量修改

`FileEdit` 支持 `file_path` 加 `edits: [{old_string,new_string,replace_all?}]`（最多 128 项），或原来的单处顶层参数，二者互斥。所有匹配基于同一快照，重叠、歧义或任一处不匹配均不落盘。可传 `FileRead` 返回的 16 位 `expected_version` 防止使用旧快照。单个普通文件在同目录暂存并复核后一次替换；拒绝符号链接目标和多硬链接。保留普通权限位，但不能保证扩展属性、自定义 ACL 或备用数据流不变。最终复核到改名之间不是跨进程的条件写入。

`ApplyPatch` 支持标准 unified diff 和 Codex 风格的 `*** Begin Patch` / `*** End Patch`：用 `*** Update File: 路径` 或 `*** Add File: 路径`，同一文件可用多个有序 `@@` 块，不用填写行号。`@@ 锚点` 的变更位于该精确行之后；`*** End of File` 要求旧内容匹配到文件末尾。两种格式都不支持删除或重命名文件，也不覆盖已存在的新建目标。为避免在大小写不敏感或 Unicode 规范化的卷上写一半，上下文补丁会把大小写或 Unicode 规范化后相同的路径视为同一目标，再检查重复及父子冲突。解析所有文件、校验原上下文和删除行后才写入；路径越界、歧义、畸形 patch 和过时内容不会造成部分修改。

按行保留未修改内容的 LF/CRLF；拒绝符号链接目标和祖先，并在写入前复查身份与内容。文件句柄以非截断方式打开，确认目标后才写入。这些检查不是防御恶意并发文件系统替换的 OS sandbox。

文件系统写入不是跨文件事务：写入期间 I/O 失败仍可能留下已修改文件或部分写入。工具结果明确报告成功、失败和未执行对象，不能将“预验证全有或全无”理解为运行时事务。

## 子 Agent

默认不施加累计 token、turn、工具次数、LLM 请求或总耗时预算；调用方可显式设置所需上限。取消、工具授权、ownership、workspace 隔离和 terminal fence 保留，单个工具/provider 的超时也不取消。无默认总额上限意味着持续任务需要父级观察，不能理解为无成本或必然完成。

状态列表只投影紧凑运行状态和结果引用，不携带完整任务日志；保留显式预算、剩余额度、授权与控制 revision，以及 shell 取消中的状态。子 Agent 使用 WaitAgent/CloseAgent 收集/取消，shell 使用 ReadTaskLog/CancelTask。详细输出通过已有日志读取或结果收集接口获取。预算与进度应按实际执行、provider usage 统计，不以重复事件或字符长度冒充工具次数和 token。

## 等待与完成证据

- `WaitTask` 按 task ID 有界等待（默认 120 秒、最多 600 秒），默认同时返回终态证据和最多 4096 字节的日志片段，不消费任务结果，不取消命令、不自动重试，也不改变 `status_only` 的唤回策略。`include_log: false` 只返回状态和日志引用。省略 `offset` 取末尾，传上次 `log.nextOffset` 读取未读字节；`log.endOffset` 是文件大小，不是已读游标。任务工具限定当前 Session 并沿用 VP ownership；取消等待只清理监听，不取消后台任务。
- `Bash` 非零退出、超时确认/未确认及退出未确认使用 JSON 错误信封，`errorEffect: unknown`、`replaySafe: false` 明确可能已有副作用。模型侧大输出裁剪保留可解析 JSON 和日志首尾；成功命令打印的应用层 `error` 字段不再被误认作工具失败。启动/工具异常仍走异常通道。
- 子 Agent `lifecycle` 表示是否仍在执行，`outcome` 表示结果完整性；预算截断的 `APPROVE` 只是部分证据。Wait/List/Close 与通知保留 incomplete、截断和保留报告信息；Close 不覆盖已有终态证据。
- `UpdateAgent(request_finalize: true)` 请求一次基于已有证据的无工具报告；已派发操作可先完成，新的工具派发被阻止。该控制不通过压低预算实现，reason 仅作审计记录。主动收尾仍标为 incomplete，不能自动升格为完整 review；父级必须检查未完成范围。默认无累计预算不变。

## 当前 turn 折叠与证据归属

- T1/T2 的范围替换显式返回新摘要、保留消息和实际折叠行，不按原数组起点猜摘要位置。范围内的真实用户补充、异步通知、重复调用提示与先前摘要保留；持久化只 tombstone 被替换的 assistant/tool 行。原始行仍 append-only 保留。
- 折叠后清除当前 query 的文件已读范围提示，避免误导模型认为旧正文仍在上下文。仍然允许修改后复核，不抑制文件读取。
- 原有 reflection 请求记录 `tool_reflection` 诊断：来源 turn、T1/T2、模型、耗时、成功/失败及实际返回的 usage。没有 usage 的失败明确标记 `usageReported: false`，不能把零当作没有费用；不复制摘要正文或敏感工具内容。Adapter 仍是总量统计真源，不重复记账。本次不新增 reflection 请求，也不改变现有 T2 触发策略。
- `EnterWorktree` 只创建、不切换目录，回执显式标记 `cwdChanged: false`。`GitRead.cwd` 相对当前执行目录解析，可指定同一仓库的关联 worktree；通过 canonical common Git dir 校验身份，拒绝其他仓库（包括嵌套独立仓库）。成功与运行失败均标明 `resolvedCwd`，不继承可重定向仓库的 Git 环境字段。此限制是工具契约，不是防御恶意并发路径替换的 OS sandbox。

## 交付证据与机械重复

不新建自动相关性判断或验证缓存。审查和验证应注明工作目录、base/head SHA、命令与结果；这些身份改变时，说明原证据覆盖范围，再对实际受影响部分补验。不能因为旧 head 曾通过就声称新 head 已通过，也不因清理失败重复执行远端合并。

合并与本地清理解耦：使用 head-match 合并；若后续 worktree/branch 删除失败，先查询 PR 的 `merged` 与 `mergeCommit` 确认远端结果，然后只重试本任务清理。不要把 `gh pr merge --delete-branch` 的本地清理错误当作远端未合并。

## 失败率、规则门禁与网页证据

- 工具统计保留历史累计，以及最近 7 / 30 个 UTC 日期（含今天）内的新统计。项目规则刷新、权限等拦截为「未执行」，单列数量，不占错误率分母或延迟样本；真实运行失败、超时和参数误用仍计入，不改模型看到的失败信号。旧记录保留原口径，不从文本或延迟倒推分类。每工具最多 100 个计入调用的原因样本独立于日期窗口；分类使用固定安全词汇，不存储完整错误文本。
- 同一 `yeaftDir` 内，新版 Session 与 `yeaft-stats` 共用 `stats/tool-usage.v2.json`；旧版只读写 `stats/tool-usage.json`，降级期间看不到新版新增数据，也不会覆写新版统计。显式传给 `ToolUsageStats` 的自定义 `path` 同样表示旧文件名，新文件在扩展名前加 `.v2`。普通 CLI 查询只读，路径始终显示新版文件名；`--reset` 显式删除两个文件（应先停止使用该实例的写入进程）。
- 升级时读取旧累计，并保留预修复版已经写入旧文件的分类字段（如果尚未被旧版清除）。每个工具的已导入旧累计检查点与新版数据一同原子保存；再次升级只导入可辨认的单调增量，计为旧口径，不推算分类、日期或跳过。旧文件缺失或损坏不抹除已提交的数据；检测到累计回退后不再导入该工具的旧流，旧格式没有代际标记，未观察到的重置无法与正常增长可靠区分。
- 项目规则复核针对工作区写入，而不是所有有副作用的工具。EnterWorktree、CloseAgent 等生命周期调用不因空路径触发虚假复核；Bash 命令文本不作为文件路径。未知扩展工具及不在精确只读白名单内的 Bash 仍保守处理，真实 FileEdit/FileWrite/ApplyPatch 写入及同批次隔离不放宽。规则选择元数据变化、但模型已看到的正文未变时，不制造一次失败重试。
- `ViewImage` 复用附件读取的 Session ownership、符号链接和大小边界，允许读取当前 Session 在实例目录下的附件，不把整个实例的 Session 根目录加入白名单。项目图片与宿主显式 allowlist 的既有契约保持；缺失文件、其他 Session 和访问拒绝仍是真实失败。
- WebSearch/WebFetch 的 deadline 同时约束请求和响应体读取，并合并调用方取消信号；搜索取消后不再尝试其他 backend。后端明确返回的零结果是成功；bot challenge、未知 HTML 和外部 HTTP 拒绝不能伪装成零结果。
- 网页证据账本仅属于当前 query，跨 loop 共享、跨用户 turn/Session/子 Engine 不复用。共享进行中的相同请求；成功结果按 URL、响应模式和长度预算复用。WebFetch 确认收到 401/403/404/410 后，本轮同一 URL 复用原 HTTP 错误（明确没有再发请求），换输出格式不会改变访问结果；503、取消和其他失败不缓存。URL 忽略 fragment，但保留查询参数；用户要求轮询实时状态时，`polling: true` 绕过已完成结果复用。搜索只 trim 首尾空白，不合并大小写、C++、site:、否定词或引号变体；相似查询只提示证据缺口，不强制阻断。
- 401/403 提示只针对具体 URL，不封锁整台 host。重复研究给出有界收敛提示，不增加默认硬预算或新的摘要 LLM。外部访问限制仍如实返回，不绕过认证、反爬或服务商限制。
- 地图展示使用 provider-specific 契约：OSM 仅需 `{ provider: 'openstreetmap' }`，由浏览器生成官方 embed；Google 必须提供官方 `pb` share URL。合法旧 OSM embed 规范化为 provider-only，任意或携带凭据的 URL 仍拒绝。

## 验收重点

- 默认无累计预算，显式预算仍准确终止且保留有界收尾机会。
- 工具失败不制造相同参数重试链；相对路径在前台和后台执行中一致。
- 状态查询不会搬运大型日志；结果和原始日志仍可追溯。
- 过时 patch、多文件后段失败和越界不会写文件；有效 patch 保留换行语义。
- 大日志不会意外终止命令，取消/超时仍然生效，输出首尾在字节预算内且不破坏 UTF-8。

这些是机制改进，不是同任务 A/B 节省比例的证明；实际成本还需结合请求次数、未缓存输入、输出和验收质量观察。
