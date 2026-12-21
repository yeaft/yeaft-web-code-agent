# CLI 单次交付耗时与缓存诊断

适用于不带 `--session-id`、文本输入、`--output-format stream-json` 的原生 CLI。此模式为本次输入生成新 Session ID，不为不存在的前序轮次启动相关历史索引构建。当前轮消息仍持久化；需要回传的后台任务仍按原生命周期等待。指定已有 Session 或使用多轮 JSONL 输入时保留历史召回。

未指定 Session 的单次文本输入（普通输出或 JSONL 输出）默认不下载安装 `rg`、`fd` 和 `dust`。已有工具仍可用，受管 `rg` 仍须校验并隔离后才加入 PATH。缺少工具时，原生 `Grep`、`Glob`、`DiskUsage` 使用 Node 回退，不会改写 Bash 命令。脚本需要在冷启动时自动安装可显式设置 `YEAFT_SKIP_MANAGED_CLI_INSTALLS=false`；`true` 仍禁用安装。常驻 Agent、REPL、指定 Session 和多轮输入保留原策略。模型目录的缓存与刷新不受该开关影响。

## 定位慢在哪一段

在 CLI 进程设置 `YEAFT_CLI_TIMING=1`，使用独立的 `YEAFT_DIR` 和测试配置。沿用 `<yeaftDir>/perf-traces/YYYY-MM-DD.jsonl`，关闭 `telemetry.enabled` 时不写。用 stdout 的 `session_id` 匹配 `traceId`，按 `monotonicMs` 计算同一进程内的间隔。诊断不向 stdout 增加帧。不要共享整个数据目录或原始轨迹。

| 区间 | 含义 |
| --- | --- |
| 进程启动 → `cli.ready` | `durationMs` 是相对进程启动的毫秒数；`detail.entryMs` 包含模块加载，`catalogReadyMs`、`rgReadyMs` 为就绪检查点，不能当独立时长相加。 |
| `llm.request_start` → `llm.dispatch` | 上下文、工具和请求准备；兼容回退可能有多次 HTTP 派发。 |
| `llm.dispatch` → `llm.first_event` / `llm.first_text` → `llm.request_complete` | 首事件不等于首段可见文本。纯工具请求可能只有 `llm.first_tool_call`。失败看 `llm.request_error` 或 `llm.request_abort`。 |
| `tool.complete` | `durationMs` 为工具自身用时；并行工具存在重叠，不直接累加推算调度开销。 |
| 末次 `llm.request_complete` → `cli.result` → `cli.shutdown` → `cli.exit` | 分别定位终态生成、任务排空与资源释放、仍持有进程的句柄。后三项的 `durationMs` 也相对进程启动。`cli.result` 表示根结果已交给输出流，不保证外部读者已收到；被强杀时尾部缓冲和退出事件可能缺失。 |

## 评测口径

- 交付成绩以执行器记录为准。不要在文本增量、文件写入或 usage 到达时提前判成功；保留 `result`、退出码、首轮超时与独立验收结果。
- Docker Desktop 下，将客户端代码和依赖预先放入各自的镜像只读层，在相同 CPU/内存配额下计时。不要只给其中一侧从 Windows bind mount 加载数百个模块。记录镜像、版本、冷/热状态与是否启用辅助工具安装，不把环境差异算成引擎改进。
- 按模型、场景和冷/热状态拆分首次请求与后续请求。`llm.request_complete.detail.totalInputTokens` 含缓存，`cacheReadTokens` 是缓存读取；汇总命中率用读取总和除以输入总和，不平均各次百分比。供应商缺报时以独立回执核对，不把零默认值视作已验证。子 Agent、重试和失败请求不能只靠根轮完成事件计费。
- 人类场景的共用规则先于领域正文；不同 Session 的缓存键仍隔离。可以用 `YEAFT_TEST_PREFIX_METRICS=1` 跑 `npm run test:focus -- test/agent/yeaft/provider-continuity.test.js` 观察离线请求的相同字节数。该指标不是 token 数，更不是供应商实测命中率。
