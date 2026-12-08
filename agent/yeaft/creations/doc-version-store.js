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
  incomplete INTEGER NOT NULL DEFAULT 0,
  incomplete_reason TEXT,
  continuation_rounds INTEGER NOT NULL DEFAULT 0,
  selection_start INTEGER,
  selection_end INTEGER,
  selection_original TEXT,
  fragment_length INTEGER,
  snapshot_batch_id TEXT,
  source_version_id TEXT,
  reference_meta TEXT,
  triggered_by TEXT,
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
  canonical_batch_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (creation_id, binding_revision, file_path, batch_id)
);
CREATE INDEX IF NOT EXISTS creation_doc_version_batches_order
  ON creation_doc_version_batches(creation_id, created_at DESC, batch_id DESC);
CREATE TABLE IF NOT EXISTS creation_doc_version_inputs (
  creation_id TEXT NOT NULL REFERENCES creations ON DELETE CASCADE,
  binding_revision TEXT NOT NULL,
  file_path TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  input_json TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  PRIMARY KEY (creation_id, binding_revision, file_path, batch_id)
);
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
CREATE TABLE IF NOT EXISTS creation_doc_version_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  models_json TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  is_last_used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS creation_doc_version_prefs (
  creation_id TEXT NOT NULL REFERENCES creations ON DELETE CASCADE,
  binding_revision TEXT NOT NULL,
  ref_files_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (creation_id, binding_revision)
);
`;

const DOC_VERSION_EXTRA_COLUMNS = Object.freeze([
  ['incomplete', 'INTEGER NOT NULL DEFAULT 0'],
  ['incomplete_reason', 'TEXT'],
  ['continuation_rounds', 'INTEGER NOT NULL DEFAULT 0'],
  ['selection_start', 'INTEGER'],
  ['selection_end', 'INTEGER'],
  ['selection_original', 'TEXT'],
  ['fragment_length', 'INTEGER'],
  ['snapshot_batch_id', 'TEXT'],
  ['source_version_id', 'TEXT'],
  ['reference_meta', 'TEXT'],
  ['triggered_by', 'TEXT'],
]);

export function migrateDocVersionsSchema(db) {
  const existing = new Set(db.prepare('PRAGMA table_info(creation_doc_versions)').all().map(c => c.name));
  for (const [col, def] of DOC_VERSION_EXTRA_COLUMNS) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE creation_doc_versions ADD COLUMN ${col} ${def}`);
    }
  }
  if (!db.prepare('PRAGMA table_info(creation_doc_version_batches)').all().some(c => c.name === 'canonical_batch_id')) {
    db.exec('ALTER TABLE creation_doc_version_batches ADD COLUMN canonical_batch_id TEXT');
  }
}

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

const PRESET_MODEL_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/;
const PRESET_EFFORT_RE = /^(?:minimal|low|medium|high|xhigh|max|ultra)$/;

function sanitizePresetModels(models) {
  if (!Array.isArray(models) || models.length < 1 || models.length > LIMITS.docVersionMaxModelsPerBatch) {
    fail('INVALID_REQUEST', `Preset must include between 1 and ${LIMITS.docVersionMaxModelsPerBatch} models`);
  }
  const seen = new Set();
  const clean = [];
  for (const item of models) {
    const modelRef = typeof item?.modelRef === 'string' ? item.modelRef.trim() : '';
    if (!modelRef || !PRESET_MODEL_REF_RE.test(modelRef)) {
      fail('INVALID_REQUEST', 'Invalid model reference in preset');
    }
    if (seen.has(modelRef)) {
      fail('INVALID_REQUEST', `Duplicate model "${modelRef}" in preset`);
    }
    seen.add(modelRef);
    const effort = item?.effort == null || item.effort === ''
      ? null
      : (typeof item.effort === 'string' && PRESET_EFFORT_RE.test(item.effort.trim())
        ? item.effort.trim()
        : fail('INVALID_REQUEST', 'Invalid reasoning effort in preset'));
    const label = typeof item?.label === 'string' && item.label.trim()
      ? optionalBounded(item.label.trim(), LIMITS.docVersionLabelBytes, 'model label')
      : undefined;
    clean.push({
      modelRef,
      ...(effort ? { effort } : {}),
      ...(label ? { label } : {}),
    });
  }
  return clean;
}

