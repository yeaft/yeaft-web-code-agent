import { defineTool } from './types.js';
import { isToolErrorOutput, toolErrorEffect } from './registry.js';
import bash from './bash.js';
import fileRead from './file-read.js';
import applyPatch from './apply-patch.js';
import fileEdit from './file-edit.js';
import viewImage from './view-image.js';

// A finite instruction set, not a JS sandbox. No interpolation of tool output
// into subsequent commands, ambient capabilities, recursion or cross-query state.
const string = { type: 'string', minLength: 1 };
const variants = [
  [fileRead, { file_path: string, contains: string }, ['file_path']],
  [fileEdit, { file_path: string, old_string: string, new_string: { type: 'string' } }],
  [applyPatch, { patch: string }],
  [bash, { command: string, save_as: string, use_script: string, old_string: string, new_string: { type: 'string' }, background: { type: 'boolean' } }, []],
  [viewImage, { file_path: string }],
];
const instructions = variants.map(([tool, fields, required = Object.keys(fields)]) => ({
  type: 'object', additionalProperties: false,
  properties: { op: { type: 'string', enum: [tool.name] }, ...fields }, required: ['op', ...required],
}));
const readPlan = input => Array.isArray(input?.steps) && input.steps.every(step => step?.op === 'FileRead');

// Resolve immutable references before any edit. Permission checks, the retry
// journal and the Bash executor all see the same expanded command.
function resolveScript({ command, save_as, use_script, old_string, new_string }, ctx) {
  if ((command != null) === (use_script != null)) throw new Error('Supply command or use_script, not both.');
  if ((old_string != null || new_string != null) && (!use_script || !old_string || new_string == null)) {
    throw new Error('Literal replacement requires use_script, old_string and new_string.');
  }
  if (!save_as && !use_script) return { command };
  if (!ctx.turnTools) throw new Error('Script storage unavailable.');
  const scripts = ctx.turnTools.scripts ??= new Map();
  let expanded = command;
  if (use_script) {
    const stored = scripts.get(use_script);
    if (!stored || stored.cwd !== ctx.cwd) throw new Error('Unknown script in this query and workspace.');
    expanded = stored.text;
    if (old_string) {
      const pos = expanded.indexOf(old_string);
      if (pos < 0 || expanded.lastIndexOf(old_string) !== pos) throw new Error('Expected exactly one literal match in script.');
      expanded = expanded.slice(0, pos) + new_string + expanded.slice(pos + old_string.length);
    }
  }
  if (!expanded.trim() || !expanded.isWellFormed() || Buffer.byteLength(expanded) > 65536) throw new Error('Invalid or oversized script.');
  if (save_as && (!/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(save_as) || scripts.has(save_as) || scripts.size >= 8)) {
    throw new Error('Use a fresh script name (letter then letters, numbers, _ or -; max 48 characters, 8 names per query).');
  }
  return { command: expanded };
}

function compile(input, id, ctx) {
  const steps = input?.steps;
  const singleScript = steps?.length === 1 && steps[0]?.op === 'Bash' && (steps[0].save_as || steps[0].use_script);
  if (!Array.isArray(steps) || (steps.length < 2 && !singleScript) || steps.length > 6 || Object.keys(input).length !== 1) {
    throw new Error('Expected 2–6 steps, or one Bash step saving or using a script.');
  }
  if (!readPlan(input) && !/^(?:(?:ApplyPatch|FileEdit) )?Bash(?: ViewImage)?$/.test(steps.map(s => s?.op).join(' '))) {
    throw new Error('Expected FileRead steps or [ApplyPatch or FileEdit →] Bash [→ ViewImage].');
  }
  let bytes = 0;
  return steps.map((step, index) => {
    const kind = variants.findIndex(([tool]) => tool.name === step?.op);
    const schema = instructions[kind];
    if (!schema || !schema.required.every(k => Object.hasOwn(step, k)) || !Object.entries(step).every(([k, v]) => {
      if (!Object.hasOwn(schema.properties, k)) return false;
      if (schema.properties[k].type === 'boolean') return typeof v === 'boolean';
      bytes += typeof v === 'string' ? Buffer.byteLength(v) : 0;
      return typeof v === 'string' && !v.includes('\0')
        && (!schema.properties[k].minLength || v.length > 0) && bytes <= 65536;
    })) throw new Error(`Invalid fields or program too large at step ${index + 1}.`);
    const { op, contains, ...args } = step;
    const childInput = op === 'Bash' ? resolveScript(args, ctx) : args;
    if (op === 'Bash' && args.background === true) {
      if (index !== steps.length - 1) throw new Error('Background Bash must be last. Inspect artifacts after completion.');
      if (!canDeliver(ctx)) throw new Error('Automatic background delivery unavailable. Use foreground Bash.');
      childInput.background = true;
      if (args.save_as || args.use_script) childInput.taskTitle = `CodeMode: ${args.save_as || args.use_script}`;
    }
    return { tool: variants[kind][0], contains, save: step.save_as, call: { id: `${id}:${index + 1}`, name: op, input: childInput } };
  });
}

function canDeliver(ctx) {
  return ctx.canDeliverShellTaskResult === true && typeof ctx.taskManager?.startShellTask === 'function'
    && typeof ctx.registerAsyncTask === 'function';
}

function excerpt(output, contains) {
  const text = contains ? output.split('\n').filter(line => line.includes(contains)).join('\n') : output;
  return text.length > 4096 ? `${text.slice(0, 2032)}\n[...truncated...]\n${text.slice(-2032)}` : text;
}

/** Engine supplies a per-call capability only for ordinary interactive queries.
 * Parent owns protocol pairing, image budget, cache invalidation and audit UI.
 * Children retain registry deadlines and are committed individually to retry guards.
 */
