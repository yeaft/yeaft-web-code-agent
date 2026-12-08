import {
  getCreationSessionModelCatalog,
  resolveCreationForSession,
  runCreationSessionOp,
  waitForCreationSessionJobs,
} from './bridge.js';

const MAX_GET_TEXT_CHARS = 160_000;

function trimForToolReturn(text) {
  if (typeof text !== 'string') return text;
  if (text.length <= MAX_GET_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_GET_TEXT_CHARS)}\n[Truncated at ${MAX_GET_TEXT_CHARS} chars for session tool output]`;
}

/**
 * Create a turn-scoped Session → Creation Document Versions handler bound to a
 * Server-authenticated owner and the Session's linked Creation.
 */
export function createSessionDocVersionsHandler({
  ownerId,
  targetClientId,
  grantId,
  authorizationSocket,
  sessionId,
  workDir,
  resolveCreation = resolveCreationForSession,
  runOp = runCreationSessionOp,
  waitJobs = waitForCreationSessionJobs,
  getCatalog = getCreationSessionModelCatalog,
} = {}) {
  const sessionMeta = { sessionId, workDir, targetClientId, grantId, authorizationSocket };

  async function requireLinkedCreation() {
    const creation = await resolveCreation(ownerId, { sessionId, workDir });
    if (!creation?.id) {
      throw Object.assign(new Error('No Creation is linked to this Session'), { code: 'NOT_FOUND' });
    }
    const bindingRevision = creation.workspaceBindingRevision ?? creation.incarnation ?? creation.createdAt;
    if (!bindingRevision) {
      throw Object.assign(new Error('Linked Creation workspace binding is unavailable'), { code: 'INVALID_STATE' });
    }
    return { creation, bindingRevision };
  }

  return async function handleCreationDocVersionsAction(input = {}, signal = null) {
    const action = typeof input?.action === 'string' ? input.action.trim() : '';
    const { creation, bindingRevision } = await requireLinkedCreation();
    const creationId = creation.id;

    if (action === 'info') {
      const [presetData, catalog] = await Promise.all([
        runOp(ownerId, sessionMeta, 'list_doc_version_presets', {
          creationId,
          expectedBindingRevision: bindingRevision,
        }),
        getCatalog(ownerId).catch(() => []),
      ]);
      return {
        ok: true,
        creation: {
          id: creation.id,
          title: creation.title,
          category: creation.category,
          rootDir: creation.rootDir,
          bindingRevision,
        },
        presets: presetData?.presets ?? [],
        lastUsedModels: presetData?.lastUsedModels ?? [],
        rememberedRefFiles: presetData?.rememberedRefFiles ?? [],
        availableModels: (Array.isArray(catalog) ? catalog : []).map(m => ({
          modelRef: m.ref || (m.provider && m.id ? `${m.provider}/${m.id}` : m.id),
          label: m.label || m.id,
          ...(Array.isArray(m.effortOptions) && m.effortOptions.length ? { effortOptions: m.effortOptions } : {}),
        })),
      };
    }

    if (action === 'list_presets') {
      const data = await runOp(ownerId, sessionMeta, 'list_doc_version_presets', {
        creationId,
        expectedBindingRevision: bindingRevision,
      });
      return { ok: true, ...data };
    }

    if (action === 'save_preset') {
      const data = await runOp(ownerId, sessionMeta, 'save_doc_version_preset', {
        ...(input.presetId ? { presetId: input.presetId } : {}),
        name: input.presetName,
        models: input.models,
        isDefault: Boolean(input.isDefault),
      });
      return { ok: true, ...data };
    }

    if (action === 'delete_preset') {
      const data = await runOp(ownerId, sessionMeta, 'delete_doc_version_preset', {
        presetId: input.presetId,
      });
      return { ok: true, ...data };
    }

    if (action === 'list') {
      const data = await runOp(ownerId, sessionMeta, 'list_doc_versions', {
        creationId,
        expectedBindingRevision: bindingRevision,
        scope: 'current',
        filePath: input.filePath,
        ...(Number.isInteger(input.limit) ? { limit: input.limit } : {}),
      });
      return { ok: true, creationId, ...data };
    }

    if (action === 'get') {
      const ids = Array.isArray(input.versionIds) && input.versionIds.length > 0
        ? input.versionIds.slice(0, 4)
        : (input.versionId ? [input.versionId] : []);
      if (ids.length === 0) {
        throw Object.assign(new Error('versionId or versionIds is required for action="get"'), { code: 'INVALID_REQUEST' });
      }
      const fetched = await Promise.all(ids.map(async versionId => {
        const res = await runOp(ownerId, sessionMeta, 'get_doc_version', {
          creationId,
          expectedBindingRevision: bindingRevision,
          filePath: input.filePath,
          versionId,
        });
        const v = res?.version;
        if (!v) return null;
        const derivedFragment = typeof v.candidateFragment === 'string'
          ? v.candidateFragment
          : (typeof v.content === 'string' && Number.isInteger(v.selectionStart) && Number.isInteger(v.fragmentLength)
            ? v.content.slice(v.selectionStart, v.selectionStart + v.fragmentLength)
            : undefined);
        return {
          ...v,
          ...(typeof v.content === 'string' ? { content: trimForToolReturn(v.content) } : {}),
          ...(typeof derivedFragment === 'string' ? { candidateFragment: trimForToolReturn(derivedFragment) } : {}),
        };
      }));
      return {
        ok: true,
        creationId,
        filePath: input.filePath,
        versions: fetched.filter(Boolean),
      };
    }

    if (action === 'save_version') {
      const data = await runOp(ownerId, sessionMeta, 'create_doc_version', {
        creationId,
        expectedBindingRevision: bindingRevision,
        filePath: input.filePath,
        label: input.label || 'Session draft',
        note: input.note || '',
        content: input.content,
        source: 'manual',
      });
      return {
        ok: true,
        creationId,
        ...data,
        uiAction: {
          type: 'open_doc_versions',
          creationId,
          filePath: data?.version?.filePath || input.filePath,
          versionId: data?.version?.id || null,
        },
      };
    }

    if (action === 'cancel') {
      const ids = Array.isArray(input.versionIds) && input.versionIds.length > 0
        ? input.versionIds.slice(0, 4)
        : (input.versionId ? [input.versionId] : []);
      if (ids.length === 0) {
        throw Object.assign(new Error('versionId or versionIds is required for action="cancel"'), { code: 'INVALID_REQUEST' });
      }
      const results = await Promise.all(ids.map(versionId => runOp(ownerId, sessionMeta, 'cancel_doc_version', {
        creationId, expectedBindingRevision: bindingRevision, filePath: input.filePath, versionId,
      })));
      return { ok: true, results };
    }

    if (action === 'continue') {
      const started = await runOp(ownerId, sessionMeta, 'continue_doc_version', {
        creationId,
        expectedBindingRevision: bindingRevision,
        filePath: input.filePath,
        versionId: input.versionId,
        locale: 'zh-CN',
      });
      if (input.waitForCompletion === true && Array.isArray(started?.versions) && started.versions.length > 0) {
        await waitJobs(ownerId, started.versions.map(v => v.id), signal);
        const refreshed = await Promise.all(started.versions.map(v => runOp(ownerId, sessionMeta, 'get_doc_version', {
          creationId,
          expectedBindingRevision: bindingRevision,
          filePath: input.filePath,
          versionId: v.id,
        }).then(r => r?.version).catch(() => v)));
        return {
          ok: true,
          creationId,
          bindingRevision,
          filePath: input.filePath,
          batchId: started.versions?.[0]?.reviewBatchId || started.batchId,
          completed: true,
          versions: refreshed.map(v => v && { ...v, content: undefined }),
        };
      }
      return {
        ok: true,
        creationId,
        bindingRevision,
        filePath: input.filePath,
        batchId: started.versions?.[0]?.reviewBatchId || started.batchId,
        versions: started.versions,
        uiAction: {
          type: 'open_doc_versions',
          creationId,
          filePath: input.filePath,
          batchId: started.versions?.[0]?.reviewBatchId || started.batchId,
        },
      };
    }

    if (action === 'generate') {
      const inferredMode = input.mode
        || ((input.selectionText || input.selectionStart !== undefined) ? 'rewrite_selection'
          : (input.outline ? 'draft_from_outline' : 'rewrite_doc'));
      const genPayload = {
        creationId,
        expectedBindingRevision: bindingRevision,
        filePath: input.filePath,
        mode: inferredMode,
        prompt: input.prompt || '',
        ...(input.outline !== undefined ? { outline: input.outline } : {}),
        ...(input.selectionText !== undefined ? { selectionText: input.selectionText } : {}),
        ...(input.selectionStart !== undefined ? { selectionStart: input.selectionStart } : {}),
        ...(input.selectionEnd !== undefined ? { selectionEnd: input.selectionEnd } : {}),
        ...(Array.isArray(input.models) && input.models.length > 0 ? { models: input.models } : {}),
        ...(input.presetName ? { presetName: input.presetName } : {}),
        ...(Array.isArray(input.referenceFiles)
          ? { referenceFiles: input.referenceFiles }
          : { useRememberedReferences: input.useRememberedReferences !== false }),
        ...(input.extraContext ? { extraContext: input.extraContext } : {}),
        locale: 'zh-CN',
      };
      const started = await runOp(ownerId, sessionMeta, 'generate_doc_versions', genPayload);
      if (input.waitForCompletion === true && Array.isArray(started?.versions) && started.versions.length > 0) {
        await waitJobs(ownerId, started.versions.map(v => v.id), signal);
        const settled = await Promise.all(started.versions.map(v => runOp(ownerId, sessionMeta, 'get_doc_version', {
          creationId,
          expectedBindingRevision: bindingRevision,
          filePath: input.filePath,
          versionId: v.id,
        }).then(r => {
          const ver = r?.version;
          if (!ver) return v;
          const { content: _omit, ...summary } = ver;
          return summary;
        }).catch(() => v)));
        return {
          ok: true,
          creationId,
          bindingRevision,
          filePath: input.filePath,
          batchId: started.batchId,
          mode: inferredMode,
          completed: true,
          referenceMeta: started.referenceMeta || [],
          versions: settled,
          uiAction: {
            type: 'open_doc_versions',
            creationId,
            filePath: input.filePath,
            batchId: started.batchId,
            mode: inferredMode,
          },
        };
      }
      return {
        ok: true,
        creationId,
        bindingRevision,
        filePath: input.filePath,
        batchId: started.batchId,
        mode: inferredMode,
        started: true,
        referenceMeta: started.referenceMeta || [],
        versions: started.versions,
        uiAction: {
          type: 'open_doc_versions',
          creationId,
          filePath: input.filePath,
          batchId: started.batchId,
          mode: inferredMode,
        },
      };
    }

    throw Object.assign(new Error(`Unsupported CreationDocVersions action "${action}"`), { code: 'INVALID_REQUEST' });
  };
}