function parseReferenceMeta(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function projectDocVersion(row, { includeContent = false } = {}) {
  if (!row) return null;
  const refMeta = parseReferenceMeta(row.reference_meta);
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
    ...(row.source_version_id != null ? { sourceVersionId: row.source_version_id } : {}),
    ...(row.snapshot_batch_id && row.snapshot_batch_id !== row.batch_id ? { reviewBatchId: row.snapshot_batch_id } : {}),
    ...(row.ordinal != null ? { ordinal: Number(row.ordinal) } : {}),
    ...(row.model_ref != null ? { modelRef: row.model_ref } : {}),
    ...(row.effort != null ? { effort: row.effort } : {}),
    ...(row.prompt != null ? { prompt: row.prompt } : {}),
    ...(row.mode != null ? { mode: row.mode } : {}),
    ...(row.base_content_hash != null ? { baseContentHash: row.base_content_hash } : {}),
    ...(row.error_code != null ? { errorCode: row.error_code } : {}),
    ...(row.incomplete ? { incomplete: true } : {}),
    ...(row.incomplete_reason != null ? { incompleteReason: row.incomplete_reason } : {}),
    ...(Number(row.continuation_rounds || 0) > 0 ? { continuationRounds: Number(row.continuation_rounds) } : {}),
    ...(row.selection_start != null ? { selectionStart: Number(row.selection_start) } : {}),
    ...(row.selection_end != null ? { selectionEnd: Number(row.selection_end) } : {}),
    ...(row.fragment_length != null ? { fragmentLength: Number(row.fragment_length) } : {}),
    ...(refMeta && refMeta.length > 0 ? { referenceMeta: refMeta } : {}),
    ...(row.triggered_by != null ? { triggeredBy: row.triggered_by } : {}),
  };
  if (includeContent) {
    record.content = row.status === 'ready' ? (row.content ?? '') : null;
    if (row.selection_original != null) record.selectionOriginal = row.selection_original;
    // Derive candidateFragment from assembled content without duplicating multi-MB payloads on the wire.
    if (record.content != null && Number.isInteger(record.selectionStart) && Number.isInteger(record.fragmentLength)
      && record.selectionStart + record.fragmentLength <= record.content.length
      && Number(row.byte_length || 0) <= 512 * 1024) {
      record.candidateFragment = record.content.slice(record.selectionStart, record.selectionStart + record.fragmentLength);
    } else if (typeof row.candidate_fragment === 'string') {
      record.candidateFragment = row.candidate_fragment;
    }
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
      SELECT COUNT(*) AS count, COALESCE(SUM(byte_length + reserved_bytes + CASE WHEN status = 'ready' THEN COALESCE(length(CAST(selection_original AS BLOB)), 0) ELSE 0 END), 0) AS bytes
      FROM creation_doc_versions
      WHERE creation_id=? AND binding_revision=? AND file_path=?
    `, creationId, bindingRevision, filePath);
    if (docStats.count + addCount > LIMITS.docVersionPerDocCount) {
      fail('LIMIT_EXCEEDED', `Document version limit reached (${LIMITS.docVersionPerDocCount} per document). Delete older versions first.`);
    }
    const docInputBytes = store.one(`SELECT COALESCE(SUM(byte_length), 0) AS bytes FROM creation_doc_version_inputs WHERE creation_id=? AND binding_revision=? AND file_path=?`, creationId, bindingRevision, filePath).bytes;
    if (docStats.bytes + docInputBytes + addBytes > LIMITS.docVersionPerDocBytes) {
      fail('LIMIT_EXCEEDED', `Document version storage limit reached (${Math.floor(LIMITS.docVersionPerDocBytes / (1024 * 1024))} MiB per document). Delete older versions first.`);
    }

    const creationStats = store.one(`
      SELECT COUNT(*) AS count, COALESCE(SUM(byte_length + reserved_bytes + CASE WHEN status = 'ready' THEN COALESCE(length(CAST(selection_original AS BLOB)), 0) ELSE 0 END), 0) AS bytes
      FROM creation_doc_versions
      WHERE creation_id=?
    `, creationId);
    if (creationStats.count + addCount > LIMITS.docVersionPerCreationCount) {
      fail('LIMIT_EXCEEDED', `Creation version limit reached (${LIMITS.docVersionPerCreationCount} per Creation). Delete older versions first.`);
    }
    const creationInputBytes = store.one(`SELECT COALESCE(SUM(byte_length), 0) AS bytes FROM creation_doc_version_inputs WHERE creation_id=?`, creationId).bytes;
    if (creationStats.bytes + creationInputBytes + addBytes > LIMITS.docVersionPerCreationBytes) {
      fail('LIMIT_EXCEEDED', `Creation version storage limit reached (${Math.floor(LIMITS.docVersionPerCreationBytes / (1024 * 1024))} MiB per Creation). Delete older versions first.`);
    }

    const nsStats = store.one(`
      SELECT COUNT(*) AS count, COALESCE(SUM(byte_length + reserved_bytes + CASE WHEN status = 'ready' THEN COALESCE(length(CAST(selection_original AS BLOB)), 0) ELSE 0 END), 0) AS bytes
      FROM creation_doc_versions
    `);
    if (nsStats.count + addCount > LIMITS.docVersionNamespaceCount) {
      fail('LIMIT_EXCEEDED', `Workspace version limit reached (${LIMITS.docVersionNamespaceCount} total). Delete older versions first.`);
    }
    const nsInputBytes = store.one(`SELECT COALESCE(SUM(byte_length), 0) AS bytes FROM creation_doc_version_inputs`).bytes;
    if (nsStats.bytes + nsInputBytes + addBytes > LIMITS.docVersionNamespaceBytes) {
      fail('LIMIT_EXCEEDED', `Workspace version storage limit reached (${Math.floor(LIMITS.docVersionNamespaceBytes / (1024 * 1024))} MiB total). Delete older versions first.`);
    }
  };

  const recordBatchReceipt = (id, bindingRevision, filePath, batchId, requestDigest, canonicalBatchId = null) => {
    store.run(`
      INSERT INTO creation_doc_version_batches (
        creation_id, binding_revision, file_path, batch_id, request_digest, canonical_batch_id, created_at
      ) VALUES (?,?,?,?,?,?,?)
    `, id, bindingRevision, filePath, batchId, requestDigest, canonicalBatchId, now());
    store.run(`
      DELETE FROM creation_doc_version_batches
      WHERE creation_id=? AND rowid NOT IN (
        SELECT rowid FROM creation_doc_version_batches
        WHERE creation_id=? ORDER BY rowid DESC LIMIT 200
      )
    `, id, id);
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
               batch_id, ordinal, model_ref, effort, prompt, mode, base_content_hash, error_code,
               incomplete, incomplete_reason, continuation_rounds,
               selection_start, selection_end, reference_meta, triggered_by, snapshot_batch_id, source_version_id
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

    getModelInput(creationId, { bindingRevision, filePath, versionId }) {
      // Internal only. Never project prompt bodies or attachment bytes onto the wire.
      const row = store.one(`
        SELECT i.batch_id, i.input_json
        FROM creation_doc_versions AS v JOIN creation_doc_version_inputs AS i
          ON i.creation_id=v.creation_id AND i.binding_revision=v.binding_revision
          AND i.file_path=v.file_path AND i.batch_id=v.snapshot_batch_id
        WHERE v.creation_id=? AND v.binding_revision=? AND v.file_path=? AND v.id=?
      `, creationId, bindingRevision, filePath, versionId);
      return row ? { batchId: row.batch_id, ...JSON.parse(row.input_json) } : null;
    },

    findBatchReplay(creationId, { expectedBindingRevision, filePath, batchId, requestDigest }) {
      const { id, bindingRevision } = assertCurrentBinding(creationId, expectedBindingRevision);
      const receipt = store.one(`
        SELECT request_digest, canonical_batch_id FROM creation_doc_version_batches
        WHERE creation_id=? AND binding_revision=? AND file_path=? AND batch_id=?
      `, id, bindingRevision, filePath, batchId);
      const canonicalBatchId = receipt?.canonical_batch_id ?? batchId;
      const rows = store.all(`
        SELECT * FROM creation_doc_versions
        WHERE creation_id=? AND binding_revision=? AND file_path=? AND batch_id=?
        ORDER BY ordinal ASC, created_at ASC, id ASC
      `, id, bindingRevision, filePath, canonicalBatchId);
      if (!rows.length && !receipt) return null;
      if (!requestDigest || (receipt?.request_digest ?? rows[0]?.request_digest) !== requestDigest) {
        fail('CONFLICT', 'Batch identifier already exists with different parameters');
      }
      return { bindingRevision, batchId: canonicalBatchId, deduplicated: true, versions: rows.map(row => projectDocVersion(row)) };
    },

    reserveModelBatch(creationId, {
      expectedBindingRevision,
      filePath,
      batchId,
      requestDigest,
      prompt = '',
      mode = 'rewrite_doc',
      baseContentHash = null,
      selectionStart = null,
      selectionEnd = null,
      selectionOriginal = null,
      referenceMeta = null,
      originalInput = null,
      snapshotBatchId = null,
      sourceVersionId = null,
      triggeredBy = 'ui',
      candidates = [],
    } = {}) {
      const normalizedPath = validateDocVersionFilePath(filePath, normalizeDocFilePath);
      const safeBatchId = safeId(batchId);
      if (!DOC_VERSION_MODES.includes(mode)) fail('INVALID_REQUEST', 'Invalid generation mode');
      const safePrompt = optionalBounded(prompt, LIMITS.docVersionPromptBytes, 'generation prompt');
      const safeDigest = optionalSha256(requestDigest, 'requestDigest');
      const safeBaseHash = optionalSha256(baseContentHash, 'baseContentHash');
      const safeSelStart = Number.isSafeInteger(selectionStart) && selectionStart >= 0 ? selectionStart : null;
      const safeSelEnd = Number.isSafeInteger(selectionEnd) && safeSelStart !== null && selectionEnd > safeSelStart ? selectionEnd : null;
      const safeSelOriginal = typeof selectionOriginal === 'string' && safeSelStart !== null && safeSelEnd !== null
        ? optionalBounded(selectionOriginal, LIMITS.docVersionSelectionBytes, 'selected passage')
        : null;
      const safeRefMetaJson = Array.isArray(referenceMeta) && referenceMeta.length > 0
        ? JSON.stringify(referenceMeta.slice(0, 32)).slice(0, 16 * 1024)
        : null;
      const safeTriggeredBy = triggeredBy === 'session' ? 'session' : 'ui';
      if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > LIMITS.docVersionMaxModelsPerBatch) {
        fail('INVALID_REQUEST', `Select between 1 and ${LIMITS.docVersionMaxModelsPerBatch} models`);
      }

      return store.transaction(() => {
        const { id, bindingRevision } = assertCurrentBinding(creationId, expectedBindingRevision);
        const replay = this.findBatchReplay(id, {
          expectedBindingRevision, filePath: normalizedPath, batchId: safeBatchId, requestDigest: safeDigest,
        });
        if (replay) return replay;

        let sourceOrdinal;
        if (sourceVersionId) {
          const source = store.one(`
            SELECT snapshot_batch_id, ordinal FROM creation_doc_versions
            WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=?
          `, id, bindingRevision, normalizedPath, sourceVersionId);
          if (!source || (source.snapshot_batch_id ?? null) !== snapshotBatchId) {
            fail('CONFLICT', 'Source candidate changed or was deleted');
          }
          sourceOrdinal = source.ordinal;
          const running = store.one(`
            SELECT * FROM creation_doc_versions
            WHERE creation_id=? AND binding_revision=? AND file_path=? AND source_version_id=? AND status='running'
          `, id, bindingRevision, normalizedPath, sourceVersionId);
          if (running) {
            recordBatchReceipt(id, bindingRevision, normalizedPath, safeBatchId, safeDigest, running.batch_id);
            return { bindingRevision, batchId: running.batch_id, deduplicated: true, versions: [projectDocVersion(running)] };
          }
        }

        const runningInDoc = store.one(`
          SELECT COUNT(*) AS count FROM creation_doc_versions
          WHERE creation_id=? AND binding_revision=? AND file_path=? AND status='running'
        `, id, bindingRevision, normalizedPath);
        if (!sourceVersionId && runningInDoc.count > 0) {
          fail('BUSY', 'A version generation batch is already running for this document');
        }

        const selOrigBytes = safeSelOriginal ? Buffer.byteLength(safeSelOriginal, 'utf8') : 0;
        const reservedPerRow = LIMITS.docVersionBytes + selOrigBytes;
        const inputJson = originalInput ? JSON.stringify(originalInput) : null;
        const inputBytes = inputJson ? Buffer.byteLength(inputJson, 'utf8') : 0;
        checkQuotas(id, bindingRevision, normalizedPath, candidates.length, candidates.length * reservedPerRow + inputBytes);
        if (inputJson) {
          store.run(`
            INSERT INTO creation_doc_version_inputs (creation_id, binding_revision, file_path, batch_id, input_json, byte_length)
            VALUES (?,?,?,?,?,?)
          `, id, bindingRevision, normalizedPath, safeBatchId, inputJson, inputBytes);
        }

        const baseTime = Date.now();
        if (safeDigest) recordBatchReceipt(id, bindingRevision, normalizedPath, safeBatchId, safeDigest);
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
              batch_id, ordinal, model_ref, effort, prompt, mode, base_content_hash, error_code, request_digest,
              incomplete, incomplete_reason, continuation_rounds,
              selection_start, selection_end, selection_original, fragment_length, reference_meta, triggered_by,
              snapshot_batch_id, source_version_id
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          `, id, bindingRevision, normalizedPath, versionId, safeLabel, '', 'model', 'running',
          null, 0, reservedPerRow, null, 0, ts, null,
          safeBatchId, sourceOrdinal ?? ordinal, candidate.modelRef, candidate.effort ?? null, safePrompt, mode, safeBaseHash, null, safeDigest,
          0, null, 0,
          safeSelStart, safeSelEnd, safeSelOriginal, null, safeRefMetaJson, safeTriggeredBy,
          inputJson ? safeBatchId : snapshotBatchId, sourceVersionId);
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
      fragmentLength = null,
      incomplete = false,
      incompleteReason = null,
      continuationRounds = 0,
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
      let safeFragLen = null;
      if (status === 'ready') {
        readyMeta = assertValidUtf8Text(content, LIMITS.docVersionBytes, 'version content');
        if (fragmentLength != null) {
          if (!Number.isSafeInteger(fragmentLength) || fragmentLength < 0 || fragmentLength > content.length) {
            fail('INVALID_REQUEST', 'Invalid candidate fragment length');
          }
          safeFragLen = fragmentLength;
        }
      }
      const safeIncomplete = status === 'ready' && Boolean(incomplete) ? 1 : 0;
      const safeIncompleteReason = safeIncomplete && typeof incompleteReason === 'string' && /^[a-z0-9_]{1,64}$/.test(incompleteReason)
        ? incompleteReason
        : (safeIncomplete ? 'max_tokens' : null);
      const safeRounds = Number.isSafeInteger(continuationRounds) && continuationRounds > 0 ? continuationRounds : 0;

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
            SET status='ready', content=?, fragment_length=?, byte_length=?, reserved_bytes=0,
                content_hash=?, word_count=?, finished_at=?, error_code=NULL,
                incomplete=?, incomplete_reason=?, continuation_rounds=?
            WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=? AND status='running'
          `, content, safeFragLen, readyMeta.byteLength, readyMeta.contentHash, wordCount, finishedAt,
          safeIncomplete, safeIncompleteReason, safeRounds,
          current.id, bindingRevision, normalizedPath, safeVersionId);
        } else {
          const safeErrorCode = typeof errorCode === 'string' && /^[a-z0-9_]{1,64}$/.test(errorCode) ? errorCode : status;
          store.run(`
            UPDATE creation_doc_versions
            SET status=?, content=NULL, selection_original=NULL, fragment_length=NULL, byte_length=0, reserved_bytes=0,
                content_hash=NULL, word_count=0, finished_at=?, error_code=?,
                incomplete=0, incomplete_reason=NULL, continuation_rounds=?
            WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=? AND status='running'
          `, status, finishedAt, safeErrorCode, safeRounds,
          current.id, bindingRevision, normalizedPath, safeVersionId);
        }
        const updated = store.one(`
          SELECT * FROM creation_doc_versions
          WHERE creation_id=? AND binding_revision=? AND file_path=? AND id=?
        `, current.id, bindingRevision, normalizedPath, safeVersionId);
        return { committed: true, version: projectDocVersion(updated, { includeContent: false }) };
      });
    },

    listPresets({ creationId = null, expectedBindingRevision = null } = {}) {
      const rows = store.all(`
        SELECT id, name, models_json, is_default, is_last_used, created_at, updated_at
        FROM creation_doc_version_presets
        ORDER BY is_default DESC, updated_at DESC, id ASC
      `);
      const presets = [];
      let lastUsedModels = [];
      for (const row of rows) {
        let models = [];
        try {
          const parsed = JSON.parse(row.models_json);
          if (Array.isArray(parsed)) models = parsed;
        } catch { models = []; }
        if (row.is_last_used) {
          lastUsedModels = models;
          continue;
        }
        presets.push({
          id: row.id,
          name: row.name,
          models,
          isDefault: Boolean(row.is_default),
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        });
      }
      let rememberedRefFiles = [];
      if (creationId != null && creationId !== '' && expectedBindingRevision != null && expectedBindingRevision !== '') {
        try {
          const { id, bindingRevision } = assertCurrentBinding(creationId, expectedBindingRevision);
          const prefRow = store.one(`
            SELECT ref_files_json FROM creation_doc_version_prefs
            WHERE creation_id=? AND binding_revision=?
          `, id, bindingRevision);
          if (prefRow?.ref_files_json) {
            const parsed = JSON.parse(prefRow.ref_files_json);
            if (Array.isArray(parsed)) {
              rememberedRefFiles = parsed.filter(p => typeof p === 'string' && p.length > 0);
            }
          }
        } catch {
          rememberedRefFiles = [];
        }
      }
      return { presets, lastUsedModels, rememberedRefFiles };
    },

    savePreset({ presetId = null, name, models = [], isDefault = false } = {}) {
      const safeName = boundedText(String(name ?? '').trim(), LIMITS.docVersionPresetNameBytes, 'preset name', { required: true });
      const cleanModels = sanitizePresetModels(models);
      const id = presetId != null && presetId !== '' ? safeId(presetId) : `preset-${randomUUID().slice(0, 12)}`;
      if (id === '__last_used__') fail('INVALID_REQUEST', 'Reserved preset identifier');
      const ts = now();
      return store.transaction(() => {
        const existing = store.one('SELECT id, created_at FROM creation_doc_version_presets WHERE id=? AND is_last_used=0', id);
        if (!existing) {
          const countRow = store.one('SELECT COUNT(*) AS count FROM creation_doc_version_presets WHERE is_last_used=0');
          if (countRow.count >= LIMITS.docVersionMaxPresets) {
            fail('LIMIT_EXCEEDED', `Preset limit reached (${LIMITS.docVersionMaxPresets}). Delete an older preset first.`);
          }
        }
        if (isDefault) {
          store.run('UPDATE creation_doc_version_presets SET is_default=0 WHERE is_last_used=0');
        }
        if (existing) {
          store.run(`
            UPDATE creation_doc_version_presets
            SET name=?, models_json=?, is_default=?, updated_at=?
            WHERE id=? AND is_last_used=0
          `, safeName, JSON.stringify(cleanModels), isDefault ? 1 : 0, ts, id);
        } else {
          store.run(`
            INSERT INTO creation_doc_version_presets (id, name, models_json, is_default, is_last_used, created_at, updated_at)
            VALUES (?,?,?,?,0,?,?)
          `, id, safeName, JSON.stringify(cleanModels), isDefault ? 1 : 0, ts, ts);
        }
        return {
          preset: {
            id,
            name: safeName,
            models: cleanModels,
            isDefault: Boolean(isDefault),
            createdAt: existing?.created_at || ts,
            updatedAt: ts,
          },
        };
      });
    },

    deletePreset({ presetId } = {}) {
      const id = safeId(presetId);
      if (id === '__last_used__') fail('INVALID_REQUEST', 'Reserved preset identifier');
      const result = store.run('DELETE FROM creation_doc_version_presets WHERE id=? AND is_last_used=0', id);
      return { deleted: result.changes > 0, presetId: id };
    },

    recordLastUsedModels(models = []) {
      const cleanModels = sanitizePresetModels(models);
      const ts = now();
      store.run(`
        INSERT INTO creation_doc_version_presets (id, name, models_json, is_default, is_last_used, created_at, updated_at)
        VALUES ('__last_used__', 'Last used', ?, 0, 1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET models_json=excluded.models_json, updated_at=excluded.updated_at
      `, JSON.stringify(cleanModels), ts, ts);
      return cleanModels;
    },

    saveRememberedRefFiles(creationId, expectedBindingRevision, refFiles = []) {
      const normalized = [];
      const seen = new Set();
      for (const rawPath of Array.isArray(refFiles) ? refFiles : []) {
        if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
        try {
          const clean = normalizeDocFilePath(rawPath.trim());
          if (!seen.has(clean)) {
            seen.add(clean);
            normalized.push(clean);
            if (normalized.length >= LIMITS.docVersionMaxRefFiles) break;
          }
        } catch { /* ignore invalid paths */ }
      }
      const { id, bindingRevision } = assertCurrentBinding(creationId, expectedBindingRevision);
      const ts = now();
      store.run(`
        INSERT INTO creation_doc_version_prefs (creation_id, binding_revision, ref_files_json, updated_at)
        VALUES (?,?,?,?)
        ON CONFLICT(creation_id, binding_revision) DO UPDATE SET ref_files_json=excluded.ref_files_json, updated_at=excluded.updated_at
      `, id, bindingRevision, JSON.stringify(normalized), ts);
      return normalized;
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
          SELECT status, snapshot_batch_id FROM creation_doc_versions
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
        if (existing.snapshot_batch_id) {
          store.run(`
            DELETE FROM creation_doc_version_inputs
            WHERE creation_id=? AND binding_revision=? AND file_path=? AND batch_id=?
              AND NOT EXISTS (SELECT 1 FROM creation_doc_versions
                WHERE creation_id=? AND binding_revision=? AND file_path=? AND snapshot_batch_id=?)
          `, id, effectiveBinding, normalizedPath, existing.snapshot_batch_id,
          id, effectiveBinding, normalizedPath, existing.snapshot_batch_id);
        }
        return { deleted: true, versionId: safeVersionId, bindingRevision: currentBinding };
      });
    },
  };
}
