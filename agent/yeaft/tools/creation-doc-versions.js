import { defineTool } from './types.js';

export const creationDocVersionsTool = defineTool({
  name: 'CreationDocVersions',
  description: {
    en: 'Trigger and manage Creation multi-model document version generation, side-by-side comparison candidates, model+effort presets, and reference context for the Creation linked to this Session. Use action="info" to inspect the linked Creation, saved model presets (default/last-used), remembered project reference files, and configured models. Use action="generate" to run 1–4 models in parallel on a document ("rewrite_doc", "rewrite_selection", or "draft_from_outline") — models default to the saved default/last-used preset if omitted, and project reference files can be injected with strict boundary isolation. Launches non-blocking by default so candidates stream live into the Creation Canvas, or pass waitForCompletion=true to wait for all candidates to settle and return summaries. Use action="list"/"get" to review candidates and action="save_version" to save a fused/edited draft as a new candidate version (never silently overwrites the live document). Use action="list_presets"/"save_preset"/"delete_preset" to manage reusable multi-model+effort presets.',
    zh: '在当前关联 Creation 的会话中触发和管理多模型文档版本生成、候选对照、模型+推理强度预设及参考上下文。action="info" 查看关联 Creation、已保存的默认/最近模型组合预设、记住的项目参考文件与可用模型；action="generate" 并行调用 1–4 个模型生成版本（支持 "rewrite_doc" 整篇改写、"rewrite_selection" 按选区改写、"draft_from_outline" 按大纲起稿），省略 models 时自动使用默认/最近预设，支持通过 referenceFiles 注入多个项目参考文件（严格边界隔离，不照抄不续写）；默认立即返回并在 Creation 画布实时流式展示，也可设 waitForCompletion=true 等全部模型完成后返回结果便于你点评或融合；action="list"/"get" 查看或读取候选正文；action="save_version" 将融合或修改稿存为新候选版本（绝不静默覆盖原文）；action="list_presets"/"save_preset"/"delete_preset" 管理常用多模型组合预设。',
  },
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['info', 'generate', 'list', 'get', 'save_version', 'continue', 'cancel', 'list_presets', 'save_preset', 'delete_preset'],
        description: {
          en: 'Operation to perform on the linked Creation document versions',
          zh: '要执行的文档版本操作类型',
        },
      },
      filePath: {
        type: 'string',
        maxLength: 1024,
        description: {
          en: 'Workspace-relative path to the target document (e.g. "chapters/ch03.md"). Required for generate, list, get, save_version, continue, cancel.',
          zh: '目标文档相对工作区路径（如 "chapters/ch03.md"），generate/list/get/save_version/continue/cancel 必填。',
        },
      },
      mode: {
        type: 'string',
        enum: ['rewrite_doc', 'rewrite_selection', 'draft_from_outline'],
        description: {
          en: 'Generation mode for action="generate" (defaults to "rewrite_doc", or "rewrite_selection" when selectionText/selectionStart is given)',
          zh: '生成模式（默认 "rewrite_doc"，传入 selectionText 或 selectionStart 时默认 "rewrite_selection"）',
        },
      },
      prompt: {
        type: 'string',
        maxLength: 16384,
        description: {
          en: 'Unified writing instruction, tone, pacing, or constraints shared by all models in the batch',
          zh: '发给所有并行模型的统一写作要求、语气、节奏或约束',
        },
      },
      outline: {
        type: 'string',
        maxLength: 131072,
        description: {
          en: 'Chapter/document outline when mode="draft_from_outline"',
          zh: 'mode="draft_from_outline" 时的章节大纲',
        },
      },
      selectionText: {
        type: 'string',
        maxLength: 65536,
        description: {
          en: 'Exact passage from filePath to rewrite in mode="rewrite_selection" (must match uniquely; include enough context if repeated)',
          zh: 'mode="rewrite_selection" 时要改写的原文片段（需在文档中唯一匹配）',
        },
      },
      selectionStart: {
        type: 'integer',
        minimum: 0,
        description: {
          en: 'Optional exact UTF-16 start offset in filePath for rewrite_selection',
          zh: '可选的精确起始字符偏移',
        },
      },
      selectionEnd: {
        type: 'integer',
        minimum: 1,
        description: {
          en: 'Optional exact UTF-16 end offset in filePath for rewrite_selection',
          zh: '可选的精确结束字符偏移',
        },
      },
      models: {
        type: 'array',
        maxItems: 4,
        items: {
          type: 'object',
          properties: {
            modelRef: { type: 'string', maxLength: 256 },
            effort: { type: 'string', enum: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
            label: { type: 'string', maxLength: 128 },
          },
          required: ['modelRef'],
          additionalProperties: false,
        },
        description: {
          en: 'Optional 1–4 models + reasoning effort overrides. If omitted on generate, uses presetName, the default preset, or the last-used combo.',
          zh: '可选的 1–4 个模型与推理强度组合；generate 时省略则自动使用 presetName、默认预设或上次使用的组合。',
        },
      },
      presetName: {
        type: 'string',
        maxLength: 128,
        description: {
          en: 'Named preset to use on generate or save on save_preset',
          zh: '要使用的预设名称（generate）或要保存的预设名称（save_preset）',
        },
      },
      presetId: {
        type: 'string',
        maxLength: 96,
        description: {
          en: 'Preset ID for updating (save_preset) or deleting (delete_preset)',
          zh: '更新或删除预设时的 presetId',
        },
      },
      isDefault: {
        type: 'boolean',
        description: {
          en: 'Whether to mark the saved preset as the default combo on save_preset',
          zh: 'save_preset 时是否设为默认组合',
        },
      },
      referenceFiles: {
        type: 'array',
        maxItems: 12,
        items: { type: 'string', maxLength: 1024 },
        description: {
          en: 'Workspace-relative reference file paths (e.g. ["docs/current-brief.md", "chapters/STATE.md"]) injected identically into all models with strict boundary isolation',
          zh: '要统一注入各模型的项目内参考文件相对路径数组（如 ["docs/current-brief.md", "chapters/STATE.md"]）',
        },
      },
      useRememberedReferences: {
        type: 'boolean',
        description: {
          en: 'When referenceFiles is omitted on generate, whether to automatically include this Creation\'s remembered reference files (defaults to true)',
          zh: '未显式传 referenceFiles 时，是否自动沿用本项目上次记住的参考文件（默认 true）',
        },
      },
      extraContext: {
        type: 'string',
        maxLength: 131072,
        description: {
          en: 'Optional inline background notes injected inside the reference boundary',
          zh: '可选的补充背景说明，将放在参考边界内统一传给各模型',
        },
      },
      waitForCompletion: {
        type: 'boolean',
        description: {
          en: 'For action="generate" or "continue": false (default) returns immediately so candidates stream live in the UI; true waits until all candidates settle and returns their statuses and word counts.',
          zh: 'generate/continue 是否等待全部模型跑完再返回（默认 false 立即返回并在画布实时流式展示；设 true 可等跑完后直接点评或融合）。',
        },
      },
      versionId: {
        type: 'string',
        maxLength: 96,
        description: {
          en: 'Single version ID (for get, continue, cancel)',
          zh: '单个版本 ID（用于 get / continue / cancel）',
        },
      },
      versionIds: {
        type: 'array',
        maxItems: 4,
        items: { type: 'string', maxLength: 96 },
        description: {
          en: 'Multiple version IDs (up to 4) to read together with action="get" or cancel together with action="cancel"',
          zh: '批量读取（get）或取消（cancel）的版本 ID 列表（最多 4 个）',
        },
      },
      label: {
        type: 'string',
        maxLength: 256,
        description: {
          en: 'Display label for action="save_version"',
          zh: 'save_version 时的版本名称（如 "三版融合稿"）',
        },
      },
      note: {
        type: 'string',
        maxLength: 2048,
        description: {
          en: 'Optional note for action="save_version"',
          zh: 'save_version 时的可选备注',
        },
      },
      content: {
        type: 'string',
        description: {
          en: 'Full document text to save as a new candidate version on action="save_version" (never overwrites the live file on disk)',
          zh: 'save_version 时要存为新候选版本的完整文稿内容（不会覆盖磁盘原文件）',
        },
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        description: {
          en: 'Maximum versions to return on action="list" (default 20)',
          zh: 'list 最多返回的版本数量（默认 20）',
        },
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
  timeoutMs: 0,
  isConcurrencySafe: (input) => ['info', 'list', 'get', 'list_presets'].includes(input?.action),
  isReadOnly: (input) => ['info', 'list', 'get', 'list_presets'].includes(input?.action),
  async execute(input = {}, ctx) {
    if (typeof ctx?.inboundEnvelope?._creationDocVersions !== 'function') {
      return JSON.stringify({
        ok: false,
        errorCode: 'not_authorized',
        error: 'CreationDocVersions is only available in authorized Sessions linked to a Creation.',
      });
    }
    try {
      const result = await ctx.inboundEnvelope._creationDocVersions(input, ctx.signal);
      return JSON.stringify(result);
    } catch (error) {
      return JSON.stringify({
        ok: false,
        errorCode: error?.code ? String(error.code).toLowerCase() : 'failed',
        error: error?.message || 'Creation document version action failed',
      });
    }
  },
});

export default creationDocVersionsTool;