async function execute(input, ctx) {
  const scope = ctx.codeMode;
  if (!scope) throw new Error('Code Mode is unavailable in this execution context.');
  const results = [];
  let errorEffect = 'none';
  const fail = error => JSON.stringify({ error, results, errorEffect });
  const check = ({ tool, call }) => {
    if (scope.registry.get(call.name) !== tool || !scope.allowed(call)) throw new Error(`${call.name} is unavailable.`);
    const block = scope.progress.blocked(call);
    if (block) throw new Error(block);
    if (scope.prior?.has(scope.retryKey(call))) throw new Error(`${call.name} already ran before retry.`);
  };
  try {
    const program = compile(input, ctx.currentToolCall().id, ctx);
    program.forEach(check); // No writes if a later capability is missing.
    for (const step of program) {
      const { call, tool, contains } = step;
      await scope.checkpoint?.();
      ctx.signal?.throwIfAborted();
      check(step);
      if (!scope.canContinue(!tool.isReadOnly(call.input))) throw new Error('Batch stopped: review workspace rules and state before proceeding.');
      let output, taskId;
      let isError = true;
      const startedAt = performance.now();
      try {
        const child = scope.context(call);
        // A filtered or bounded excerpt is not proof the model saw the entire range.
        if (call.name === 'FileRead') child.fileReadObservations = null;
        if (call.input.background === true) {
          // Child ids have no provider/UI row. Bind delivery to the one visible call.
          child.registerAsyncTask = id => {
            taskId = id;
            ctx.registerAsyncTask(id);
          };
        }
        // Keep explicitly named text even for a failed build, never its output.
        if (step.save) ctx.turnTools.scripts.set(step.save, { cwd: ctx.cwd, text: call.input.command });
        output = await scope.registry.execute(call.name, call.input, child);
        isError = isToolErrorOutput(output);
      } catch (error) {
        output = `Error: ${error.message}`;
        if (error.fatalToolTimeout) throw error;
      } finally {
        const readOnly = tool.isReadOnly(call.input);
        if (!readOnly && (!isError || toolErrorEffect(output) !== 'none')) errorEffect = 'unknown';
        scope.progress.observe({ call, output, isError, readOnly });
        if (!readOnly && !isError) scope.completed?.add(scope.retryKey(call));
      }
      if (call.name === 'ViewImage' && !isError) {
        // Only the final, authenticated ViewImage result can supply binary parts.
        return JSON.stringify({ ...JSON.parse(output), results: [...results, { op: call.name, ok: true }] });
      }
      const result = { op: call.name, ok: !isError, ...(step.save && { saved: step.save }), output: excerpt(output, isError ? null : contains) };
      if (taskId) Object.assign(result, { taskId, status: 'started' });
      // Only suggest overlap for future independent checks; never detach a running step.
      if (call.name === 'Bash' && !call.input.background && step === program.at(-1) && canDeliver(ctx)
          && performance.now() - startedAt >= 15000 && !ctx.turnTools.backgroundHinted) {
        ctx.turnTools.backgroundHinted = true;
        result.hint = ctx.config?.language?.startsWith('zh')
          ? '下一项独立的一次性检查可在末步 Bash 设置 background:true。有依赖的检查保留前台。'
          : 'For the next independent finite check, set background:true on the last Bash step. Keep dependent checks in the foreground.';
      }
      results.push(result);
      if (isError) return fail(`${call.name} failed at step ${results.length}; remaining steps were not executed.`);
    }
    return JSON.stringify({ results });
  } catch (error) {
    if (error.fatalToolTimeout) throw error;
    return fail(error.message);
  }
}

export default defineTool({
  name: 'CodeMode',
  description: {
    en: 'Experimental bounded program, 2–6 steps. Use [FileEdit or ApplyPatch →] Bash [→ ViewImage]. For independent finite builds/tests, set background:true on the final Bash step instead of chaining slow checks. Launch is not success; continue independent work or end your response to await automatic results. Keep dependencies foreground. Or use multiple FileRead steps with optional literal line filter contains. Stops on error, no rollback. Each text result capped at 4096 chars. No JS or variable expansion between steps. A single Bash step may also run and save a non-sensitive command (save_as: fresh name, up to 8 per query, retained even on failure), or run use_script instead of command with an optional unique literal old_string/new_string edit. Each runs immediately; never replay side effects.',
    zh: '实验性受限编排，2–6 步。可先 FileEdit 或 ApplyPatch，再 Bash，最后可 ViewImage。独立的一次性构建或测试用末步 Bash 的 background:true，勿串起多个慢检查。启动不代表成功，继续独立工作或结束回复等待自动回传；有依赖时用前台。或多次 FileRead，用 contains 按字面量筛行。失败即停，不回滚。每步文本最多 4096 字符。不执行 JS，不在步骤间插值。也可单步 Bash 执行并用 save_as 保存非敏感命令（本轮最多 8 个新名称，失败仍保存），或用 use_script 替代 command，可用 old_string/new_string 做一次唯一字面替换。每次立即执行，勿重放副作用。',
  },
  parameters: { type: 'object', properties: { steps: { type: 'array', minItems: 1, maxItems: 6, items: { anyOf: instructions } } }, required: ['steps'] },
  isReadOnly: readPlan,
  mayMutateWorkspaceAfterReturn: input => input?.steps?.some(step => step?.op === 'Bash' && step.background === true),
  isDestructive: input => !readPlan(input),
  timeoutMs: 0, // Each finite step owns its timeout. Never detach a still-running chain on an outer timer.
  execute,
});
