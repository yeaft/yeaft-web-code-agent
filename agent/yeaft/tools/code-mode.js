import { defineTool } from './types.js';
import { isToolErrorOutput, toolErrorEffect } from './registry.js';
import { argsHashOf } from '../tool-folding/index.js';
import bash from './bash.js';
import fileRead from './file-read.js';
import applyPatch from './apply-patch.js';
import fileEdit from './file-edit.js';
import viewImage from './view-image.js';

// A finite instruction set, not a JS sandbox. No interpolation of tool output
// into subsequent commands, ambient capabilities, recursion or shared state.
const string = { type: 'string', minLength: 1 };
const variants = [
  [fileRead, { file_path: string, contains: string }, ['file_path']],
  [fileEdit, { file_path: string, old_string: string, new_string: { type: 'string' } }],
  [applyPatch, { patch: string }],
  [bash, { command: string }],
  [viewImage, { file_path: string }],
];
const instructions = variants.map(([tool, fields, required = Object.keys(fields)]) => ({
  type: 'object', additionalProperties: false,
  properties: { op: { type: 'string', enum: [tool.name] }, ...fields }, required: ['op', ...required],
}));
const readPlan = input => Array.isArray(input?.steps) && input.steps.every(step => step?.op === 'FileRead');

function compile(input, id) {
  const steps = input?.steps;
  if (!Array.isArray(steps) || steps.length < 2 || steps.length > 6 || Object.keys(input).length !== 1) {
    throw new Error('Expected 2–6 steps.');
  }
  if (!readPlan(input) && !/^(?:(?:ApplyPatch|FileEdit) )?Bash(?: ViewImage)?$/.test(steps.map(s => s?.op).join(' '))) {
    throw new Error('Expected FileRead steps or [ApplyPatch or FileEdit →] Bash [→ ViewImage].');
  }
  let bytes = 0;
  return steps.map((step, index) => {
    const kind = variants.findIndex(([tool]) => tool.name === step?.op);
    const schema = instructions[kind];
    if (!schema || !schema.required.every(k => Object.hasOwn(step, k)) || !Object.entries(step).every(([k, v]) => {
      bytes += typeof v === 'string' ? Buffer.byteLength(v) : 0;
      return Object.hasOwn(schema.properties, k) && typeof v === 'string' && !v.includes('\0')
        && (!schema.properties[k].minLength || v.length > 0) && bytes <= 65536;
    })) throw new Error(`Invalid fields or program too large at step ${index + 1}.`);
    const { op, contains, ...args } = step;
    return { tool: variants[kind][0], contains, call: { id: `${id}:${index + 1}`, name: op, input: args } };
  });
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
    if (scope.prior?.has(`${call.name}:${argsHashOf(call.input)}`)) throw new Error(`${call.name} already ran before retry.`);
  };
  try {
    const program = compile(input, ctx.currentToolCall().id);
    program.forEach(check); // No writes if a later capability is missing.
    for (const step of program) {
      const { call, tool, contains } = step;
      await scope.checkpoint?.();
      ctx.signal?.throwIfAborted();
      check(step);
      if (!scope.canContinue(!tool.isReadOnly(call.input))) throw new Error('Batch stopped: review workspace rules and state before proceeding.');
      let output;
      let isError = true;
      try {
        const child = scope.context(call);
        // A filtered or bounded excerpt is not proof the model saw the entire range.
        if (call.name === 'FileRead') child.fileReadObservations = null;
        output = await scope.registry.execute(call.name, call.input, child);
        isError = isToolErrorOutput(output);
      } catch (error) {
        output = `Error: ${error.message}`;
        if (error.fatalToolTimeout) throw error;
      } finally {
        const readOnly = tool.isReadOnly(call.input);
        if (!readOnly && (!isError || toolErrorEffect(output) !== 'none')) errorEffect = 'unknown';
        scope.progress.observe({ call, output, isError, readOnly });
        if (!readOnly && !isError) scope.completed?.add(`${call.name}:${argsHashOf(call.input)}`);
      }
      if (call.name === 'ViewImage' && !isError) {
        // Only the final, authenticated ViewImage result can supply binary parts.
        return JSON.stringify({ ...JSON.parse(output), results: [...results, { op: call.name, ok: true }] });
      }
      results.push({ op: call.name, ok: !isError, output: excerpt(output, isError ? null : contains) });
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
    en: 'Experimental bounded program, 2–6 steps. Use [FileEdit or ApplyPatch →] foreground Bash [→ ViewImage], or multiple FileRead steps with optional literal line filter contains. Stops on error, no rollback. Each text result capped at 4096 chars. No JS or variable expansion between steps.',
    zh: '实验性受限编排，2–6 步。可先 FileEdit 或 ApplyPatch，再前台 Bash，最后可 ViewImage；或多次 FileRead，用 contains 按字面量筛行。失败即停，不回滚。每步文本最多 4096 字符。不执行 JS，不在步骤间插值。',
  },
  parameters: { type: 'object', properties: { steps: { type: 'array', minItems: 2, maxItems: 6, items: { anyOf: instructions } } }, required: ['steps'] },
  isReadOnly: readPlan,
  isDestructive: input => !readPlan(input),
  timeoutMs: 0, // Each finite step owns its timeout. Never detach a still-running chain on an outer timer.
  execute,
});
