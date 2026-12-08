import { createHash, randomUUID } from 'node:crypto';
import {
  DOC_VERSION_EXTENSIONS,
  DOC_VERSION_MODES,
  DOC_VERSION_SOURCES,
  DOC_VERSION_STATUSES,
  LIMITS,
  boundedText,
  fail,
  safeId,
} from './constants.js';

export const DOC_VERSIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS creation_doc_versions (
  creation_id TEXT NOT NULL REFERENCES creations ON DELETE CASCADE,
  binding_revision TEXT NOT NULL,
  file_path TEXT NOT NULL,
  id TEXT NOT NULL,
  label TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  content TEXT,
  byte_length INTEGER NOT NULL DEFAULT 0,
  reserved_bytes INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT,
  word_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  batch_id TEXT,
  ordinal INTEGER,
  model_ref TEXT,
  effort TEXT,
  prompt TEXT,
  mode TEXT,
  base_content_hash TEXT,
  error_code TEXT,
  request_digest TEXT,
  PRIMARY KEY (creation_id, binding_revision, file_path, id)
);
CREATE INDEX IF NOT EXISTS creation_doc_versions_doc_order
  ON creation_doc_versions(creation_id, binding_revision, file_path, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS creation_doc_versions_creation_order
  ON creation_doc_versions(creation_id, binding_revision, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS creation_doc_versions_batch_lookup
  ON creation_doc_versions(creation_id, binding_revision, file_path, batch_id)
  WHERE batch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS creation_doc_versions_hash_lookup
  ON creation_doc_versions(creation_id, binding_revision, file_path, content_hash)
  WHERE status = 'ready' AND content_hash IS NOT NULL;
CREATE TABLE IF NOT EXISTS creation_doc_version_batches (
  creation_id TEXT NOT NULL REFERENCES creations ON DELETE CASCADE,
  binding_revision TEXT NOT NULL,
  file_path TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (creation_id, binding_revision, file_path, batch_id)
);
CREATE INDEX IF NOT EXISTS creation_doc_version_batches_order
  ON creation_doc_version_batches(creation_id, created_at DESC, batch_id DESC);
CREATE TABLE IF NOT EXISTS creation_doc_version_applies (
  creation_id TEXT NOT NULL REFERENCES creations ON DELETE CASCADE,
  binding_revision TEXT NOT NULL,
  file_path TEXT NOT NULL,
  apply_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  draft_backup_id TEXT,
  disk_backup_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (creation_id, binding_revision, file_path, apply_id)
);
CREATE INDEX IF NOT EXISTS creation_doc_version_applies_order
  ON creation_doc_version_applies(creation_id, created_at DESC, apply_id DESC);
`;

const now = () => new Date().toISOString();
const SHA256_RE = /^[0-9a-f]{64}$/;
const BINDING_REV_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function validateBindingRevision(value, name = 'binding revision') {
  if (typeof value !== 'string' || !BINDING_REV_RE.test(value)) {
    fail('INVALID_REQUEST', `Invalid ${name}`);
  }
  return value;
}

export function validateDocVersionFilePath(filePath, normalizeDocFilePath) {
  const normalized = normalizeDocFilePath(filePath);
  const slash = normalized.lastIndexOf('/');
  const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : '';
  if (!DOC_VERSION_EXTENSIONS.includes(ext)) {
    fail('INVALID_REQUEST', 'Unsupported document extension for versions');
  }
  return normalized;
}

export function countCanvasWords(text) {
  const src = String(text || '').trim();
  if (!src) return 0;
  const cjkMatches = src.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjk = src
    .replace(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g, ' ')
    .trim();
  const latinCount = nonCjk ? nonCjk.split(/\s+/).filter(Boolean).length : 0;
  return cjkCount + latinCount;
}

export function sha256Utf8(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

export function assertValidUtf8Text(content, maxBytes = LIMITS.docVersionBytes, name = 'version content') {
  if (typeof content !== 'string' || !content.isWellFormed()) {
    fail('INVALID_REQUEST', `Invalid ${name}`);
  }
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > maxBytes) {
    fail('LIMIT_EXCEEDED', `${name} exceeds the ${Math.floor(maxBytes / 1024)} KiB limit`);
  }
  // Enforce the exact same binary-control-byte boundary as Workbench text reads
  // and Canvas saves (allow TAB 9, LF 10, FF 12, CR 13; disallow all other < 32).
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b < 32 && b !== 9 && b !== 10 && b !== 12 && b !== 13) {
      fail('FILE_IS_BINARY', `${name} contains disallowed binary control bytes`);
    }
  }
  return { bytes, byteLength: bytes.length, contentHash: createHash('sha256').update(bytes).digest('hex') };
}

function optionalBounded(value, maxBytes, name) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || !value.isWellFormed()) fail('INVALID_REQUEST', `Invalid ${name}`);
  return boundedText(value, maxBytes, name);
}

function optionalSha256(value, name) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !SHA256_RE.test(value)) fail('INVALID_REQUEST', `Invalid ${name}`);
  return value;
}

function encodeCursor(createdAt, id) {
  return Buffer.from(JSON.stringify({ createdAt, id }), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  if (cursor == null || cursor === '') return null;
  if (typeof cursor !== 'string' || cursor.length > 512) fail('INVALID_REQUEST', 'Invalid pagination cursor');
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof parsed?.createdAt !== 'string' || !parsed.createdAt || typeof parsed?.id !== 'string' || !parsed.id) {
      fail('INVALID_REQUEST', 'Invalid pagination cursor');
    }
    safeId(parsed.id);
    return { createdAt: parsed.createdAt, id: parsed.id };
  } catch (error) {
    if (error?.code) throw error;
    fail('INVALID_REQUEST', 'Invalid pagination cursor');
  }
}

export function projectDocVersion(row, { includeContent = false } = {}) {
  if (!row) return null;
  const record = {
    id: row.id,
    creationId: row.creation_id,
    bindingRevision: row.binding_revision,
    filePath: row.file_path,
    label: row.label,
    note: row.note ?? '',
    source: row.source,
    status: row.status,
    byteLength: Number(row.byte_length || 0),
    contentHash: row.content_hash ?? null,
    wordCount: Number(row.word_count || 0),
    createdAt: row.created_at,
    finishedAt: row.finished_at ?? null,
    ...(row.batch_id != null ? { batchId: row.batch_id } : {}),
    ...(row.ordinal != null ? { ordinal: Number(row.ordinal) } : {}),
    ...(row.model_ref != null ? { modelRef: row.model_ref } : {}),
    ...(row.effort != null ? { effort: row.effort } : {}),
    ...(row.prompt != null ? { prompt: row.prompt } : {}),
    ...(row.mode != null ? { mode: row.mode } : {}),
    ...(row.base_content_hash != null ? { baseContentHash: row.base_content_hash } : {}),
    ...(row.error_code != null ? { errorCode: row.error_code } : {}),
  };
  if (includeContent) {
    record.content = row.status === 'ready' ? (row.content ?? '') : null;
  }
  return record;
}

export function createDocVersionStore(store, { normalizeDocFilePath, bindingRevOf }) {
  const getCreationRecord = creationId => {
    const id = safeId(creationId);
    const row = store.one('SELECT id, data FROM creations WHERE id=?', id);
    if (!row) fail('NOT_FOUND', 'Creation not found');
    const rec = JSON.parse(row.data);
    return { id, rec, bindingRevision: bindingRevOf(rec) };
  };

  const assertCurrentBinding = (creationId, expectedBindingRevision) => {
    const { id, rec, bindingRevision } = getCreationRecord(creationId);
    validateBindingRevision(expectedBindingRevision, 'expectedBindingRevision');
    if (bindingRevision !== expectedBindingRevision) {
      fail('CONFLICT', 'Creation workspace binding changed; refresh before retrying');
    }
    return { id, rec, bindingRevision };
  };

  const checkQuotas = (creationId, bindingRevision, filePath, addCount, addBytes) => {
    const docStats = store.one(`
      SELECT COUNT(*) AS count, COALESCE(SUM(byte_length + reserved_bytes), 0) AS bytes
      FROM creation_doc_versions
      WHERE creation_id=? AND binding_revision=? AND file_path=?
    `, creationId, bindingRevision, filePath);
    if (docStats.count + addCount > LIMITS.docVersionPerDocCount) {
      fail('LIMIT_EXCEEDED', `Document version limit reached (${LIMITS.docVersionPerDocCount} per document). Delete older versions first.`);
    }
    if (docStats.bytes + addBytes > LIMITS.docVersionPerDocBytes) {
      fail('LIMIT_EXCEEDED', 'Document version storage limit reached (8 MiB per document). Delete older versions first.');
    }

    const creationStats = store.one(`
      SELECT COUNT(*) AS count, COALESCE(SUM(byte_length + reserved_bytes), 0) AS bytes
      FROM creation_doc_versions
      WHERE creation_id=?
    `, creationId);
    if (creationStats.count + addCount > LIMITS.docVersionPerCreationCount) {
      fail('LIMIT_EXCEEDED', `Creation version limit reached (${LIMITS.docVersionPerCreationCount} per Creation). Delete older versions first.`);
    }
    if (creationStats.bytes + addBytes > LIMITS.docVersionPerCreationBytes) {
      fail('LIMIT_EXCEEDED', 'Creation version storage limit reached (64 MiB per Creation). Delete older versions first.');
    }

    const nsStats = store.one(`
      SELECT COUNT(*) AS count, COALESCE(SUM(byte_length + reserved_bytes), 0) AS bytes
      FROM creation_doc_versions
    `);
    if (nsStats.count + addCount > LIMITS.docVersionNamespaceCount) {
      fail('LIMIT_EXCEEDED', `Workspace version limit reached (${LIMITS.docVersionNamespaceCount} total). Delete older versions first.`);
    }
    if (nsStats.bytes + addBytes > LIMITS.docVersionNamespaceBytes) {
      fail('LIMIT_EXCEEDED', 'Workspace version storage limit reached (256 MiB total). Delete older versions first.');
    }
  };

  return {
    markInterruptedOnStartup() {
      const finishedAt = now();
      return store.transaction(() => store.run(`
        UPDATE creation_doc_versions
        SET status='interrupted', reserved_bytes=0, finished_at=?, error_code=COALESCE(error_code, 'interrupted')
        WHERE status='running'
      `, finishedAt).changes);
    },

    listDocVersions(creationId, {
      expectedBindingRevision,
      scope = 'current',
      filePath,
      cursor,
      limit = LIMITS.docVersionPageSize,
      checkApplyId,
    } = {}) {
      const { id, bindingRevision } = assertCurrentBinding(creationId, expectedBindingRevision);
      if (scope !== 'current' && scope !== 'archived') {
        fail('INVALID_REQUEST', 'Invalid version scope');
      }
      const pageSize = Number.isSafeInteger(limit) && limit >= 1 && limit <= 50 ? limit : LIMITS.docVersionPageSize;
      const decodedCursor = decodeCursor(cursor);
      const normalizedPath = filePath != null && filePath !== ''
        ? validateDocVersionFilePath(filePath, normalizeDocFilePath)
        : null;
      if (scope === 'current' && !normalizedPath) {
        fail('INVALID_REQUEST', 'filePath is required for current versions');
      }

      const where = ['creation_id=?'];
      const args = [id];
      if (scope === 'current') {
        where.push('binding_revision=?', 'file_path=?');
        args.push(bindingRevision, normalizedPath);
      } else {
        where.push('binding_revision<>?');
        args.push(bindingRevision);
        if (normalizedPath) {
          where.push('file_path=?');
          args.push(normalizedPath);
        }
      }
      if (decodedCursor) {
        where.push('(created_at < ? OR (created_at = ? AND id < ?))');
        args.push(decodedCursor.createdAt, decodedCursor.createdAt, decodedCursor.id);
      }
      const rows = store.all(`
        SELECT creation_id, binding_revision, file_path, id, label, note, source, status,
               byte_length, content_hash, word_count, created_at, finished_at,
               batch_id, ordinal, model_ref, effort, prompt, mode, base_content_hash, error_code
        FROM creation_doc_versions
        WHERE ${where.join(' AND ')}
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `, ...args, pageSize + 1);

      const hasMore = rows.length > pageSize;
      const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
      const last = pageRows.at(-1);
      const nextCursor = hasMore && last ? encodeCursor(last.created_at, last.id) : null;

      let archivedCount = 0;
      if (scope === 'current') {
        const archivedRow = store.one(`
          SELECT COUNT(*) AS count FROM creation_doc_versions
          WHERE creation_id=? AND binding_revision<>?
        `, id, bindingRevision);
        archivedCount = Number(archivedRow?.count || 0);
      }

      return {
        bindingRevision,
        scope,
        ...(normalizedPath ? { filePath: normalizedPath } : {}),
        versions: pageRows.map(row => projectDocVersion(row, { includeContent: false })),
        nextCursor,
        ...(scope === 'current' ? { archivedCount } : {}),
        ...(scope === 'current' && normalizedPath ? {
          recentApplyIds: store.all(`
            SELECT apply_id FROM creation_doc_version_applies
            WHERE creation_id=? AND binding_revision=? AND file_path=?
            ORDER BY created_at DESC, apply_id DESC
            LIMIT 20
          `, id, bindingRevision, normalizedPath).map(r => r.apply_id),
          ...(checkApplyId != null && checkApplyId !== '' ? {
            applyReceiptFound: Boolean(store.one(`
              SELECT 1 AS hit FROM creation_doc_version_applies
              WHERE creation_id=? AND binding_revision=? AND file_path=? AND apply_id=?
            `, id, bindingRevision, normalizedPath, safeId(checkApplyId))),
          } : {}),
        } : {}),
      };
    },

    getDocVersion(creationId, { expectedBindingRevision, bindingRevision: targetBinding, filePath, versionId } = {}) {
      const { id, bindingRevision: currentBinding } = assertCurrentBinding(creationId, expectedBindingRevision);
      const effectiveBinding = targetBinding != null && targetBinding !== ''
        ? validateBindingRevision(targetBinding, 'bindingRevision')
        : currentBinding;
      const normalizedPath = validateDocVersionFilePath(filePath, normalizeDocFilePath);
      const safeVersionId = safeId(versionId);
      const row = store.one(`
        SELECT * FROM creation_doc_versions
        WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=?
      `, id, effectiveBinding, normalizedPath, safeVersionId);
      if (!row) fail('NOT_FOUND', 'Document version not found');
      return {
        version: projectDocVersion(row, { includeContent: true }),
        archived: effectiveBinding !== currentBinding,
        bindingRevision: currentBinding,
      };
    },

    findReadyByHash(creationId, bindingRevision, filePath, contentHash) {
      if (!contentHash) return null;
      const row = store.one(`
        SELECT * FROM creation_doc_versions
        WHERE creation_id=? AND binding_revision=? AND file_path=? AND status='ready' AND content_hash=?
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      `, creationId, bindingRevision, filePath, contentHash);
      return row ? projectDocVersion(row, { includeContent: false }) : null;
    },

    createManualSnapshot(creationId, {
      expectedBindingRevision,
      filePath,
      versionId,
      label,
      note = '',
      content,
      source = 'manual',
      dedupeByHash = false,
    } = {}) {
      if (!DOC_VERSION_SOURCES.includes(source) || source === 'model') {
        fail('INVALID_REQUEST', 'Invalid snapshot source');
      }
      const normalizedPath = validateDocVersionFilePath(filePath, normalizeDocFilePath);
      const idForVersion = versionId != null && versionId !== '' ? safeId(versionId) : randomUUID();
      const safeLabel = optionalBounded(label, LIMITS.docVersionLabelBytes, 'version label').trim()
        || (source === 'auto-backup' ? 'Auto backup' : 'Snapshot');
      const safeNote = optionalBounded(note, LIMITS.docVersionNoteBytes, 'version note');
      const { byteLength, contentHash } = assertValidUtf8Text(content, LIMITS.docVersionBytes, 'version content');
      const wordCount = countCanvasWords(content);

      return store.transaction(() => {
        const { id, bindingRevision } = assertCurrentBinding(creationId, expectedBindingRevision);
        const existing = store.one(`
          SELECT * FROM creation_doc_versions
          WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=?
        `, id, bindingRevision, normalizedPath, idForVersion);
        if (existing) {
          if (existing.content_hash === contentHash && existing.source === source && existing.status === 'ready') {
            return { version: projectDocVersion(existing, { includeContent: false }), deduplicated: true, bindingRevision };
          }
          fail('CONFLICT', 'Version identifier already exists with different content');
        }
        if (dedupeByHash) {
          const matched = this.findReadyByHash(id, bindingRevision, normalizedPath, contentHash);
          if (matched) return { version: matched, deduplicated: true, bindingRevision };
        }
        checkQuotas(id, bindingRevision, normalizedPath, 1, byteLength);
        const ts = now();
        store.run(`
          INSERT INTO creation_doc_versions (
            creation_id, binding_revision, file_path, id, label, note, source, status,
            content, byte_length, reserved_bytes, content_hash, word_count, created_at, finished_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `, id, bindingRevision, normalizedPath, idForVersion, safeLabel, safeNote, source, 'ready',
        content, byteLength, 0, contentHash, wordCount, ts, ts);
        const saved = store.one(`
          SELECT * FROM creation_doc_versions
          WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=?
        `, id, bindingRevision, normalizedPath, idForVersion);
        return { version: projectDocVersion(saved, { includeContent: false }), deduplicated: false, bindingRevision };
      });
    },

    ensureBackupSnapshots(creationId, {
      expectedBindingRevision,
      filePath,
      backups = [],
      bypassQuota = false,
    } = {}) {
      const normalizedPath = validateDocVersionFilePath(filePath, normalizeDocFilePath);
      return store.transaction(() => {
        const { id, bindingRevision } = assertCurrentBinding(creationId, expectedBindingRevision);
        const planned = [];
        const createdIds = [];
        const existingByHash = new Map();
        for (const item of backups) {
          const { byteLength, contentHash } = assertValidUtf8Text(item.content, LIMITS.docVersionBytes, 'backup content');
          if (existingByHash.has(contentHash)) continue;
          const found = this.findReadyByHash(id, bindingRevision, normalizedPath, contentHash);
          if (found) {
            existingByHash.set(contentHash, found);
            continue;
          }
          const safeLabel = optionalBounded(item.label, LIMITS.docVersionLabelBytes, 'backup label').trim() || 'Auto backup';
          const safeNote = optionalBounded(item.note || '', LIMITS.docVersionNoteBytes, 'backup note');
          const entry = {
            id: randomUUID(),
            label: safeLabel,
            note: safeNote,
            content: item.content,
            byteLength,
            contentHash,
            wordCount: countCanvasWords(item.content),
          };
          existingByHash.set(contentHash, entry);
          planned.push(entry);
        }
        if (planned.length > 0) {
          const totalBytes = planned.reduce((sum, item) => sum + item.byteLength, 0);
          if (!bypassQuota) {
            checkQuotas(id, bindingRevision, normalizedPath, planned.length, totalBytes);
          }
          const baseTime = Date.now();
          planned.forEach((entry, index) => {
            const ts = new Date(baseTime + index).toISOString();
            store.run(`
              INSERT INTO creation_doc_versions (
                creation_id, binding_revision, file_path, id, label, note, source, status,
                content, byte_length, reserved_bytes, content_hash, word_count, created_at, finished_at
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            `, id, bindingRevision, normalizedPath, entry.id, entry.label, entry.note, 'auto-backup', 'ready',
            entry.content, entry.byteLength, 0, entry.contentHash, entry.wordCount, ts, ts);
            createdIds.push(entry.id);
          });
        }
        return {
          bindingRevision,
          createdIds,
          backupIds: [...existingByHash.values()].map(item => item.id),
        };
      });
    },

    recordApplyReceipt(creationId, {
      expectedBindingRevision,
      filePath,
      applyId,
      versionId,
      contentHash,
      diskBackupId = null,
      draftBackupId = null,
    } = {}) {
      const normalizedPath = validateDocVersionFilePath(filePath, normalizeDocFilePath);
      const safeApplyId = safeId(applyId);
      const safeVersionId = safeId(versionId);
      const safeHash = optionalSha256(contentHash, 'contentHash');
      if (!safeHash) fail('INVALID_REQUEST', 'Invalid contentHash');
      return store.transaction(() => {
        const { id, bindingRevision } = assertCurrentBinding(creationId, expectedBindingRevision);
        store.run(`
          INSERT OR REPLACE INTO creation_doc_version_applies (
            creation_id, binding_revision, file_path, apply_id, version_id, content_hash,
            draft_backup_id, disk_backup_id, created_at
          ) VALUES (?,?,?,?,?,?,?,?,?)
        `, id, bindingRevision, normalizedPath, safeApplyId, safeVersionId, safeHash,
        draftBackupId, diskBackupId, now());
        store.run(`
          DELETE FROM creation_doc_version_applies
          WHERE creation_id=? AND rowid NOT IN (
            SELECT rowid FROM creation_doc_version_applies
            WHERE creation_id=?
            ORDER BY created_at DESC, apply_id DESC
            LIMIT 100
          )
        `, id, id);
        return { recorded: true, applyId: safeApplyId };
      });
    },

    reserveModelBatch(creationId, {
      expectedBindingRevision,
      filePath,
      batchId,
      requestDigest,
      prompt = '',
      mode = 'rewrite_doc',
      baseContentHash = null,
      candidates = [],
    } = {}) {
      const normalizedPath = validateDocVersionFilePath(filePath, normalizeDocFilePath);
      const safeBatchId = safeId(batchId);
      if (!DOC_VERSION_MODES.includes(mode)) fail('INVALID_REQUEST', 'Invalid generation mode');
      const safePrompt = optionalBounded(prompt, LIMITS.docVersionPromptBytes, 'generation prompt');
      const safeDigest = optionalSha256(requestDigest, 'requestDigest');
      const safeBaseHash = optionalSha256(baseContentHash, 'baseContentHash');
      if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > LIMITS.docVersionMaxModelsPerBatch) {
        fail('INVALID_REQUEST', `Select between 1 and ${LIMITS.docVersionMaxModelsPerBatch} models`);
      }

      return store.transaction(() => {
        const { id, bindingRevision } = assertCurrentBinding(creationId, expectedBindingRevision);
        const existingBatch = store.all(`
          SELECT * FROM creation_doc_versions
          WHERE creation_id=? AND binding_revision=? AND file_path=? AND batch_id=?
          ORDER BY ordinal ASC, created_at ASC, id ASC
        `, id, bindingRevision, normalizedPath, safeBatchId);
        const existingReceipt = store.one(`
          SELECT request_digest FROM creation_doc_version_batches
          WHERE creation_id=? AND binding_revision=? AND file_path=? AND batch_id=?
        `, id, bindingRevision, normalizedPath, safeBatchId);
        if (existingBatch.length > 0 || existingReceipt) {
          const existingDigest = existingReceipt?.request_digest ?? existingBatch[0]?.request_digest;
          if (safeDigest && existingDigest === safeDigest) {
            return {
              bindingRevision,
              batchId: safeBatchId,
              deduplicated: true,
              versions: existingBatch.map(row => projectDocVersion(row, { includeContent: false })),
            };
          }
          fail('CONFLICT', 'Batch identifier already exists with different parameters');
        }

        const runningInDoc = store.one(`
          SELECT COUNT(*) AS count FROM creation_doc_versions
          WHERE creation_id=? AND binding_revision=? AND file_path=? AND status='running'
        `, id, bindingRevision, normalizedPath);
        if (runningInDoc.count > 0) {
          fail('BUSY', 'A version generation batch is already running for this document');
        }

        const reservedPerRow = LIMITS.docVersionBytes;
        checkQuotas(id, bindingRevision, normalizedPath, candidates.length, candidates.length * reservedPerRow);

        const baseTime = Date.now();
        if (safeDigest) {
          store.run(`
            INSERT INTO creation_doc_version_batches (
              creation_id, binding_revision, file_path, batch_id, request_digest, created_at
            ) VALUES (?,?,?,?,?,?)
          `, id, bindingRevision, normalizedPath, safeBatchId, safeDigest, new Date(baseTime).toISOString());
          // Keep batch receipt table bounded per Creation (retain newest 200).
          store.run(`
            DELETE FROM creation_doc_version_batches
            WHERE creation_id=? AND rowid NOT IN (
              SELECT rowid FROM creation_doc_version_batches
              WHERE creation_id=?
              ORDER BY created_at DESC, batch_id DESC
              LIMIT 200
            )
          `, id, id);
        }
        const versions = [];
        candidates.forEach((candidate, ordinal) => {
          const versionId = candidate.versionId ? safeId(candidate.versionId) : randomUUID();
          const safeLabel = optionalBounded(candidate.label || candidate.modelRef, LIMITS.docVersionLabelBytes, 'version label').trim()
            || candidate.modelRef;
          const ts = new Date(baseTime + ordinal).toISOString();
          store.run(`
            INSERT INTO creation_doc_versions (
              creation_id, binding_revision, file_path, id, label, note, source, status,
              content, byte_length, reserved_bytes, content_hash, word_count, created_at, finished_at,
              batch_id, ordinal, model_ref, effort, prompt, mode, base_content_hash, error_code, request_digest
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          `, id, bindingRevision, normalizedPath, versionId, safeLabel, '', 'model', 'running',
          null, 0, reservedPerRow, null, 0, ts, null,
          safeBatchId, ordinal, candidate.modelRef, candidate.effort ?? null, safePrompt, mode, safeBaseHash, null, safeDigest);
          const row = store.one(`
            SELECT * FROM creation_doc_versions
            WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=?
          `, id, bindingRevision, normalizedPath, versionId);
          versions.push(projectDocVersion(row, { includeContent: false }));
        });
        return { bindingRevision, batchId: safeBatchId, deduplicated: false, versions };
      });
    },

    settleModelVersion(creationId, {
      bindingRevision,
      filePath,
      versionId,
      status,
      content = null,
      errorCode = null,
      requireCurrentBinding = false,
    } = {}) {
      if (!DOC_VERSION_STATUSES.includes(status) || status === 'running') {
        fail('INVALID_REQUEST', 'Invalid terminal version status');
      }
      const normalizedPath = validateDocVersionFilePath(filePath, normalizeDocFilePath);
      const safeVersionId = safeId(versionId);
      validateBindingRevision(bindingRevision, 'bindingRevision');

      let readyMeta = null;
      if (status === 'ready') {
        readyMeta = assertValidUtf8Text(content, LIMITS.docVersionBytes, 'version content');
      }

      return store.transaction(() => {
        const current = getCreationRecord(creationId);
        if (requireCurrentBinding && current.bindingRevision !== bindingRevision) {
          return { committed: false, reason: 'binding_changed' };
        }
        const existing = store.one(`
          SELECT * FROM creation_doc_versions
          WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=?
        `, current.id, bindingRevision, normalizedPath, safeVersionId);
        if (!existing || existing.status !== 'running') {
          return { committed: false, reason: 'not_running', version: existing ? projectDocVersion(existing) : null };
        }
        const finishedAt = now();
        if (status === 'ready') {
          const wordCount = countCanvasWords(content);
          store.run(`
            UPDATE creation_doc_versions
            SET status='ready', content=?, byte_length=?, reserved_bytes=0, content_hash=?, word_count=?, finished_at=?, error_code=NULL
            WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=? AND status='running'
          `, content, readyMeta.byteLength, readyMeta.contentHash, wordCount, finishedAt,
          current.id, bindingRevision, normalizedPath, safeVersionId);
        } else {
          const safeErrorCode = typeof errorCode === 'string' && /^[a-z0-9_]{1,64}$/.test(errorCode) ? errorCode : status;
          store.run(`
            UPDATE creation_doc_versions
            SET status=?, content=NULL, byte_length=0, reserved_bytes=0, content_hash=NULL, word_count=0, finished_at=?, error_code=?
            WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=? AND status='running'
          `, status, finishedAt, safeErrorCode,
          current.id, bindingRevision, normalizedPath, safeVersionId);
        }
        const updated = store.one(`
          SELECT * FROM creation_doc_versions
          WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=?
        `, current.id, bindingRevision, normalizedPath, safeVersionId);
        return { committed: true, version: projectDocVersion(updated, { includeContent: false }) };
      });
    },

    deleteDocVersion(creationId, { expectedBindingRevision, bindingRevision: targetBinding, filePath, versionId } = {}) {
      const normalizedPath = validateDocVersionFilePath(filePath, normalizeDocFilePath);
      const safeVersionId = safeId(versionId);
      return store.transaction(() => {
        const { id, bindingRevision: currentBinding } = assertCurrentBinding(creationId, expectedBindingRevision);
        const effectiveBinding = targetBinding != null && targetBinding !== ''
          ? validateBindingRevision(targetBinding, 'bindingRevision')
          : currentBinding;
        const existing = store.one(`
          SELECT status FROM creation_doc_versions
          WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=?
        `, id, effectiveBinding, normalizedPath, safeVersionId);
        if (!existing) {
          return { deleted: false, versionId: safeVersionId, bindingRevision: currentBinding };
        }
        if (existing.status === 'running') {
          fail('BUSY', 'Cancel the running generation before deleting this version');
        }
        store.run(`
          DELETE FROM creation_doc_versions
          WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=?
        `, id, effectiveBinding, normalizedPath, safeVersionId);
        return { deleted: true, versionId: safeVersionId, bindingRevision: currentBinding };
      });
    },
  };
}
