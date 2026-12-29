/**
 * bash.js — Execute shell commands.
 *
 * Spawns a child process to run shell commands with timeout, output
 * truncation, working directory support, and cancellation via AbortSignal.
 *
 * The tool name remains Bash for wire compatibility. Internally it uses the
 * platform default shell: POSIX shell on Linux/macOS, PowerShell/cmd on Windows.
 */

import { defineTool } from './types.js';
import { existsSync, statSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { stripVTControlCharacters } from 'node:util';
import { buildShellInvocation, getRuntimePlatformInfo } from '../runtime-platform.js';
import {
  wrapInvocationInSystemdUserScope,
  wrapInvocationInSystemdUserService,
} from '../systemd-scope.js';
import { runProcess } from './process-runner.js';
import { bashNetworkFailure } from './bash-network-failure.js';
import { TASK_RESULT_DELIVERY } from '../tasks/store.js';

export { buildShellInvocation, runCommand as runShellCommand };

/** Max output size in bytes before truncation (256 KB). */
const MAX_OUTPUT = 256 * 1024;

/** Default timeout in ms (2 minutes). */
const DEFAULT_TIMEOUT_MS = 120_000;

/** Max timeout in ms (10 minutes). */
const MAX_TIMEOUT_MS = 600_000;
const LINUX_NAMESPACE_HELPER = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'linux-process-namespace.js',
);
const RUN_PROCESS_OVERRIDE = Symbol('runProcessOverride');
const linuxNamespaceSupportCache = new Map();
const UNSHARE_PROBE_TIMEOUT_MS = 3000;
const UNCONTAINED_LINUX_CLEANUP_WARNING =
  'Foreground Bash ran without Linux systemd or PID-namespace containment; detached descendants may still be running.';

function getExecutableCacheKey(filePath) {
  try {
    const stat = statSync(filePath);
    return `${filePath}:${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

/**
 * Asynchronously probe whether unprivileged user+PID namespaces via
 * linux-process-namespace.js work in the current environment (e.g. Docker
 * default seccomp and restricted AppArmor profiles block unshare(2) even when
 * /usr/bin/unshare exists).
 *
 * Honors `signal` cancellation without poisoning the cache and bounds hangs
 * via detached process-group teardown.
 *
 * @param {{ env?: NodeJS.ProcessEnv, unsharePath?: string, signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<boolean>}
 */
export async function canUseLinuxProcessNamespace({
  env = process.env,
  unsharePath = env.YEAFT_UNSHARE_PATH || '/usr/bin/unshare',
  signal,
  timeoutMs = UNSHARE_PROBE_TIMEOUT_MS,
} = {}) {
  if (signal?.aborted) {
    const err = new Error(
      signal.reason instanceof Error ? signal.reason.message : 'The operation was aborted',
    );
    err.name = 'AbortError';
    throw err;
  }
  if (env.YEAFT_DISABLE_UNSHARE === '1') return false;
  if (!unsharePath) return false;
  const cacheKey = getExecutableCacheKey(unsharePath);
  if (!cacheKey) return false;
  if (linuxNamespaceSupportCache.has(cacheKey)) {
    return linuxNamespaceSupportCache.get(cacheKey);
  }
  let supported = false;
  let timedOut = false;
  try {
    const probeTimeout = Math.max(200, Math.min(timeoutMs || UNSHARE_PROBE_TIMEOUT_MS, UNSHARE_PROBE_TIMEOUT_MS));
    const result = await runProcess(
      process.execPath,
      [LINUX_NAMESPACE_HELPER, '--', 'sh', '-c', 'true'],
      {
        env: { ...env, YEAFT_UNSHARE_PATH: unsharePath },
        signal,
        timeoutMs: probeTimeout,
        maxBytes: 1024,
        requireExitConfirmation: false,
        platform: 'linux',
      },
    );
    timedOut = result.timedOut === true;
    supported = !timedOut && result.code === 0;
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) throw err;
    supported = false;
  }
  // Avoid caching transient probe timeouts indefinitely; definite success or
  // fast kernel/permission denial (e.g. EPERM) is cached per binary identity.
  if (!timedOut) {
    linuxNamespaceSupportCache.set(cacheKey, supported);
  }
  return supported;
}

let foregroundRunSeq = 0;

function nextForegroundUnitId() {
  foregroundRunSeq += 1;
  return `foreground-${Date.now()}-${process.pid}-${foregroundRunSeq}`;
}

/**
 * Run a command in a child process.
 * @returns {Promise<{ stdout: string, stderr: string, exitCode: number, timedOut: boolean, truncated?: boolean, terminationError: string | null }>}
 */
async function runCommand(command, { cwd, timeout, signal, runtimePlatform, runProcessImpl = runProcess }) {
  const platform = runtimePlatform || getRuntimePlatformInfo();
  const env = { ...process.env, TERM: 'dumb', FORCE_COLOR: '0' };
  const baseInvocation = buildShellInvocation(command, { runtimePlatform: platform });
  const unitId = nextForegroundUnitId();
  let invocation = wrapInvocationInSystemdUserScope(baseInvocation, {
    runtimePlatform: platform,
    env,
    scopeId: unitId,
  });
  if (platform.isLinux && !invocation.systemdControl) {
    invocation = wrapInvocationInSystemdUserService(baseInvocation, {
      runtimePlatform: platform,
      env,
      cwd,
      unitId,
    });
  }
  let linuxProcessTreeContained = !platform.isLinux || Boolean(invocation.systemdControl);
  if (platform.isLinux && !invocation.systemdControl) {
    const unsharePath = env.YEAFT_UNSHARE_PATH || '/usr/bin/unshare';
    if (await canUseLinuxProcessNamespace({ env, unsharePath, signal, timeoutMs: timeout })) {
      invocation = {
        command: process.execPath,
        args: [LINUX_NAMESPACE_HELPER, '--', baseInvocation.command, ...(baseInvocation.args || [])],
        family: baseInvocation.family,
        systemdControl: null,
      };
      linuxProcessTreeContained = true;
    }
  }
  let result;
  if (signal?.aborted) {
    try { invocation.cleanup?.(); } catch {}
    const err = new Error(
      signal.reason instanceof Error ? signal.reason.message : 'The operation was aborted',
      signal.reason !== undefined ? { cause: signal.reason } : undefined,
    );
    err.name = 'AbortError';
    throw err;
  }
  try {
    result = await runProcessImpl(invocation.command, invocation.args, {
      cwd,
      env,
      signal,
      timeoutMs: timeout,
      maxBytes: MAX_OUTPUT,
      outputLimitAction: 'head-tail',
      requireExitConfirmation: true,
      systemdScope: invocation.systemdControl,
      onSettled: invocation.cleanup || null,
      platform: platform.platform,
    });
  } catch (err) {
    if (!linuxProcessTreeContained && (err?.name === 'AbortError' || signal?.aborted)) {
      const baseMsg = typeof err?.message === 'string' && err.message
        ? err.message
        : 'The operation was aborted';
      const wrappedMsg = baseMsg.includes(UNCONTAINED_LINUX_CLEANUP_WARNING)
        ? baseMsg
        : `${baseMsg} (${UNCONTAINED_LINUX_CLEANUP_WARNING})`;
      const abortErr = new Error(wrappedMsg, { cause: err });
      abortErr.name = 'AbortError';
      abortErr.terminationConfirmed = false;
      abortErr.terminationError = UNCONTAINED_LINUX_CLEANUP_WARNING;
      throw abortErr;
    }
    throw err;
  }
  const terminationError = result.terminationError
    || (result.timedOut && !linuxProcessTreeContained ? UNCONTAINED_LINUX_CLEANUP_WARNING : null);
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.code,
    timedOut: result.timedOut,
    truncated: result.truncated,
    terminationError,
  };
}

// Advisory only: command text is not a complete PowerShell AST, and a real
// command failure can have the same exit code. Never rewrite or replay it.
function shellFailureHint(command, platform, result) {
  if (result.timedOut || result.terminationError || ![1, 127].includes(result.exitCode)) return undefined;
  // Match colored terminal diagnostics without modifying the captured output.
  const diagnostic = stripVTControlCharacters(result.stderr ?? '');
  if (result.exitCode === 127 && platform.shellFamily === 'posix'
      && /: [\w./+-]+: (?:command )?not found\s*$/m.test(diagnostic)) {
    return 'A command appears unavailable. Prefer installed alternatives; if uncertain, use command -v for the remaining candidates together. Check partial effects before retrying.';
  }
  if (result.exitCode !== 1) return undefined;
  if (/^ModuleNotFoundError: No module named ['"][\w.]+['"]\s*$/m.test(diagnostic)) {
    return 'Check the active Python environment. For optional top-level modules use importlib.util.find_spec in one pass, then prefer available libraries. Do not assume a missing import needs installation.';
  }
  if (!result.stdout?.trim() && !result.stderr?.trim()
      && /^(?:rg|git[ \t]+grep)[ \t]+[\w./:@= \t-]+$/.test(command.trim())) {
    return 'Exit 1 can mean no matches, not proof of a successful search. Prefer Grep for workspace searches; check the pattern and path before retrying.';
  }
  if (platform.shellFamily !== 'powershell') return undefined;
  if (/CategoryInfo\s*:\s*ParserError\b/i.test(diagnostic)) {
    return 'Check PowerShell syntax: avoid Bash brace expansion, heredocs and && in Windows PowerShell. Use separate arguments and explicit exit checks; inspect side effects before retrying.';
  }
  if (!result.stdout?.trim() || result.stderr?.trim()) return undefined;
  const stages = command.matchAll(/\|[^\S\r\n]*(?:Select-Object|select)\b([^|;'"`\r\n]*)(?=[|;\r\n]|$)/gi);
  for (const [, args] of stages) {
    if (/(?:^|\s)-First(?=\s|:|$)/i.test(args) && !/(?:^|\s)-Wait(?=\s|:|$)/i.test(args)) {
      return 'PowerShell Select-Object -First may have stopped the upstream command early. This does not prove the command succeeded. For a finite read-only check, prefer the upstream command’s own limit (for example git log -1), or add -Wait. Inspect any side effects before retrying.';
    }
  }
  return undefined;
}

const bashTool = defineTool({
  name: 'Bash',
  description: {
    en: `Run a non-interactive command in the Agent cwd and shell (see runtime_platform; PowerShell or cmd on Windows). No stdin. Timeout: 2 min default, 10 min max. stdout/stderr separately retain head and tail (256KB each); output limits do not stop commands. For full logs use background tasks.
- In PowerShell prefer native limits (git log -1) or Select-Object -First N -Wait for finite external commands to avoid stopping upstream early.
- Prefer absolute paths and installed tools. Combine short checks, preserve failure status and reuse valid results until relevant state changes.
- For repeated builds or benchmarks reuse scripts. If allowed, write one parameterized helper in a private temp directory outside the deliverable. Vary arguments or make small edits, avoid secrets and clean up after the last run.
- Keep short dependent checks and start/check/test/cleanup flows foreground. Don't chain slow independent checks or race shared outputs. Check termination and cleanup status before retrying.
- Use background=true for longer finite jobs or parallel work. When automatic delivery is promised, continue independent work or end your response to wait; don't poll or call WaitTask just to collect results. For dev servers and watchers set both background=true and persistent=true; exits won't wake the model.`,
    zh: `执行 Shell 命令并返回输出。

用于运行 CLI 命令、脚本和系统操作。

使用指南：
- 命令在工作目录中执行（上下文中的 cwd）
- PowerShell 优先用 CLI 自带的输出限制（例如用 git log -1，不接 Select-Object -First 1）。对会自行结束的外部命令必须用管道时，加 -Wait，避免提前结束上游命令。
- 默认超时 2 分钟（最大 10 分钟）
- 大输出有界保留首尾（每个流 256KB），不因输出上限终止命令；需要持久完整日志时使用后台任务
- 优先用绝对路径和已有工具。合并短检查，保留失败状态；相关状态未变化时复用有效验证结果。
- 反复构建、压测优先复用已有脚本；允许时可在交付范围外的私有临时目录写一次参数化脚本，只改参数或局部逻辑，保留失败状态，不写密钥，用完清理。
- 避免交互式命令（不支持 stdin）
- 短时的“启服 + 探活 + 测试/压测 + 清理”优先在单条前台命令内闭环（按当前 shell 的方式清理），避免拆成后台任务反复轮询日志
- 短且有依赖的检查用前台，独立慢检查不要串成一条命令，也不要并发写同一产物。耗时较长或可并行执行的一次性测试、构建、基准测试使用 background=true；如果启动结果标明会自动回传，先做其他独立工作，或结束当前回复等待，不要为收结果调用 WaitTask 或轮询。
- 开发服务器、watcher 等常驻进程同时设置 background=true 和 persistent=true，退出不唤回模型。
- 前台命令的超时和清理状态会返回给你；由你决定检查、重试、停止或改用后台任务
- stderr 单独捕获并包含在结果中`
  },
  descriptionByProtocol: {
    anthropic: {
      en: `Run a non-interactive command in the Agent cwd and shell (see runtime_platform; PowerShell or cmd on Windows). No stdin. Timeout: 2 min default, 10 min max. stdout/stderr are captured separately with bounded head/tail.
In PowerShell prefer CLI-native output limits (e.g. git log -1), or use Select-Object -First N -Wait for finite external commands.
Put independent read-only tool calls in the same response. Combine related shell checks in one command when no model decision is needed between steps. For verification, run focused assertions for the requested behavior, not just diagnostic prints; preserve exit status and show only useful evidence.
For repeated builds or benchmarks reuse scripts; if allowed, write a private temporary helper outside the deliverable once, vary arguments, preserve failures and clean up. Never embed secrets.
Keep short dependent checks and start/check/test/cleanup flows foreground. Don't chain slow independent checks or race shared outputs. Use background=true for longer finite jobs or concurrent work; when automatic delivery is promised, continue independent work or end your response to wait without polling. Set background=true and persistent=true for dev servers or watchers that must not wake the model. Inspect termination status before retrying.`,
      zh: `在 Agent 的工作目录用当前 Shell 执行命令（见 runtime_platform；Windows 使用 PowerShell 或 cmd）。不支持 stdin；默认超时 2 分钟、最多 10 分钟；分别保留 stdout/stderr 的头尾。
PowerShell 优先使用命令自带的输出限制（例如 git log -1）；对会自行结束的外部命令用 Select-Object -First N 时加 -Wait。
同一轮发出彼此独立的只读工具调用。不需要模型在中间做决定时，把相关 Shell 检查合在一条命令里。验证时用针对用户要求的断言，而不是只打印诊断信息；保留退出状态，只输出有用证据。
反复构建、压测复用脚本；允许时可在交付范围外的私有临时目录写一次脚本，只改参数，保留失败状态，不写密钥，用完清理。
短且有依赖的检查和启服、探活、测试、清理闭环用前台。独立慢检查不要串成一条命令，也不要并发写同一产物。耗时较长或可并行的一次性任务用 background=true；如果会自动回传结果，先做其他独立工作或结束当前回复等待，不要轮询。开发服务器或 watcher 同时设置 background=true 和 persistent=true，退出不唤回模型；超时后先确认进程清理状态再重试。`,
    },
  },
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: {
          en: 'Use the Agent OS shell. Prefer Grep for workspace searches (rg exits 1 on no matches). In PowerShell use native limits or Select-Object -First N -Wait on finite queries.',
          zh: '使用 Agent 系统 Shell。搜代码优先 Grep（rg 无匹配会退出 1）。PowerShell 有限查询优先用命令自身的输出限制或 Select-Object -First N -Wait。',
        },
      },
      cwd: {
        type: 'string',
        description: {
          en: 'Working directory; relative paths resolve against engine cwd',
          zh: '命令工作目录；相对路径以引擎当前目录为基准',
        },
      },
      timeout_ms: {
        type: 'number',
        description: {
          en: `Timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS}, max: ${MAX_TIMEOUT_MS})`,
          zh: `超时时间，单位毫秒（默认 ${DEFAULT_TIMEOUT_MS}，最大 ${MAX_TIMEOUT_MS}）`,
        },
      },
      background: {
        type: 'boolean',
        description: {
          en: 'Return a taskId and log path immediately. A finite job reports completion automatically where supported.',
          zh: '立即返回 taskId 和日志路径。支持结果唤回的环境中，一次性任务完成后会自动回传。',
        },
      },
      persistent: {
        type: 'boolean',
        description: {
          en: 'With background=true, detach a long-lived service (dev server or watcher) without waking the model on exit. Default: false.',
          zh: '与 background=true 一起用于开发服务器、watcher 等常驻服务；退出不唤回模型。默认 false。',
        },
      },
      taskTitle: {
        type: 'string',
        description: {
          en: 'Human-readable title for the background task',
          zh: '后台任务的人类可读标题',
        },
      },
    },
    required: ['command'],
  },
  errorOutput: 'json-error-envelope',
  // Foreground Bash owns a bounded timeout and process-tree cleanup state
  // machine. A second ToolRegistry timer can preempt that cleanup and turn an
  // owned exit 124 into a fatal orphan, so it must stay disabled for this tool.
  timeoutMs: 0,
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  // A detached shell task can write after this tool has returned. Once one is
  // launched, same-query filesystem reads must execute instead of reusing a
  // snapshot captured before the task's eventual mutation.
  mayMutateWorkspaceAfterReturn: input => input?.background === true,
  isDestructive: (input) => {
    if (!input?.command) return false;
    const cmd = input.command.toLowerCase();
    return cmd.includes('rm ') || cmd.includes('rmdir') ||
           cmd.includes('remove-item') || cmd.startsWith('del ') || cmd.includes(' del ') ||
           cmd.includes('git reset --hard') || cmd.includes('git clean') ||
           cmd.includes('dd ') || cmd.includes('mkfs') || cmd.includes('format ') ||
           cmd.includes('> /dev/') || cmd.includes('chmod 000');
  },
  async execute(input, ctx) {
    const { command, cwd: inputCwd, timeout_ms, background = false, persistent = false, taskTitle } = input;
    // Only these preflight errors are known to have had no effect. Once a
    // runner is invoked, even a thrown exception can follow a real launch.
    const reject = error => JSON.stringify({ error, code: 'invalid_arguments', errorEffect: 'none' });
    if (typeof command !== 'string' || !command.trim()) return reject('command is required');
    if (inputCwd != null && typeof inputCwd !== 'string') return reject('cwd must be a string');
    if (typeof background !== 'boolean') {
      return reject('background must be a boolean');
    }
    if (typeof persistent !== 'boolean' || (persistent && !background)) {
      return reject('persistent must be a boolean and requires background=true when enabled');
    }

    // Resolve working directory
    const cwd = resolve(ctx?.cwd || process.cwd(), inputCwd || '.');

    if (!existsSync(cwd)) {
      return reject(`Working directory does not exist: ${cwd}`);
    }

    // Clamp timeout
    const timeout = Math.min(Math.max(timeout_ms || DEFAULT_TIMEOUT_MS, 1000), MAX_TIMEOUT_MS);
    const runtimePlatform = ctx?.runtimePlatform || getRuntimePlatformInfo();

    if (background) {
      if (typeof ctx?.taskManager?.startShellTask !== 'function') {
        return JSON.stringify({ error: 'background tasks are unavailable in this runtime', errorEffect: 'none' });
      }
      ctx.signal?.throwIfAborted();
      try {
        // If the runtime cannot deliver completion, keep manual collection;
        // parking the turn in such a host would make the result unreachable.
        const reenter = !persistent && ctx.canDeliverShellTaskResult === true
          && typeof ctx.registerAsyncTask === 'function';
        const task = ctx.taskManager.startShellTask({
          command,
          cwd,
          sessionId: ctx.sessionId || 'default',
          ownerVpId: ctx.currentVpId || null,
          title: taskTitle || command.slice(0, 120),
          runtimePlatform,
          resultDelivery: reenter ? TASK_RESULT_DELIVERY.MODEL_REENTRY : TASK_RESULT_DELIVERY.STATUS_ONLY,
          source: {
            threadId: ctx.threadId || 'main',
            ...(ctx.causalRootId ? { causalRootId: ctx.causalRootId } : {}),
            ...(ctx.userTurnId ? { userTurnId: ctx.userTurnId } : {}),
            ...(ctx.queryTurnId ? { turnId: ctx.queryTurnId } : {}),
            ...(ctx.sceneId ? { sceneId: ctx.sceneId } : {}),
            // Bind late continuation to the Session workspace, not a tool's
            // optional per-command working directory override.
            ...(reenter ? { workDir: resolve(ctx.cwd || process.cwd()) } : {}),
          },
        });
        if (reenter) ctx.registerAsyncTask(task.id);
        const nextSteps = reenter
          ? 'The exit status and a log tail will be delivered automatically. Continue independent work or end your response to wait without polling. Do not claim success before the result arrives.'
          : 'The task is detached and will not wake the model on exit. Use ReadTaskLog for output, WaitTask only if bounded waiting is needed, or CancelTask to stop it.';
        return `Started background task ${task.id}.\nWorking directory: ${cwd}\nStatus: ${task.status}\nLog: ${task.log?.path || ''}\n${nextSteps}`;
      } catch (err) {
        throw new Error(err?.message || String(err));
      }
    }

    try {
      const result = await runCommand(command, {
        cwd,
        timeout,
        signal: ctx?.signal,
        runtimePlatform,
        runProcessImpl: ctx?.[RUN_PROCESS_OVERRIDE] || runProcess,
      });

      // Format output similar to Claude Code
      const parts = [];
      if (result.stdout) parts.push(result.stdout);
      if (result.stderr) parts.push(`STDERR:\n${result.stderr}`);
      if (result.truncated) parts.push('[Captured output truncated; command exit/timeout status is reported separately. Use a background task for a durable log.]');
      if (result.timedOut) parts.push(`\n(Command timed out after ${timeout}ms)`);
      // runProcess resolves after close/owned cleanup, or reports an explicit
      // terminationError. A missing exit code is not confirmed exit evidence.
      const terminationConfirmed = !result.terminationError && Number.isInteger(result.exitCode);
      if (!terminationConfirmed) {
        parts.push([
          `WARNING: ${result.terminationError || 'No confirmed process exit code was captured.'}`,
          'Process-tree termination could not be confirmed. The command may still be running.',
          'Inspect or stop it before retrying or launching another command; use background=true only after resolving its lifecycle.',
        ].join('\n'));
      }
      if (result.timedOut || !terminationConfirmed) {
        ctx?.requestToolBatchBarrier?.({
          kind: result.timedOut ? 'owned_timeout' : 'exit_unconfirmed',
          message: [
            result.timedOut ? 'The foreground Bash command timed out.' : 'The foreground Bash command did not report a confirmed exit.',
            ...(!terminationConfirmed ? ['Process-tree termination could not be confirmed.'] : []),
            'Return this result to the model before executing another tool call from the same batch.',
          ].join(' '),
        });
      }

      const output = parts.join('\n');
      if (result.exitCode !== 0 || result.timedOut || !terminationConfirmed) {
        const failureType = result.timedOut
          ? (terminationConfirmed ? 'timeout_confirmed' : 'timeout_unconfirmed')
          : terminationConfirmed ? 'exit_nonzero' : 'exit_unconfirmed';
        const exitCode = Number.isInteger(result.exitCode) ? result.exitCode : null;
        const hint = shellFailureHint(command, runtimePlatform, result);
        const networkFailure = hint ? undefined : bashNetworkFailure(command, result, ctx?.turnTools);
        return JSON.stringify({
          error: result.timedOut
            ? `Command timed out after ${timeout}ms${terminationConfirmed ? '' : '; process-tree termination was not confirmed'}.`
            : terminationConfirmed ? `Command exited with code ${exitCode}.` : 'Command termination was not confirmed; the command may still be running.',
          code: `bash_${failureType}`,
          errorEffect: 'unknown',
          failureType,
          exitCode,
          status: `Exit code: ${exitCode}${result.timedOut ? '; timed out' : ''}; termination ${terminationConfirmed ? 'confirmed' : 'unconfirmed'}`,
          workingDirectory: `Working directory: ${cwd}`,
          timedOut: result.timedOut === true,
          terminationConfirmed,
          terminationError: result.terminationError || null,
          cwd,
          output: output || '(no output)',
          hint,
          ...networkFailure,
          replaySafe: false,
        });
      }
      // A successful command may print application JSON containing `error`.
      // Do not let it masquerade as a tool-level failure envelope.
      let successfulOutput = output || '(no output)';
      try {
        if (JSON.parse(successfulOutput)?.error) successfulOutput = `Exit code: 0\n${successfulOutput}`;
      } catch { /* ordinary command output */ }
      return successfulOutput;
    } catch (err) {
      const msg = `${err?.message || String(err)} (working directory: ${cwd})`;
      let outErr = err;
      try {
        err.message = msg;
      } catch {
        // DOMException (e.g. from bare AbortController.abort()) has a read-only message getter.
        outErr = new Error(msg, { cause: err });
        if (err?.name) outErr.name = err.name;
        if (err?.terminationConfirmed !== undefined) outErr.terminationConfirmed = err.terminationConfirmed;
        if (err?.terminationError !== undefined) outErr.terminationError = err.terminationError;
      }
      if (outErr?.name === 'ProcessTerminationError') outErr.fatalToolTimeout = true;
      throw outErr;
    }
  },
});

export function createBashTool({ runProcessImpl = runProcess } = {}) {
  return {
    ...bashTool,
    execute(input, ctx) {
      return bashTool.execute(input, { ...ctx, [RUN_PROCESS_OVERRIDE]: runProcessImpl });
    },
  };
}

export default bashTool;
