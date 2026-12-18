import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdir, open, rename } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import ctx from '../../../../agent/context.js';
import { resolveCreationWorkspaceBinding, resolveCreationWorkspaceRoot } from '../../../../agent/yeaft/creations/bridge.js';
import { resolveWorkItemPath, supportsCreationWorkbenchFiles, withCreationFiles } from '../../../../agent/workbench/work-item-path.js';
import { handleCopyFiles, handleCreateFile, handleDeleteFiles, handleListDirectory, handleMoveFiles, handleReadFile, handleUploadToDir, handleVideoChunk, handleVideoMetadata, handleWriteFile }
  from '../../../../agent/workbench/file-ops.js';
import { BUFFERABLE_TYPES } from '../../../../agent/connection/buffer.js';
import { createCreationBridge, createCreationService, createCreationStore, parseSource } from '../../../../agent/yeaft/creations/index.js';
import { dedupeContinuationOverlap } from '../../../../agent/yeaft/creations/doc-version-service.js';
import { buildDefaultReadingQaTools } from '../../../../agent/yeaft/creations/qa-tools.js';
import { createSessionDocVersionsHandler } from '../../../../agent/yeaft/creations/session-doc-versions-bridge.js';
import creationDocVersionsTool from '../../../../agent/yeaft/tools/creation-doc-versions.js';
import { resolveActiveToolNames } from '../../../../agent/yeaft/tools/activation.js';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, mkdir: vi.fn(fs.mkdir), open: vi.fn(fs.open), rename: vi.fn(fs.rename) };
});
vi.mock('node:child_process', async importOriginal => {
  const cp = await importOriginal();
  return { ...cp, spawn: vi.fn(cp.spawn) };
});
// Pass-through; a Windows test can act between a lookup and the next open.
const windowsHooks = vi.hoisted(() => ({ afterInspect: null }));
vi.mock('../../../../agent/yeaft/creations/windows-directory.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    inspectWindowsChild: (dirFd, name) => {
      const entry = actual.inspectWindowsChild(dirFd, name);
      windowsHooks.afterInspect?.(name, entry);
      return entry;
    },
  };
});

let dir;
let service;
let store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yeaft-creation-'));
  service = createCreationService({ yeaftDir: dir, bootId: 'boot-a', mediaUrlFor: (id, kind, mediaId) => `/mock/${id}/${kind}/${mediaId}` });
  store = service.store;
});
afterEach(async () => {
  await service?.close();
  rmSync(dir, { recursive: true, force: true });
});
const req = (op, payload = {}) => service.request({ op, payload });
const b64 = value => Buffer.from(value).toString('base64');
const err = code => expect.objectContaining({ code });

const storeModule = new URL('../../../../agent/yeaft/creations/store.js', import.meta.url).href;
function runExternalWorker(code) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    import { createCreationStore } from ${JSON.stringify(storeModule)};
    const store = createCreationStore({ yeaftDir: ${JSON.stringify(dir)} });
    ${code}
  `], { encoding: 'utf8', timeout: 10000 });
}

describe('Creation folder workspaces', () => {
  it('rechecks locks at the Agent write boundary when another tab locked the file', async () => {
    const rootDir = join(realpathSync(dir), 'writing');
    mkdirSync(rootDir);
    const context = { CONFIG: { yeaftDir: dir, serverUrl: 'wss://writing.example' }, agentId: 'writer', ws: new EventEmitter() };
    const messages = [];
    const bridge = createCreationBridge({ context, send: msg => messages.push(msg) });
    const request = async (op, payload) => {
      const requestId = `req-${messages.length}`;
      await bridge.request({ type: 'creation_request', requestId, op, payload, ownerId: 'writer', targetClientId: 'a' });
      const reply = messages.find(message => message.requestId === requestId);
      expect(reply.ok).toBe(true);
      return reply.data;
    };
    try {
      const { creation } = await request('create_creation', { rootDir });
      const scope = { creationId: creation.id, expectedBindingRevision: creation.workspaceBindingRevision };
      const save = vi.fn(async () => 'saved');
      const write = ids => bridge.withWritingLocks({ ...scope, _requestUserId: 'writer', expectedWritingLocks: ids }, join(rootDir, 'chapter.md'), save);
      await request('set_writing_state', { ...scope, filePath: 'chapter.md', revision: 0, state: {
        schema: 1, baseline: 'x', tasks: [], locks: [{ id: 'keep', start: 0, end: 1, original: 'x', level: 'fixed' }], history: [],
      } });
      await expect(write([])).rejects.toThrow(err('WRITING_LOCK_CONFLICT'));
      expect(save).not.toHaveBeenCalled();
      await expect(write(['keep'])).resolves.toBe('saved');
      // Approval happened under two locks. Unlocking before autosave can only
      // relax the constraints; a new or replacement lock must still block it.
      await expect(write(['other', 'keep'])).resolves.toBe('saved');
      await expect(write(['other'])).rejects.toThrow(err('WRITING_LOCK_CONFLICT'));
      await request('set_writing_state', { ...scope, filePath: 'chapter.md', revision: 1, state: {
        schema: 1, baseline: 'x', tasks: [], locks: [], history: [],
      } });
      await expect(write(['keep'])).resolves.toBe('saved');
    } finally { await bridge.close(); }
  });

  it('scopes writing revisions, rejects stale saves and recovers acknowledged retries without exporting the sidecar', async () => {
    const rootDir = join(dir, 'manuscript');
    mkdirSync(rootDir);
    const id = 'writing-test';
    const creation = store.createCreation({ id, rootDir });
    const key = { creationId: id, filePath: 'notes.md', expectedBindingRevision: creation.workspaceBindingRevision };
    const state = { schema: 1, baseline: 'body', tasks: [{ instruction: 'private-note' }], locks: [], history: [] };
    const save = { ...key, revision: 0, state };
    expect(req('set_writing_state', save)).toEqual({ revision: 1 });
    expect(req('set_writing_state', save)).toEqual({ revision: 1 });
    expect(() => req('set_writing_state', { ...save, state: { ...state, tasks: [] } })).toThrow(err('STALE'));
    expect(req('get_writing_state', { ...key, filePath: 'other.md' }).state).toBeNull();
    expect(req('get_writing_state', { ...key, filePath: null }).state).toBeNull();
    expect(() => req('get_writing_state', { ...key, expectedBindingRevision: 'stale' })).toThrow(err('STALE'));
    expect(JSON.stringify(req('get_creation', { creationId: id }))).not.toContain('private-note');
    await service.close();
    service = createCreationService({ yeaftDir: dir });
    expect(req('get_writing_state', key)).toEqual({ revision: 1, state });
    const board = { cards: [{ id: 'plan', path: 'interview.txt', policy: 'read' }], notes: [], excluded: ['future.md'] };
    expect(req('set_writing_state', { ...key, revision: 1, state: { ...state, board } })).toEqual({ revision: 2 });
    const legacy = { ...key, revision: 2, state: { ...state, tasks: [] } };
    expect(req('set_writing_state', legacy)).toEqual({ revision: 3 });
    expect(req('set_writing_state', legacy)).toEqual({ revision: 3 });
    expect(req('get_writing_state', key).state.board).toEqual(board);
    expect(() => req('set_writing_state', { ...key, revision: 3, state: { ...state, board: { ...board, cards: [null] } } })).toThrow(err('INVALID_REQUEST'));
  });
  it('defaults missing linkage on old records and validates, trims, and clears linkage', () => {
    const id = 'book';
    const defaults = { sessionId: null, projectId: null, rootDir: null };
    expect(store.createCreation({ id })).toMatchObject(defaults);
    store.run("UPDATE creations SET data=json_remove(data,'$.sessionId','$.projectId','$.rootDir') WHERE id=?", id);
    expect(store.getCreation(id)).toMatchObject(defaults);
    const folder = join(realpathSync(dir), 'external');
    mkdirSync(folder);
    const links = { sessionId: ' session:1 ', projectId: ' project-2 ', rootDir: `  ${folder}  ` };
    const canonical = { sessionId: 'session:1', projectId: 'project-2', rootDir: folder };
    expect(store.updateCreation(id, links)).toMatchObject(canonical);
    expect(store.updateCreation(id, { title: 'Renamed' })).toMatchObject(canonical);
    expect(store.createCreation({ ...links, id: 'linked' })).toMatchObject(canonical);
    expect(store.updateCreation(id, { sessionId: ' ', projectId: null, rootDir: null })).toMatchObject(defaults);
    for (const value of [1, 'invalid\0id', 'x'.repeat(257)]) {
      expect(() => store.updateCreation(id, { sessionId: value })).toThrow(err('INVALID_REQUEST'));
      expect(() => store.createCreation({ projectId: value })).toThrow(err('INVALID_REQUEST'));
    }
  });

  it('conditionally relinks a Creation only if the expected Session still matches', () => {
    const { id } = store.createCreation({ title: 'Book' });
    expect(store.updateCreation(id, { sessionId: 'original', expectedSessionId: null }).sessionId).toBe('original');
    expect(store.updateCreation(id, { sessionId: 'winner', expectedSessionId: 'original' }).sessionId).toBe('winner');
    expect(() => store.updateCreation(id, { sessionId: 'loser', expectedSessionId: 'original' })).toThrow(err('CONFLICT'));
    expect(store.getCreation(id)).toMatchObject({ sessionId: 'winner' });
    expect(store.getCreation(id)).not.toHaveProperty('expectedSessionId');
  });

  it('records, refreshes on relink, and clears the identity of a directly bound folder', () => {
    const id = 'direct-binding';
    const first = join(realpathSync(dir), 'first');
    const second = join(realpathSync(dir), 'second');
    mkdirSync(first);
    mkdirSync(second);
    const stored = () => JSON.parse(store.one('SELECT data FROM creations WHERE id=?', id).data);
    const identity = path => {
      const { dev, ino } = lstatSync(path, { bigint: true });
      return { dev: String(dev), ino: String(ino) };
    };
    store.createCreation({ id, rootDir: first });
    expect(stored()).toMatchObject({ rootDir: first, boundRootIdentity: identity(first) });
    renameSync(first, join(dir, 'first-original'));
    mkdirSync(first);
    expect(store.resolveWorkspaceBinding(id)).toBeNull();
    expect(store.resolveWorkspaceRoot(id)).toBeNull();
    store.updateCreation(id, { rootDir: second });
    expect(stored()).toMatchObject({ rootDir: second, boundRootIdentity: identity(second) });
    expect(store.resolveWorkspaceRoot(id)).toBe(second);
    store.updateCreation(id, { rootDir: null });
    expect(stored()).not.toHaveProperty('boundRootIdentity');
    expect(store.resolveWorkspaceRoot(id)).toBeNull();
  });

  it('initializes a private folder, copies original sources, and leaves planning to the native Session by default', () => {
    const creationId = 'workspace-book';
    const { creation, initialTurn } = req('create_creation', {
      id: creationId, title: 'Sky', prompt: 'Draft the story', initializeFolder: true,
      files: [{ name: 'notes/scene.txt', data: b64('Scene one') }, { name: 'notes\\scene.txt', data: b64('Scene two') }],
    });
    const root = realpathSync(join(store.root, '_workspaces', creationId));
    expect(creation.rootDir).toBe(root);
    expect(initialTurn).toBeUndefined();
    expect(store.listRuns(creationId)).toEqual([]);
    for (const name of ['docs', 'images', 'videos', 'sources']) {
      const stat = statSync(join(root, name));
      expect(stat.isDirectory()).toBe(true);
      if (process.platform !== 'win32') expect(stat.mode & 0o777).toBe(0o700);
    }
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('# Sky\n\nDraft the story\n');
    expect(readFileSync(join(root, 'sources', 'notes_scene.txt'), 'utf8')).toBe('Scene one');
    expect(readFileSync(join(root, 'sources', 'notes_scene-2.txt'), 'utf8')).toBe('Scene two');
    expect(() => store.transaction(() => {
      store.deleteCreation(creationId);
      expect(existsSync(root)).toBe(true);
      throw new Error('abort deletion');
    })).toThrow('abort deletion');
    req('delete_creation', { creationId, purgeWorkspace: true });
    expect(existsSync(root)).toBe(false);
    expect(existsSync(join(store.root, '_creations', creationId))).toBe(false);
    expect(store.listCreations()).toEqual([]);
  });

  it.each(['false', 1])('rejects non-boolean purgeWorkspace %j without deleting user files', purgeWorkspace => {
    const { creation } = req('create_creation', { initializeFolder: true });
    const note = join(creation.rootDir, 'docs', 'user.txt');
    writeFileSync(note, 'keep this');
    expect(() => req('delete_creation', { creationId: creation.id, purgeWorkspace })).toThrow(err('INVALID_REQUEST'));
    expect(store.getCreation(creation.id)).toEqual(creation);
    expect(readFileSync(note, 'utf8')).toBe('keep this');
  });

  it('preserves user files in supplied folders and protects historically linked legacy workspaces', () => {
    const external = join(dir, 'external');
    mkdirSync(join(external, 'sources'), { recursive: true });
    writeFileSync(join(external, 'README.md'), 'User readme');
    writeFileSync(join(external, 'sources', 'Notes.txt'), 'User notes');
    const { creation } = req('create_creation', { id: 'provided', initializeFolder: true, rootDir: external, textSources: ['Upload'] });
    expect(creation.rootDir).toBe(realpathSync(external));
    expect(readFileSync(join(external, 'README.md'), 'utf8')).toBe('User readme');
    expect(readFileSync(join(external, 'sources', 'Notes.txt'), 'utf8')).toBe('User notes');
    expect(readFileSync(join(external, 'sources', 'Notes-2.txt'), 'utf8')).toBe('Upload');
    req('delete_creation', { creationId: 'provided', purgeWorkspace: true });
    expect(existsSync(join(external, 'README.md'))).toBe(true);

    const legacy = join(store.root, 'workspaces', 'legacy');
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, 'keep.txt'), 'legacy data');
    store.createCreation({ id: 'legacy' });
    store.run("UPDATE creations SET data=json_set(data,'$.rootDir',?) WHERE id='legacy'", legacy);
    expect(store.resolveWorkspaceRoot('legacy')).toBe(legacy);
    store.deleteCreation('legacy');
    expect(readFileSync(join(legacy, 'keep.txt'), 'utf8')).toBe('legacy data');
  });

  it.runIf(process.platform === 'win32')('initializes a Windows project in place and preserves its files on retry and deletion', () => {
    const rootDir = join(dir, '设计 Project');
    mkdirSync(join(rootDir, 'DoCs'), { recursive: true });
    writeFileSync(join(rootDir, 'ReadMe.Md'), 'Existing project');
    const payload = { title: 'Design Doc', category: 'design', importKey: 'bind-folder:design', initializeFolder: true, rootDir,
      files: [{ name: '参考.txt', data: b64('source bytes') }] };
    const { creation } = req('create_creation', payload);
    expect(req('create_creation', payload)).toMatchObject({ deduplicated: true, creation: { id: creation.id, rootDir } });
    expect(store.resolveWorkspaceBinding(creation.id).boundRootIdentity.windowsFileId).toMatch(/^[a-f0-9]{48}$/);
    expect(readdirSync(rootDir).sort()).toEqual(['DoCs', 'ReadMe.Md', 'images', 'sources', 'videos'].sort());
    req('delete_creation', { creationId: creation.id, purgeWorkspace: true });
    expect(readFileSync(join(rootDir, 'ReadMe.Md'), 'utf8')).toBe('Existing project');
    expect(readFileSync(join(rootDir, 'sources', '参考.txt'), 'utf8')).toBe('source bytes');
  });

  it.runIf(process.platform === 'win32')('rejects a Windows junction during preflight without publishing any output', () => {
    const rootDir = join(dir, 'project'), other = join(dir, 'other');
    mkdirSync(rootDir); mkdirSync(other);
    symlinkSync(other, join(rootDir, 'sources'), 'junction');
    expect(() => req('create_creation', { rootDir, initializeFolder: true, textSources: ['source bytes'] })).toThrow(err('INVALID_PATH'));
    expect(readdirSync(rootDir)).toEqual(['sources']);
    expect(readdirSync(other)).toEqual([]);
    expect(store.listCreations()).toEqual([]);
  });

  it.runIf(process.platform === 'win32').each(['original', 'replacement'])('recovers a Windows reservation only on its original file (%s)', variant => {
    const rootDir = join(dir, 'project');
    mkdirSync(rootDir);
    const payload = { rootDir, initializeFolder: true, id: 'win-retry', title: 'Design Doc', importKey: 'bind-folder:win-retry' };
    const transact = store.transaction.bind(store);
    const hook = vi.spyOn(store, 'transaction').mockImplementation(fn => {
      const result = transact(fn);
      if (!store.tx) {
        const row = store.one('SELECT published_outputs_json FROM creation_materialization_journal WHERE creation_id=?', payload.id);
        if (row && JSON.parse(row.published_outputs_json).readme?.complete === false) throw new Error('test interruption');
      }
      return result;
    });
    try { expect(() => store.createCreation(payload)).toThrow('test interruption'); } finally { hook.mockRestore(); }
    const path = join(rootDir, 'README.md');
    if (variant === 'replacement') renameSync(path, join(rootDir, 'old-reservation'));
    writeFileSync(path, '# Des');
    if (variant === 'replacement') {
      expect(() => store.createCreation(payload)).toThrow(err('CONFLICT'));
      expect(readFileSync(path, 'utf8')).toBe('# Des');
    } else {
      expect(store.createCreation(payload)).toMatchObject({ rootDir, deduplicated: true });
      expect(readFileSync(path, 'utf8')).toBe('# Design Doc\n\n\n');
    }
  });

  it('rejects private storage roots and their ancestors with real sibling namespaces', () => {
    const namespace = ownerId => ({ yeaftDir: dir,
      namespaceKey: createHash('sha256').update(`server\0agent\0${ownerId}`).digest('hex').slice(0, 24),
      namespaceBinding: { ownerId, serverUrl: 'server', agentId: 'agent' } });
    const first = createCreationStore(namespace('first'));
    const second = createCreationStore(namespace('second'));
    try {
      first.createCreation({ id: 'book' });
      const sibling = second.createCreation({ id: 'book', initializeFolder: true }).rootDir;
      for (const rootDir of [second.root, sibling, first.creationsRoot, realpathSync(dir), dirname(realpathSync(dir))]) {
        expect(() => first.createCreation({ id: 'other', rootDir })).toThrow(err('INVALID_PATH'));
        expect(() => first.updateCreation('book', { rootDir })).toThrow(err('INVALID_PATH'));
        expect(() => first.ensureWorkspace('book', { rootDir })).toThrow(err('INVALID_PATH'));
        first.run("UPDATE creations SET data=json_set(data,'$.rootDir',?) WHERE id='book'", rootDir);
        expect(first.resolveWorkspaceRoot('book')).toBeNull();
        first.run("UPDATE creations SET data=json_remove(data,'$.rootDir') WHERE id='book'");
      }
      first.run("UPDATE creations SET data=json_set(data,'$.rootDir',?) WHERE id='book'", sibling);
      first.deleteCreation('book');
      expect(readFileSync(join(sibling, 'README.md'), 'utf8')).toContain('Untitled creation');
    } finally { first.close(); second.close(); }
  });

  it('upgrades a legacy cache and allows the workspaces ID beside legacy workspace data', async () => {
    const legacy = join(store.root, 'workspaces', 'other-id');
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, 'keep.txt'), 'legacy workspace');
    store.createCreation({ id: 'old' });
    const [source] = store.addSources('old', { textSources: ['legacy notes'] });
    const asset = store.saveAsset('old', { ext: 'md', content: 'legacy asset' });
    renameSync(join(store.root, '_creations', 'old'), join(store.root, 'old'));
    store.db.exec('ALTER TABLE creations DROP COLUMN cache_dir');
    const reader = createCreationStore({ yeaftDir: dir, readOnly: true });
    try { expect(reader.getSource('old', source.id).chunks[0].text).toBe('legacy notes'); }
    finally { reader.close(); }
    await service.close();
    service = createCreationService({ yeaftDir: dir });
    store = service.store;
    expect(store.one("SELECT cache_dir FROM creations WHERE id='old'").cache_dir).toBeNull();
    expect(store.readMediaRange('old', 'asset', asset.id).bytes.toString()).toBe('legacy asset');
    const workspaces = store.createCreation({ id: 'workspaces', initializeFolder: true });
    expect(workspaces.rootDir).toBe(join(store.root, '_workspaces', 'workspaces'));
    const [current] = store.addSources('workspaces', { textSources: ['new cache'] });
    const cache = join(store.root, '_creations', 'workspaces');
    expect(store.one("SELECT cache_dir FROM creations WHERE id='workspaces'").cache_dir).toBe(cache);
    expect(readFileSync(join(cache, 'sources', current.id, 'original'), 'utf8')).toBe('new cache');
    store.deleteCreation('old');
    expect(existsSync(join(store.root, 'old'))).toBe(false);
    store.deleteCreation('workspaces');
    expect(existsSync(cache)).toBe(false);
    expect(readFileSync(join(legacy, 'keep.txt'), 'utf8')).toBe('legacy workspace');
  });

  it('migrates only the recorded payloads of a pre-upgrade workspaces Creation', async () => {
    const id = 'workspaces';
    const legacy = join(store.root, id);
    const cache = join(store.root, '_creations', id);
    store.createCreation({ id });
    const [source] = store.addSources(id, { textSources: ['legacy notes'] });
    const asset = store.saveAsset(id, { ext: 'md', content: 'legacy asset' });
    const node = store.createNode(id, { id: 'draft', content: 'legacy revision' });
    renameSync(cache, legacy);
    const sibling = join(legacy, 'other-id', 'README.md');
    mkdirSync(dirname(sibling));
    writeFileSync(sibling, 'sibling workspace');
    const originalSibling = statSync(sibling);
    const unrelated = join(legacy, 'sources', 'unrecorded.txt');
    writeFileSync(unrelated, 'leave alone');
    store.db.exec('ALTER TABLE creations DROP COLUMN cache_dir');
    await service.close();
    service = createCreationService({ yeaftDir: dir });
    store = service.store;
    expect(store.one('SELECT cache_dir FROM creations WHERE id=?', id).cache_dir).toBe(cache);
    expect(store.getSource(id, source.id).chunks[0].text).toBe('legacy notes');
    expect(store.readMediaRange(id, 'source', source.id).bytes.toString()).toBe('legacy notes');
    expect(store.readMediaRange(id, 'asset', asset.id).bytes.toString()).toBe('legacy asset');
    expect(store.getRevision(id, node.id, node.currentRevId).content).toBe('legacy revision');
    expect(readdirSync(join(cache, 'sources'))).toEqual([source.id]);
    expect(existsSync(join(cache, 'other-id'))).toBe(false);
    store.deleteCreation(id, { purgeWorkspace: true });
    expect(existsSync(cache)).toBe(false);
    expect(readFileSync(unrelated, 'utf8')).toBe('leave alone');
    expect(readFileSync(sibling, 'utf8')).toBe('sibling workspace');
    expect(statSync(sibling)).toMatchObject({ ino: originalSibling.ino, mtimeMs: originalSibling.mtimeMs });
  });

  it('reclaims caches by default and only purges generated workspaces on explicit opt-in', () => {
    const external = join(dir, 'external');
    mkdirSync(external);
    writeFileSync(join(external, 'keep.txt'), 'user data');
    for (const id of ['generated', 'purged', 'external']) {
      const { rootDir } = store.createCreation({ id, initializeFolder: true, ...(id === 'external' && { rootDir: external }) });
      store.addSources(id, { textSources: ['source'] });
      store.createNode(id, { id: 'draft', content: 'revision' });
      store.saveAsset(id, { ext: 'md', content: 'export' }, { exportFile: true });
      const cache = join(store.root, '_creations', id);
      const expected = ['artifacts', 'assets', 'sources'];
      if (id === 'external') {
        expected.unshift('.staging');
        expect(readdirSync(join(cache, '.staging'))).toEqual([]);
      }
      expect(readdirSync(cache).sort()).toEqual(expected);
      const doc = join(rootDir, 'docs', 'keep.md');
      writeFileSync(doc, 'user draft');
      if (id === 'generated') store.deleteCreation(id);
      else store.deleteCreation(id, { purgeWorkspace: true });
      expect(existsSync(cache)).toBe(false);
      if (id === 'purged') expect(existsSync(rootDir)).toBe(false);
      else expect(readFileSync(doc, 'utf8')).toBe('user draft');
      expect(store.createCreation({ id }).rootDir).toBeNull();
    }
    expect(readFileSync(join(external, 'keep.txt'), 'utf8')).toBe('user data');
  });

  it.each(['protected', 'shared'])('preserves a %s generated workspace', mode => {
    const { rootDir } = store.createCreation({ id: 'generated', initializeFolder: true });
    if (mode === 'protected') store.run('INSERT INTO protected_workspaces VALUES (?)', rootDir);
    else {
      store.createCreation({ id: 'other' });
      // Even without a history row, another live root reference is enough.
      store.run("UPDATE creations SET data=json_set(data,'$.rootDir',?) WHERE id='other'", rootDir);
      store.run('DELETE FROM protected_workspaces WHERE root_dir=?', rootDir);
    }
    store.deleteCreation('generated', { purgeWorkspace: true });
    expect(readFileSync(join(rootDir, 'README.md'), 'utf8')).toContain('Untitled creation');
  });

  it.each([false, true])('uses an exclusive final-path write on EXDEV (concurrent file=%s)', concurrent => {
    const rootDir = join(dir, 'external');
    mkdirSync(rootDir);
    const module = new URL('../../../../agent/yeaft/creations/store.js', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { createCreationStore } from ${JSON.stringify(module)};
      fs.linkSync = (temp, dest) => {
        if (${concurrent}) fs.writeFileSync(dest, 'concurrent user file');
        throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
      };
      syncBuiltinESMExports();
      const store = createCreationStore({ yeaftDir: ${JSON.stringify(dir)} });
      try {
        store.createCreation({ id: 'cross-device', initializeFolder: true, rootDir: ${JSON.stringify(rootDir)} });
      } catch (error) {
        if (!${concurrent} || error.code !== 'CONFLICT') throw error;
        process.exitCode = 79;
      }
    `], { encoding: 'utf8', timeout: 10000 });
    expect(result.status, result.stderr).toBe(concurrent ? 79 : 0);
    expect(readFileSync(join(rootDir, 'README.md'), 'utf8')).toBe(concurrent ? 'concurrent user file' : '# Untitled creation\n\n\n');
    expect(readdirSync(rootDir).sort()).toEqual(['README.md', 'docs', 'images', 'sources', 'videos']);
    expect(store.getCreation('cross-device').rootDir).toBe(concurrent ? null : rootDir);
    store.deleteCreation('cross-device');
    expect(existsSync(join(store.root, '_creations', 'cross-device'))).toBe(false);
    expect(existsSync(join(rootDir, 'README.md'))).toBe(true);
  });

  it.each(['mkdir', 'link', 'EXDEV open', 'unavailable'])('confines external publication with pinned handles (%s)', mode => {
    const id = 'pinned';
    const ancestor = join(dir, 'parent');
    const rootDir = join(ancestor, 'workspace');
    const redirected = join(dir, 'redirected');
    mkdirSync(rootDir, { recursive: true });
    mkdirSync(join(redirected, 'workspace', 'docs'), { recursive: true });
    store.createCreation({ id });
    store.createNode(id, { title: 'Pinned', content: 'draft' });
    const result = runExternalWorker(`
      const mode = ${JSON.stringify(mode)};
      const ancestor = ${JSON.stringify(ancestor)};
      const root = ${JSON.stringify(rootDir)};
      const { existsSync, mkdirSync, linkSync, openSync, realpathSync } = fs;
      let swapped = false;
      const swap = (anchor, expectedParent) => {
        assert.match(anchor, /^\\/proc\\/self\\/fd\\/\\d+\\/[^/]+$/);
        assert.equal(realpathSync(path.dirname(anchor)), expectedParent);
        swapped = true;
        fs.renameSync(ancestor, ancestor + '-moved');
        fs.symlinkSync(${JSON.stringify(redirected)}, ancestor, 'dir');
      };
      fs.existsSync = filename => mode === 'unavailable' && filename === '/proc/self/fd' ? false : existsSync(filename);
      fs.mkdirSync = (filename, ...args) => {
        if (mode === 'mkdir' && filename.endsWith('/docs')) swap(filename, root);
        return mkdirSync(filename, ...args);
      };
      fs.linkSync = (source, dest) => {
        if (dest.endsWith('/Pinned.md')) {
          if (mode === 'link') swap(dest, root + '/docs');
          if (mode === 'EXDEV open') throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
        }
        return linkSync(source, dest);
      };
      fs.openSync = (filename, flags, ...args) => {
        if (mode === 'EXDEV open' && filename.endsWith('/Pinned.md') && (flags & fs.constants.O_EXCL)) {
          assert.ok(flags & fs.constants.O_NOFOLLOW);
          swap(filename, root + '/docs');
        }
        return openSync(filename, flags, ...args);
      };
      syncBuiltinESMExports();
      const descriptors = new Set(fs.readdirSync('/proc/self/fd'));
      assert.throws(() => store.ensureWorkspace(${JSON.stringify(id)}, { rootDir: root }),
        { code: mode === 'unavailable' ? 'UNSUPPORTED' : 'INVALID_PATH' });
      assert.equal(swapped, mode !== 'unavailable');
      assert.deepEqual(new Set(fs.readdirSync('/proc/self/fd')), descriptors);
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(readdirSync(join(redirected, 'workspace')).sort()).toEqual(['docs']);
    expect(readdirSync(join(redirected, 'workspace', 'docs'))).toEqual([]);
    expect(store.getCreation(id).rootDir).toBeNull();
    if (mode === 'unavailable') expect(store.all('SELECT * FROM creation_materialization_journal')).toEqual([]);
  });

  it('rejects a root inode replacement after publication and on retry', () => {
    const id = 'replaced-root';
    const rootDir = join(dir, 'external');
    const moved = join(dir, 'original');
    mkdirSync(rootDir);
    const { dev, ino } = statSync(rootDir, { bigint: true });
    store.createCreation({ id });
    store.createNode(id, { id: 'draft', title: 'Draft', content: 'Draft body' });
    const journal = () => store.one('SELECT * FROM creation_materialization_journal WHERE creation_id=?', id);
    const result = runExternalWorker(`
      const tx = store.transaction.bind(store);
      let swapped = false;
      store.transaction = fn => tx(() => {
        const row = store.one('SELECT * FROM creation_materialization_journal WHERE creation_id=?', ${JSON.stringify(id)});
        if (!swapped && row?.temp_files_json === '[]' && JSON.parse(row.published_outputs_json)['node:draft']) {
          fs.renameSync(${JSON.stringify(rootDir)}, ${JSON.stringify(moved)});
          fs.mkdirSync(${JSON.stringify(rootDir)});
          swapped = true;
        }
        return fn();
      });
      assert.throws(() => store.ensureWorkspace(${JSON.stringify(id)}, { rootDir: ${JSON.stringify(rootDir)} }),
        error => ['CONFLICT', 'INVALID_PATH'].includes(error.code));
      assert.ok(swapped);
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(statSync(rootDir, { bigint: true }).ino).not.toBe(ino);
    expect(store.getCreation(id).rootDir).toBeNull();
    const retained = journal();
    expect(JSON.parse(retained.planned_outputs_json)).toMatchObject({ root_dev: String(dev), root_ino: String(ino) });
    expect(JSON.parse(retained.published_outputs_json)['node:draft']).toBe(join('docs', 'Draft.md'));
    expect(() => store.ensureWorkspace(id, { rootDir })).toThrow(err('INVALID_PATH'));
    expect(journal()).toEqual(retained);
    expect(readdirSync(rootDir)).toEqual([]);
    expect(readFileSync(join(moved, 'docs', 'Draft.md'), 'utf8')).toBe('Draft body');
  });

  it.each(['empty', 'partial', 'different inode', 'non-prefix', 'deleted node'])('recovers or rejects an interrupted EXDEV write (%s)', mode => {
    const id = 'cross-device-retry';
    const rootDir = join(dir, 'external');
    mkdirSync(rootDir);
    store.createCreation({ id });
    store.createNode(id, { id: 'draft', title: 'Draft', content: 'Draft body' });
    const dest = join(rootDir, 'docs', 'Draft.md');
    const crashed = runExternalWorker(`
      const { linkSync, writeFileSync } = fs;
      fs.linkSync = (temp, dest) => {
        if (dest.endsWith('/Draft.md')) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
        return linkSync(temp, dest);
      };
      fs.writeFileSync = (fd, bytes, ...args) => {
        if (typeof fd === 'number' && fs.readlinkSync('/proc/self/fd/' + fd) === ${JSON.stringify(dest)}) {
          writeFileSync(fd, bytes.subarray(0, ${mode === 'empty' ? 0 : 4}));
          process.exit(79);
        }
        return writeFileSync(fd, bytes, ...args);
      };
      syncBuiltinESMExports();
      store.ensureWorkspace(${JSON.stringify(id)}, { rootDir: ${JSON.stringify(rootDir)} });
    `);
    expect(crashed.status, crashed.stderr).toBe(79);
    const journal = () => store.one('SELECT * FROM creation_materialization_journal WHERE creation_id=?', id);
    const { dev, ino } = statSync(dest, { bigint: true });
    const pending = { relPath: join('docs', 'Draft.md'), dev: String(dev), ino: String(ino), complete: false,
      sha256: createHash('sha256').update('Draft body').digest('hex') };
    expect(JSON.parse(journal().published_outputs_json)['node:draft']).toEqual(pending);
    expect(readFileSync(dest, 'utf8')).toBe(mode === 'empty' ? '' : 'Draf');
    if (mode === 'deleted node') {
      store.deleteNode(id, 'draft');
      expect(() => store.ensureWorkspace(id, { rootDir })).toThrow(expect.objectContaining({
        code: 'CONFLICT', message: 'Incomplete external materialization output remains unresolved',
      }));
      expect(JSON.parse(journal().published_outputs_json)['node:draft']).toEqual(pending);
      expect(store.getCreation(id).rootDir).toBeNull();
      expect(readFileSync(dest, 'utf8')).toBe('Draf');
    } else if (mode === 'different inode' || mode === 'non-prefix') {
      if (mode === 'different inode') renameSync(dest, join(rootDir, 'original'));
      const userBytes = mode === 'different inode' ? 'Draf' : 'user';
      writeFileSync(dest, userBytes);
      expect(() => store.ensureWorkspace(id, { rootDir })).toThrow(err('CONFLICT'));
      expect(readFileSync(dest, 'utf8')).toBe(userBytes);
      expect(JSON.parse(journal().published_outputs_json)['node:draft']).toEqual(pending);
      expect(store.getCreation(id).rootDir).toBeNull();
    } else {
      let completed;
      const run = store.run.bind(store);
      const checkpoint = vi.spyOn(store, 'run').mockImplementation((sql, ...args) => {
        if (sql.startsWith('DELETE FROM creation_materialization_journal')) {
          completed = JSON.parse(journal().published_outputs_json)['node:draft'];
        }
        return run(sql, ...args);
      });
      try { expect(store.ensureWorkspace(id, { rootDir })).toMatchObject({ rootDir, materialized: true }); }
      finally { checkpoint.mockRestore(); }
      expect(completed).toEqual({ ...pending, complete: true });
      expect(statSync(dest, { bigint: true }).ino).toBe(ino);
      expect(readFileSync(dest, 'utf8')).toBe('Draft body');
      expect(journal()).toBeUndefined();
    }
  });

  it.each(['edited', 'conflict'])('recovers a real interrupted external publication (%s)', mode => {
    const id = 'journaled';
    const rootDir = join(dir, 'external');
    mkdirSync(rootDir);
    store.createCreation({ id });
    for (const [nodeId, title] of [['first', 'First'], ['second', 'Second'], ['third', 'Third']]) {
      store.createNode(id, { id: nodeId, title, content: `Draft ${nodeId}` });
    }
    // Kill publication after the kernel link, before SQLite can record it.
    const module = new URL('../../../../agent/yeaft/creations/store.js', import.meta.url).href;
    const crashed = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { createCreationStore } from ${JSON.stringify(module)};
      const { linkSync } = fs;
      fs.linkSync = (temp, path) => {
        linkSync(temp, path);
        if (path.endsWith('Second.md')) process.exit(79);
      };
      syncBuiltinESMExports();
      createCreationStore({ yeaftDir: ${JSON.stringify(dir)} }).ensureWorkspace(${JSON.stringify(id)}, { rootDir: ${JSON.stringify(rootDir)} });
    `], { encoding: 'utf8', timeout: 10000 });
    expect(crashed.status, crashed.stderr).toBe(79);
    const journal = () => store.one('SELECT * FROM creation_materialization_journal WHERE creation_id=?', id);
    const row = journal();
    expect(row.target_dir).toBe(rootDir);
    const [{ path: temp }] = JSON.parse(row.temp_files_json);
    expect(dirname(temp)).toBe(join(store.root, '_creations', id, '.staging'));
    const docs = join(rootDir, 'docs');
    const first = join(docs, 'First.md');
    const second = join(docs, 'Second.md');
    const third = join(docs, 'Third.md');
    expect(statSync(temp).ino).toBe(statSync(second).ino);
    expect(readdirSync(docs).sort()).toEqual(['First.md', 'Second.md']);
    expect(JSON.parse(row.published_outputs_json)).toMatchObject({ 'node:first': join('docs', 'First.md') });
    expect(JSON.parse(row.planned_outputs_json)['node:third']).toEqual({ relPath: join('docs', 'Third.md'),
      sha256: createHash('sha256').update('Draft third').digest('hex') });
    writeFileSync(first, 'edited saved draft');
    writeFileSync(second, 'edited before publication was recorded');
    if (mode === 'conflict') {
      writeFileSync(third, 'third-party draft');
      expect(() => store.ensureWorkspace(id, { rootDir })).toThrow(err('CONFLICT'));
      expect(store.getCreation(id).rootDir).toBeNull();
      expect(journal()).toBeDefined();
      expect(readFileSync(third, 'utf8')).toBe('third-party draft');
    } else {
      expect(store.ensureWorkspace(id, { rootDir })).toMatchObject({ rootDir, materialized: true });
      expect(store.getCreation(id).rootDir).toBe(rootDir);
      expect(journal()).toBeUndefined();
      expect(readFileSync(third, 'utf8')).toBe('Draft third');
    }
    expect(existsSync(temp)).toBe(false);
    expect(readdirSync(docs).sort()).toEqual(['First.md', 'Second.md', 'Third.md']);
    expect(readFileSync(first, 'utf8')).toBe('edited saved draft');
    expect(readFileSync(second, 'utf8')).toBe('edited before publication was recorded');
  });

  it.each([['retry', false], ['retry', true], ['delete', false], ['delete', true]])('handles %s after external publication crashes (temp replaced=%s)', (outcome, replaced) => {
    const id = 'journaled-import';
    const rootDir = join(dir, 'external');
    mkdirSync(rootDir);
    const payload = { id, importKey: 'bind-folder:journaled', initializeFolder: true, rootDir, title: 'Journaled',
      textSources: [{ name: 'Initial.txt', text: 'raw source' }], starterNode: { title: 'Draft', content: 'initial draft' } };
    const module = new URL('../../../../agent/yeaft/creations/service.js', import.meta.url).href;
    const crashed = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { createCreationService } from ${JSON.stringify(module)};
      const { linkSync } = fs;
      fs.linkSync = (temp, path) => {
        linkSync(temp, path);
        if (path.endsWith('Initial.txt')) process.exit(79);
      };
      syncBuiltinESMExports();
      createCreationService({ yeaftDir: ${JSON.stringify(dir)} }).request({ op: 'create_creation', payload: ${JSON.stringify(payload)} });
    `], { encoding: 'utf8', timeout: 10000 });
    expect(crashed.status, crashed.stderr).toBe(79);
    const journal = () => store.one('SELECT * FROM creation_materialization_journal WHERE creation_id=?', id);
    expect(store.getCreation(id).rootDir).toBeNull();
    expect(store.one('SELECT creation_id FROM creation_import_keys WHERE import_key=?', payload.importKey)?.creation_id).toBe(id);
    const [source] = store.listSources(id);
    expect(store.readMediaRange(id, 'source', source.id).bytes.toString()).toBe('raw source');
    const row = journal();
    expect(row.target_dir).toBe(rootDir);
    expect(JSON.parse(row.published_outputs_json)).toMatchObject({ readme: 'README.md' });
    expect(req('find_by_folder', { rootDir })).toMatchObject({ creation: { id, rootDir: null } });
    const [tempEntry] = JSON.parse(row.temp_files_json);
    const { path: temp } = tempEntry;
    expect(dirname(temp)).toBe(join(store.root, '_creations', id, '.staging'));
    const sources = join(rootDir, 'sources');
    const published = join(sources, 'Initial.txt');
    const { dev, ino } = statSync(published, { bigint: true });
    expect(tempEntry).toEqual({ path: temp, dev: String(dev), ino: String(ino), relPath: join('sources', 'Initial.txt') });
    expect(readdirSync(sources)).toEqual(['Initial.txt']);
    expect(statSync(temp, { bigint: true }).ino).toBe(ino);
    if (replaced) {
      rmSync(temp);
      writeFileSync(temp, 'replacement file');
      expect(statSync(temp, { bigint: true }).ino).not.toBe(ino);
    }
    // Reconciliation can prove ownership of an edited output only if the original temp survives.
    const expectedSource = replaced && outcome === 'retry' ? 'raw source' : 'user edited';
    writeFileSync(published, expectedSource);
    const legacyTemp = join(rootDir, '.creation-tmp-legacy');
    writeFileSync(legacyTemp, 'legacy external file');
    const legacyStat = lstatSync(legacyTemp, { bigint: true });
    const legacyEntry = { path: legacyTemp, dev: String(legacyStat.dev), ino: String(legacyStat.ino) };
    store.run('UPDATE creation_materialization_journal SET temp_files_json=? WHERE creation_id=?',
      JSON.stringify([tempEntry, legacyEntry]), id);
    if (outcome === 'retry') {
      const retry = req('create_creation', { ...payload, id: 'ignored-on-retry', textSources: ['do not ingest again'] });
      expect(retry).toMatchObject({ deduplicated: true, creation: { id, rootDir } });
      expect(retry.sources.map(item => item.id)).toEqual([source.id]);
      expect(retry.nodes).toHaveLength(1);
      expect(store.listCreations()).toHaveLength(1);
      expect(readFileSync(join(rootDir, 'docs', 'Draft.md'), 'utf8')).toBe('initial draft');
    } else {
      const outsideTemp = join(dir, '.creation-tmp-outside');
      const unownedFile = join(rootDir, 'user-file');
      const symbolicTemp = join(rootDir, '.creation-tmp-symlink');
      writeFileSync(outsideTemp, 'outside');
      writeFileSync(unownedFile, 'inside');
      symlinkSync(outsideTemp, symbolicTemp);
      store.run('UPDATE creation_materialization_journal SET temp_files_json=? WHERE creation_id=?',
        JSON.stringify([tempEntry, legacyEntry, ...[outsideTemp, unownedFile, symbolicTemp].map(path => {
          const { dev, ino } = lstatSync(path, { bigint: true });
          return { path, dev: String(dev), ino: String(ino) };
        })]), id);
      expect(store.deleteCreation(id)).toEqual({ deleted: true, id });
      expect(store.listCreations()).toEqual([]);
      expect(existsSync(join(store.root, '_creations', id))).toBe(false);
      expect(readFileSync(outsideTemp, 'utf8')).toBe('outside');
      expect(readFileSync(unownedFile, 'utf8')).toBe('inside');
      expect(lstatSync(symbolicTemp).isSymbolicLink()).toBe(true);
    }
    expect(journal()).toBeUndefined();
    expect(existsSync(temp)).toBe(replaced && outcome === 'retry');
    if (replaced && outcome === 'retry') expect(readFileSync(temp, 'utf8')).toBe('replacement file');
    expect(readdirSync(sources)).toEqual(['Initial.txt']);
    expect(readFileSync(published, 'utf8')).toBe(expectedSource);
    expect(readFileSync(join(rootDir, 'README.md'), 'utf8')).toBe('# Journaled\n\n\n');
    expect(readFileSync(legacyTemp, 'utf8')).toBe('legacy external file');
  });

  it.each(['external', 'generated'])('reconciles a partially published %s workspace without suffixing matching files', async location => {
    const id = 'interrupted';
    store.createCreation({ id });
    store.createNode(id, { title: 'Doc', content: '# Draft' });
    store.createNode(id, { title: 'Other', content: 'Missing output' });
    const image = store.saveAsset(id, { ext: 'svg', content: '<svg></svg>' });
    const rootDir = location === 'external' ? join(dir, 'outside') : join(store.root, '_workspaces', id);
    mkdirSync(join(rootDir, 'docs'), { recursive: true });
    mkdirSync(join(rootDir, 'images'));
    writeFileSync(join(rootDir, 'docs', 'Doc.md'), 'User draft');
    writeFileSync(join(rootDir, 'docs', 'Doc-2.md'), '# Draft');
    writeFileSync(join(rootDir, 'images', `${image.id}.svg`), '<svg></svg>');
    const stale = join(dirname(rootDir), `.staging-${id}.stale`);
    if (location === 'generated') mkdirSync(stale);
    await service.close();
    service = createCreationService({ yeaftDir: dir });
    store = service.store;
    expect(store.getCreation(id).rootDir).toBeNull();
    expect(store.ensureWorkspace(id, location === 'external' ? { rootDir } : {})).toMatchObject({ rootDir, materialized: true });
    expect(readdirSync(join(rootDir, 'docs')).sort()).toEqual(['Doc-2.md', 'Doc.md', 'Other.md']);
    expect(readdirSync(join(rootDir, 'images'))).toEqual([`${image.id}.svg`]);
    expect(readFileSync(join(rootDir, 'docs', 'Doc.md'), 'utf8')).toBe('User draft');
    expect(existsSync(stale)).toBe(false);
    expect(store.ensureWorkspace(id)).toMatchObject({ rootDir, materialized: false });
  });

  it('rejects new cache-tree links on create, update and workspace setup', () => {
    store.createCreation({ id: 'cache-owner' });
    store.createCreation({ id: 'linked' });
    const rootDir = join(store.root, 'cache-owner', 'sources');
    mkdirSync(rootDir, { recursive: true });
    writeFileSync(join(rootDir, 'keep.txt'), 'workspace data');
    for (const path of [rootDir, store.root, join(store.root, 'cache-owner', 'missing')]) {
      expect(() => store.createCreation({ id: 'new-link', rootDir: path })).toThrow(err('INVALID_PATH'));
      expect(() => store.updateCreation('linked', { rootDir: path })).toThrow(err('INVALID_PATH'));
      expect(() => store.ensureWorkspace('linked', { rootDir: path })).toThrow(err('INVALID_PATH'));
    }
    expect(store.getCreation('linked').rootDir).toBeNull();
    expect(readdirSync(rootDir)).toEqual(['keep.txt']);
  });

  it.each([['sources', false], ['sources/nested', true], ['custom-ws', false]])(
    'preserves legacy %s workspace after its link is removed (unlink=%s) and the cache owner is deleted',
    async (workspace, unlink) => {
      store.createCreation({ id: 'cache-owner' });
      store.createCreation({ id: 'linked' });
      store.run("UPDATE creations SET cache_dir=NULL WHERE id='cache-owner'");
      const cache = join(store.root, 'cache-owner');
      const rootDir = join(cache, workspace);
      mkdirSync(rootDir, { recursive: true });
      writeFileSync(join(rootDir, 'keep.txt'), 'workspace data without a marker');
      mkdirSync(join(cache, 'exports'));
      writeFileSync(join(cache, 'exports', 'discard.txt'), 'internal cache');
      mkdirSync(join(cache, 'assets', 'marked'), { recursive: true });
      writeFileSync(join(cache, 'assets', 'marked', 'README.md'), 'unregistered workspace marker');

      // Emulate the pre-guard schema and upgrade with a legacy root already stored.
      store.db.exec(`DROP TRIGGER creation_workspace_insert; DROP TRIGGER creation_workspace_update;
        DROP TRIGGER creation_workspace_delete; DROP TABLE protected_workspaces;`);
      store.run("UPDATE creations SET data=json_set(data,'$.rootDir',?) WHERE id='linked'", rootDir);
      const reopen = async () => {
        await service.close();
        service = createCreationService({ yeaftDir: dir });
        store = service.store;
      };
      await reopen();
      expect(store.one('SELECT root_dir FROM protected_workspaces WHERE root_dir=?', rootDir)).toMatchObject({ root_dir: rootDir });
      if (unlink) store.updateCreation('linked', { rootDir: null });
      store.deleteCreation('linked');
      await reopen();
      store.deleteCreation('cache-owner');
      expect(readFileSync(join(rootDir, 'keep.txt'), 'utf8')).toBe('workspace data without a marker');
      expect(readFileSync(join(cache, 'assets', 'marked', 'README.md'), 'utf8')).toBe('unregistered workspace marker');
      expect(readFileSync(join(cache, 'exports', 'discard.txt'), 'utf8')).toBe('internal cache');
      expect(store.listCreations()).toEqual([]);
    },
  );

  it.each(['directory', 'symlink', 'ancestor symlink'])('preserves workspace bytes after replacement by a %s', replacement => {
    const id = 'replaced';
    const { rootDir } = store.createCreation({ id, initializeFolder: true });
    const moved = join(dir, 'moved');
    renameSync(rootDir, moved);
    const target = join(dir, 'target');
    const replacementDir = replacement === 'directory' ? rootDir : replacement === 'symlink' ? target : join(target, id);
    mkdirSync(replacementDir, { recursive: true });
    writeFileSync(join(replacementDir, 'keep.txt'), 'replacement data');
    if (replacement === 'symlink') symlinkSync(target, rootDir, 'dir');
    if (replacement === 'ancestor symlink') {
      const parent = dirname(rootDir);
      rmSync(parent, { recursive: true });
      symlinkSync(target, parent, 'dir');
    }
    store.deleteCreation(id, { purgeWorkspace: true });
    expect(readFileSync(join(replacementDir, 'keep.txt'), 'utf8')).toBe('replacement data');
    expect(readFileSync(join(moved, 'README.md'), 'utf8')).toContain('# Untitled creation');
    if (replacement === 'symlink') expect(lstatSync(rootDir).isSymbolicLink()).toBe(true);
  });

  it('rejects an existing linked workspace replaced by a symlink even with a different requested folder', () => {
    const id = 'linked';
    const { rootDir } = store.createCreation({ id, initializeFolder: true });
    const moved = join(dir, 'moved');
    renameSync(rootDir, moved);
    symlinkSync(moved, rootDir, 'dir');
    for (const requested of [undefined, moved]) {
      expect(() => req('ensure_workspace', { creationId: id, rootDir: requested })).toThrow(err('INVALID_REQUEST'));
    }
    expect(store.getCreation(id).rootDir).toBe(rootDir);
  });

  it.each(['docs', 'docs/Chapter', 'docs/Chapter/Draft.md', 'README.md'])('rejects workspace materialization through symlink %s', relative => {
    const id = 'legacy';
    store.createCreation({ id });
    store.createNode(id, { id: 'chapter', title: 'Chapter', type: 'folder' });
    store.createNode(id, { parentId: 'chapter', title: 'Draft', content: '# Legacy draft' });
    const rootDir = join(dir, 'workspace');
    const target = join(dir, 'target');
    const isFile = relative.endsWith('.md');
    const parts = relative.split('/');
    mkdirSync(join(rootDir, ...parts.slice(0, -1)), { recursive: true });
    if (isFile) writeFileSync(target, 'unchanged');
    else mkdirSync(target);
    symlinkSync(target, join(rootDir, ...parts), isFile ? 'file' : 'dir');
    expect(() => req('ensure_workspace', { creationId: id, rootDir })).toThrow(err('INVALID_PATH'));
    expect(store.getCreation(id).rootDir).toBeNull();
    if (isFile) expect(readFileSync(target, 'utf8')).toBe('unchanged');
    else expect(readdirSync(target)).toEqual([]);
  });

  it('rolls back copies and workspace setup on an invalid source filename', () => {
    const id = 'rejected';
    const payload = { id, initializeFolder: true, files: [
      { name: 'valid.txt', data: b64('first') }, { name: 'sub/../unsafe.txt', data: b64('second') },
    ] };
    expect(() => req('create_creation', payload)).toThrow(err('INVALID_REQUEST'));
    expect(existsSync(join(store.root, '_workspaces', id))).toBe(false);
    expect(store.listCreations()).toEqual([]);
    const rootDir = join(dir, 'external');
    mkdirSync(rootDir);
    expect(() => req('create_creation', { ...payload, rootDir })).toThrow(err('INVALID_REQUEST'));
    expect(readdirSync(rootDir)).toEqual([]);
  });

  it.each([
    ['sources', 'directory symlink'], ['sources', 'file'], ['docs/Chapter', 'directory symlink'], ['docs/Chapter', 'file'],
    ['README.md', 'file symlink'], ['README.md', 'directory'], ['sources/Notes.txt', 'file symlink'],
    ['docs/Draft.md', 'file symlink'], ['docs/Draft.md', 'directory'],
  ])('preflights an external bind with %s blocked by a %s before committing', (relative, type) => {
    const rootDir = join(dir, 'external');
    const blocked = join(rootDir, ...relative.split('/'));
    mkdirSync(dirname(blocked), { recursive: true });
    const target = join(dir, 'target');
    writeFileSync(target, 'unchanged');
    if (type === 'directory symlink') symlinkSync(dir, blocked, 'dir');
    if (type === 'file symlink') symlinkSync(target, blocked, 'file');
    if (type === 'file') writeFileSync(blocked, 'not a directory');
    if (type === 'directory') mkdirSync(blocked);
    // A blocked directory may link back to this fixture's parent. Snapshot
    // entries, not link targets: recursive readdir can follow the cycle.
    const inventory = folder => readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
      const path = join(folder, entry.name);
      return entry.isDirectory() ? [path, ...inventory(path)] : [path];
    }).sort();
    const before = inventory(rootDir);
    const payload = { importKey: 'bind-folder:preflight', initializeFolder: true, rootDir, textSources: ['Upload'],
      starterNode: relative === 'docs/Chapter' ? { type: 'folder', title: 'Chapter' } : { title: 'Draft', content: 'Draft' } };
    expect(() => req('create_creation', payload)).toThrow(err('INVALID_PATH'));
    expect(readFileSync(target, 'utf8')).toBe('unchanged');
    expect(inventory(rootDir)).toEqual(before);
    expect(store.listCreations()).toEqual([]);
    expect(store.all('SELECT * FROM creation_import_keys')).toEqual([]);
    expect(store.all('SELECT * FROM creation_materialization_journal')).toEqual([]);
    expect(req('find_by_folder', { rootDir })).toEqual({ creation: null });
    rmSync(blocked, { recursive: true });
    const { creation } = req('create_creation', payload);
    expect(creation.rootDir).toBe(rootDir);
    expect(store.listCreations()).toEqual([creation]);
  });

  it.each(['external', 'generated'])('does not journal a failed external ensure_workspace preflight before retrying %s', retry => {
    const id = 'folderless';
    const rootDir = join(dir, 'invalid');
    const target = join(dir, 'target');
    const valid = join(dir, 'valid');
    mkdirSync(rootDir);
    mkdirSync(valid);
    writeFileSync(target, 'user bytes');
    symlinkSync(target, join(rootDir, 'README.md'));
    store.createCreation({ id });
    expect(() => req('ensure_workspace', { creationId: id, rootDir })).toThrow(err('INVALID_PATH'));
    expect(store.all('SELECT * FROM creation_materialization_journal')).toEqual([]);
    expect(store.findByFolder(rootDir)).toEqual({ creation: null });
    expect(readdirSync(rootDir)).toEqual(['README.md']);
    expect(readFileSync(target, 'utf8')).toBe('user bytes');
    const options = retry === 'external' ? { rootDir: valid } : {};
    const result = req('ensure_workspace', { creationId: id, ...options });
    expect(result.rootDir).toBe(retry === 'external' ? valid : join(store.root, '_workspaces', id));
  });

  it.each(['root', 'existing subdirectory'])('preflights write access before journaling (%s)', blocked => {
    const id = 'read-only';
    const rootDir = join(dir, 'external');
    const readOnly = blocked === 'root' ? rootDir : join(rootDir, 'docs');
    mkdirSync(readOnly, { recursive: true });
    chmodSync(readOnly, 0o555);
    store.createCreation({ id });
    store.createNode(id, { title: 'Draft', content: 'Draft body' });
    try {
      const result = runExternalWorker(`
        const { accessSync } = fs;
        const ancestor = ${JSON.stringify(readOnly)};
        const mode = fs.constants.W_OK | fs.constants.X_OK;
        // A privileged test runner can bypass chmod; inject the same kernel error in that case.
        try {
          accessSync(ancestor, mode);
          fs.accessSync = (filename, flags) => {
            if (filename === ancestor && flags === mode) throw Object.assign(new Error('read only'), { code: 'EACCES' });
            return accessSync(filename, flags);
          };
          syncBuiltinESMExports();
        } catch (error) { assert.equal(error.code, 'EACCES'); }
        const run = store.run.bind(store);
        store.run = (sql, ...args) => {
          assert.ok(!sql.startsWith('INSERT INTO creation_materialization_journal'), 'must fail before journaling');
          return run(sql, ...args);
        };
        assert.throws(() => store.ensureWorkspace(${JSON.stringify(id)}, { rootDir: ${JSON.stringify(rootDir)} }), { code: 'EACCES' });
      `);
      expect(result.status, result.stderr).toBe(0);
      expect(store.all('SELECT * FROM creation_materialization_journal')).toEqual([]);
      expect(readdirSync(rootDir)).toEqual(blocked === 'root' ? [] : ['docs']);
      expect(store.ensureWorkspace(id)).toMatchObject({ materialized: true, rootDir: join(store.root, '_workspaces', id) });
    } finally { chmodSync(readOnly, 0o700); }
  });

  it.each(['mkdir', 'link'])('retires an untouched journal if the first external %s fails after preflight', operation => {
    const id = 'late-read-only';
    const rootDir = join(dir, 'external');
    mkdirSync(rootDir);
    const existingDirs = operation === 'link' ? ['docs', 'images', 'sources', 'videos'] : [];
    for (const name of existingDirs) mkdirSync(join(rootDir, name));
    store.createCreation({ id });
    const result = runExternalWorker(`
      const { mkdirSync, linkSync } = fs;
      const failWrite = () => {
        assert.ok(store.one('SELECT * FROM creation_materialization_journal WHERE creation_id=?', ${JSON.stringify(id)}));
        throw Object.assign(new Error('read-only filesystem'), { code: 'EROFS' });
      };
      fs.mkdirSync = (filename, ...args) => ${JSON.stringify(operation)} === 'mkdir' && filename.endsWith('/docs')
        ? failWrite() : mkdirSync(filename, ...args);
      fs.linkSync = (source, dest) => ${JSON.stringify(operation)} === 'link' && dest.endsWith('/README.md')
        ? failWrite() : linkSync(source, dest);
      syncBuiltinESMExports();
      assert.throws(() => store.ensureWorkspace(${JSON.stringify(id)}, { rootDir: ${JSON.stringify(rootDir)} }), { code: 'EROFS' });
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(store.all('SELECT * FROM creation_materialization_journal')).toEqual([]);
    expect(readdirSync(rootDir).sort()).toEqual(existingDirs);
    const staging = join(store.root, '_creations', id, '.staging');
    if (existsSync(staging)) expect(readdirSync(staging)).toEqual([]);
    expect(store.ensureWorkspace(id)).toMatchObject({ materialized: true, rootDir: join(store.root, '_workspaces', id) });
  });

  it.each(['create', 'adopt README', 'resume', 'advanced'])('handles first-mutation failure with %s journal', mode => {
    const id = 'first-mutation';
    const rootDir = join(realpathSync(dir), 'external');
    mkdirSync(rootDir);
    if (mode === 'adopt README') {
      for (const name of ['docs', 'images', 'sources', 'videos']) mkdirSync(join(rootDir, name));
      writeFileSync(join(rootDir, 'README.md'), 'User README');
      store.createCreation({ id, textSources: [{ name: 'Notes.txt', text: 'Source bytes' }] });
    }
    if (mode === 'resume') {
      const publication = vi.spyOn(store, 'ensureWorkspace').mockImplementationOnce(() => { throw new Error('interrupted'); });
      try { expect(() => store.createCreation({ id, rootDir, initializeFolder: true })).toThrow('interrupted'); }
      finally { publication.mockRestore(); }
    }
    const result = runExternalWorker(`
      const id = ${JSON.stringify(id)};
      const rootDir = ${JSON.stringify(rootDir)};
      const mode = ${JSON.stringify(mode)};
      const { mkdirSync, linkSync } = fs;
      const failWrite = () => {
        const row = store.one('SELECT * FROM creation_materialization_journal WHERE creation_id=?', id);
        assert.ok(row, 'failure must occur after the journal is committed');
        if (mode === 'adopt README') {
          assert.deepEqual(JSON.parse(row.published_outputs_json), { readme: { relPath: 'README.md', adopted: true } });
        }
        throw Object.assign(new Error('read-only filesystem'), { code: 'EROFS' });
      };
      fs.mkdirSync = (filename, ...args) => mode !== 'adopt README' && filename.endsWith('/docs')
        ? failWrite() : mkdirSync(filename, ...args);
      fs.linkSync = (source, dest) => mode === 'adopt README' && dest.endsWith('/Notes.txt')
        ? failWrite() : linkSync(source, dest);
      syncBuiltinESMExports();
      if (mode === 'advanced') {
        const ensure = store.ensureWorkspace.bind(store);
        store.ensureWorkspace = (id, options) => {
          store.run('UPDATE creation_materialization_journal SET updated_at=updated_at+1 WHERE creation_id=?', id);
          return ensure(id, options);
        };
      }
      assert.throws(() => mode === 'create' || mode === 'advanced' ? store.createCreation({ id, rootDir, initializeFolder: true })
        : store.ensureWorkspace(id, { rootDir }), { code: 'EROFS' });
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(store.getCreation(id)).toMatchObject({ id, rootDir: null });
    if (mode === 'resume' || mode === 'advanced') {
      expect(store.one('SELECT target_dir FROM creation_materialization_journal WHERE creation_id=?', id)).toEqual({ target_dir: rootDir });
      expect(store.ensureWorkspace(id, { rootDir })).toMatchObject({ materialized: true, rootDir });
      return;
    }
    expect(store.all('SELECT * FROM creation_materialization_journal')).toEqual([]);
    if (mode === 'adopt README') {
      expect(readFileSync(join(rootDir, 'README.md'), 'utf8')).toBe('User README');
      expect(readdirSync(join(rootDir, 'sources'))).toEqual([]);
      expect(readdirSync(join(store.root, '_creations', id, '.staging'))).toEqual([]);
      const retry = join(realpathSync(dir), 'retry');
      mkdirSync(retry);
      expect(store.ensureWorkspace(id, { rootDir: retry })).toMatchObject({ materialized: true, rootDir: retry });
      expect(readFileSync(join(retry, 'sources', 'Notes.txt'), 'utf8')).toBe('Source bytes');
    } else {
      expect(readdirSync(rootDir)).toEqual([]);
      expect(store.ensureWorkspace(id)).toMatchObject({ materialized: true, rootDir: join(store.root, '_workspaces', id) });
    }
  });

  it('checkpoints distinct case-folded output names and accounts for differently cased disk entries', () => {
    const id = 'folded';
    const rootDir = join(dir, 'external');
    const sources = join(rootDir, 'Sources');
    mkdirSync(sources, { recursive: true });
    writeFileSync(join(sources, 'LEGACY.md'), 'user bytes');
    store.createCreation({ id, textSources: [
      { name: 'Notes.md', text: 'first' }, { name: 'notes.md', text: 'second' }, { name: 'legacy.md', text: 'third' },
    ] });
    const interrupted = runExternalWorker(`
      const run = store.run.bind(store);
      store.run = (sql, ...args) => {
        const result = run(sql, ...args);
        if (sql.startsWith('INSERT INTO creation_materialization_journal')) store.tx.afterCommit.push(() => process.exit(79));
        return result;
      };
      store.ensureWorkspace(${JSON.stringify(id)}, { rootDir: ${JSON.stringify(rootDir)} });
    `);
    expect(interrupted.status, interrupted.stderr).toBe(79);
    const row = store.one('SELECT planned_outputs_json FROM creation_materialization_journal WHERE creation_id=?', id);
    const { root_dev, root_ino, ...outputs } = JSON.parse(row.planned_outputs_json);
    expect(root_dev).toBe(String(statSync(rootDir, { bigint: true }).dev));
    expect(root_ino).toBe(String(statSync(rootDir, { bigint: true }).ino));
    expect(Object.values(outputs).map(output => output.relPath)).toEqual([
      'README.md', join('Sources', 'Notes.md'), join('Sources', 'notes-2.md'), join('Sources', 'legacy-2.md'),
    ]);
    expect(readdirSync(rootDir)).toEqual(['Sources']);
    expect(store.ensureWorkspace(id, { rootDir })).toMatchObject({ rootDir, materialized: true });
    expect(readdirSync(sources).sort()).toEqual(['LEGACY.md', 'Notes.md', 'legacy-2.md', 'notes-2.md']);
    expect(readFileSync(join(sources, 'Notes.md'), 'utf8')).toBe('first');
    expect(readFileSync(join(sources, 'notes-2.md'), 'utf8')).toBe('second');
    expect(readFileSync(join(sources, 'legacy-2.md'), 'utf8')).toBe('third');
    expect(readFileSync(join(sources, 'LEGACY.md'), 'utf8')).toBe('user bytes');
  });

  it('retires an interrupted bind and cleans its private staging only after relink commits', () => {
    const id = 'pending-relink';
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    const importKey = 'bind-folder:pending-relink';
    mkdirSync(a);
    mkdirSync(b);
    const result = runExternalWorker(`
      const { linkSync } = fs;
      fs.linkSync = (temp, dest) => {
        linkSync(temp, dest);
        process.exit(79);
      };
      syncBuiltinESMExports();
      store.createCreation(${JSON.stringify({ id, importKey, initializeFolder: true, rootDir: a })});
    `);
    expect(result.status, result.stderr).toBe(79);
    const journal = () => store.one('SELECT * FROM creation_materialization_journal WHERE creation_id=?', id);
    const [{ path: temp }] = JSON.parse(journal().temp_files_json);
    expect(store.findByFolder(a).creation).toMatchObject({ id, rootDir: null });
    expect(() => store.transaction(() => {
      store.updateCreation(id, { rootDir: b });
      expect(journal()).toBeUndefined();
      expect(existsSync(temp)).toBe(true);
      throw new Error('rollback relink');
    })).toThrow('rollback relink');
    expect(journal()).toBeDefined();
    expect(existsSync(temp)).toBe(true);
    expect(store.updateCreation(id, { rootDir: b }).rootDir).toBe(b);
    expect(journal()).toBeUndefined();
    expect(existsSync(temp)).toBe(false);
    expect(store.one('SELECT creation_id FROM creation_import_keys WHERE import_key=?', importKey)).toBeUndefined();
    expect(store.updateCreation(id, { rootDir: null }).rootDir).toBeNull();
    expect(store.findByFolder(a)).toEqual({ creation: null });
    expect(readFileSync(join(a, 'README.md'), 'utf8')).toBe('# Untitled creation\n\n\n');
    expect(readdirSync(b)).toEqual([]);
  });

  it('keeps committed rows and files when a post-commit cleanup throws', () => {
    const id = 'cleanup-failure';
    store.createCreation({ id });
    const rollback = vi.fn();
    const nextCleanup = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(store.transaction(() => {
        const node = store.createNode(id, { id: 'draft', title: 'Draft', content: 'Committed bytes' });
        store.tx.rollback.push(rollback);
        store.tx.afterCommit.push(() => { throw new Error('forced staging cleanup failure'); }, nextCleanup);
        return node;
      })).toMatchObject({ id: 'draft' });
      expect(warn).toHaveBeenCalledWith('[CreationStore] post-commit cleanup failed:', 'forced staging cleanup failure');
    } finally { warn.mockRestore(); }
    expect(rollback).not.toHaveBeenCalled();
    expect(nextCleanup).toHaveBeenCalledOnce();
    expect(store.getNode(id, 'draft')).toMatchObject({ id: 'draft', content: 'Committed bytes' });
  });

  it('resumes a keyed bind interrupted just after the journal commit', () => {
    const rootDir = join(dir, 'external');
    mkdirSync(rootDir);
    const payload = { importKey: 'bind-folder:pending', initializeFolder: true, rootDir };
    const publication = vi.spyOn(store, 'ensureWorkspace').mockImplementationOnce(() => { throw new Error('interrupted'); });
    try { expect(() => store.createCreation(payload)).toThrow('interrupted'); }
    finally { publication.mockRestore(); }
    const [pending] = store.listCreations();
    expect(pending.rootDir).toBeNull();
    expect(store.one('SELECT target_dir FROM creation_materialization_journal WHERE creation_id=?', pending.id).target_dir).toBe(rootDir);
    expect(readdirSync(rootDir)).toEqual([]);
    expect(store.createCreation(payload)).toMatchObject({ id: pending.id, rootDir, deduplicated: true });
    expect(store.all('SELECT * FROM creation_materialization_journal')).toEqual([]);
    expect(store.listCreations()).toHaveLength(1);
  });

  it.each(['createCreation', 'findByFolder', 'different folder', 'different folder after replacement',
    'generated workspace', 'clear root', 'update root'])(
    'retains a keyed bind after the untouched journal retires and handles %s', retry => {
      const id = 'retry-bind';
      const rootDir = join(realpathSync(dir), 'original');
      mkdirSync(rootDir);
      const { dev, ino } = statSync(rootDir, { bigint: true });
      const payload = { id, importKey: 'bind-folder:retry', initializeFolder: true, rootDir,
        textSources: [{ name: 'Notes.txt', text: 'Original source' }] };
      const result = runExternalWorker(`
        const payload = ${JSON.stringify(payload)};
        const { mkdirSync } = fs;
        fs.mkdirSync = (filename, ...args) => {
          if (filename.endsWith('/docs')) {
            assert.ok(store.one('SELECT * FROM creation_materialization_journal WHERE creation_id=?', payload.id));
            throw Object.assign(new Error('read-only filesystem'), { code: 'EROFS' });
          }
          return mkdirSync(filename, ...args);
        };
        syncBuiltinESMExports();
        assert.throws(() => store.createCreation(payload), { code: 'EROFS' });
      `);
      expect(result.status, result.stderr).toBe(0);
      const journal = () => store.all('SELECT * FROM creation_materialization_journal');
      const record = () => JSON.parse(store.one('SELECT data FROM creations WHERE id=?', id).data);
      expect(journal()).toEqual([]);
      expect(readdirSync(rootDir)).toEqual([]);
      expect(record()).toMatchObject({ rootDir: null, pendingBindTarget: rootDir });
      const sources = store.listSources(id);
      expect(sources).toHaveLength(1);

      if (retry === 'different folder after replacement') {
        const original = join(dirname(rootDir), 'moved-original');
        renameSync(rootDir, original);
        mkdirSync(rootDir);
        expect(statSync(rootDir, { bigint: true }).ino).not.toBe(ino);
        const verifyRejected = attempt => {
          expect(attempt).toThrow(expect.objectContaining({ code: expect.stringMatching(/^(CONFLICT|INVALID_PATH)$/) }));
          expect(readdirSync(rootDir)).toEqual([]);
          expect(readdirSync(original)).toEqual([]);
          expect(record().rootDir).toBeNull();
          expect(journal()).toEqual([]);
        };
        verifyRejected(() => store.createCreation(payload));
        const { creation } = store.findByFolder(rootDir);
        expect(creation).toMatchObject({ id, rootDir: null });
        verifyRejected(() => store.ensureWorkspace(creation.id, { rootDir }));
      }
      expect(record().pendingBindIdentity).toEqual({ dev: String(dev), ino: String(ino) });
      expect(store.getCreation(id)).not.toHaveProperty('pendingBindIdentity');

      let target = rootDir;
      if (retry === 'createCreation') {
        expect(store.createCreation({ ...payload, textSources: ['Must not replace the original'] }))
          .toMatchObject({ id, rootDir, deduplicated: true });
      } else if (retry === 'findByFolder') {
        const { creation } = store.findByFolder(rootDir);
        expect(creation).toMatchObject({ id, rootDir: null });
        expect(store.ensureWorkspace(creation.id, { rootDir })).toMatchObject({ rootDir, materialized: true });
      } else if (retry === 'generated workspace') {
        target = join(store.root, '_workspaces', id);
        expect(store.ensureWorkspace(id)).toMatchObject({ rootDir: target, materialized: true });
      } else if (retry === 'clear root' || retry === 'update root') {
        target = retry === 'clear root' ? null : join(realpathSync(dir), 'different');
        if (target) mkdirSync(target);
        expect(store.updateCreation(id, { rootDir: target })).toMatchObject({ rootDir: target });
        expect(store.one('SELECT creation_id FROM creation_import_keys WHERE import_key=?', payload.importKey)).toBeUndefined();
      } else {
        target = join(realpathSync(dir), 'different');
        mkdirSync(target);
        expect(store.ensureWorkspace(id, { rootDir: target })).toMatchObject({ rootDir: target, materialized: true });
      }
      if (target && retry !== 'update root') {
        expect(readFileSync(join(target, 'sources', 'Notes.txt'), 'utf8')).toBe('Original source');
      }
      expect(record()).not.toHaveProperty('pendingBindTarget');
      expect(record()).not.toHaveProperty('pendingBindIdentity');
      if (target !== rootDir) expect(readdirSync(rootDir)).toEqual([]);
      expect(store.findByFolder(rootDir).creation?.id ?? null).toBe(target === rootDir ? id : null);
      expect(store.listCreations()).toEqual([expect.objectContaining({ id, rootDir: target, sourceCount: 1 })]);
      expect(store.listSources(id)).toEqual(sources);
      expect(journal()).toEqual([]);
    });

  it.each(['relink', 'unlink'])('retires folder bind keys on %s and binds the original folder again', action => {
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    mkdirSync(a);
    mkdirSync(b);
    const importKey = 'bind-folder:a';
    const payload = { rootDir: a, importKey, initializeFolder: true };
    const first = store.createCreation(payload);
    const newRoot = action === 'relink' ? b : null;
    expect(store.updateCreation(first.id, { rootDir: newRoot }).rootDir).toBe(newRoot);
    expect(store.one('SELECT creation_id FROM creation_import_keys WHERE import_key=?', importKey)).toBeUndefined();
    const second = store.createCreation(payload);
    expect(second.rootDir).toBe(a);
    expect(second.id).not.toBe(first.id);
    expect(store.getCreation(first.id).rootDir).toBe(newRoot);
    expect(store.createCreation(payload)).toMatchObject({ id: second.id, rootDir: a, deduplicated: true });
  });

  it.skipIf(process.platform === 'win32')('does not deduplicate distinct POSIX folders that share a folder bind key', () => {
    const literal = join(dir, 'part\\leaf');
    const nested = join(dir, 'part', 'leaf');
    mkdirSync(literal);
    mkdirSync(nested, { recursive: true });
    const payload = { importKey: 'bind-folder:collision', initializeFolder: true };
    const first = store.createCreation({ ...payload, rootDir: literal });
    expect(store.findByFolder(nested)).toEqual({ creation: null });
    const second = store.createCreation({ ...payload, rootDir: nested });
    expect(second.id).not.toBe(first.id);
    expect(store.findByFolder(literal)).toEqual({ creation: first });
    expect(store.findByFolder(nested)).toEqual({ creation: second });
  });

  it('materializes legacy nodes, canon and binary media without clobbering files; it only emits once', async () => {
    await service.close();
    const events = [];
    service = createCreationService({ yeaftDir: dir, emitEvent: event => events.push(event) });
    store = service.store;
    const id = 'legacy';
    store.createCreation({ id, title: 'Legacy' });
    store.createNode(id, { id: 'part', type: 'folder', title: 'Part / One' });
    store.createNode(id, { parentId: 'part', title: 'Chapter', content: '# Chapter' });
    store.createNode(id, { title: 'Outline only', outlineMd: 'Not written yet' });
    store.createNode(id, { title: 'Slides', modality: 'slide_deck', content: { slides: ['Slide'] } });
    store.upsertCanon(id, { title: 'The Rule', contentMd: 'The rule text' });
    store.addSources(id, { textSources: ['Legacy notes'] });
    const image = store.saveAsset(id, { ext: 'svg', content: '<svg></svg>' });
    const asset = store.saveAsset(id, { ext: 'html', content: '<p>Other</p>' });
    // Historical media can include video assets not accepted by the current asset writer.
    const video = Buffer.from([0, 255, 13]);
    writeFileSync(join(store.root, '_creations', id, 'assets', 'clip.mp4'), video);
    store.run('INSERT INTO creation_assets VALUES (?,?,?)', id, 'clip', JSON.stringify({ id: 'clip', ext: 'mp4' }));
    store.saveAsset(id, { ext: 'md', content: 'An export' }, { exportFile: true });
    store.saveAsset(id, { ext: 'json', content: '{}' }, { exportFile: true });
    const rootDir = join(dir, 'destination');
    mkdirSync(join(rootDir, 'docs', 'Part _ One'), { recursive: true });
    writeFileSync(join(rootDir, 'docs', 'Part _ One', 'Chapter.md'), 'Existing draft');
    const result = req('ensure_workspace', { creationId: id, rootDir });
    expect(result).toMatchObject({ creation: { id, rootDir }, rootDir, materialized: true });
    const read = (...parts) => readFileSync(join(rootDir, ...parts), 'utf8');
    expect(read('docs', 'Part _ One', 'Chapter.md')).toBe('Existing draft');
    expect(read('docs', 'Part _ One', 'Chapter-2.md')).toBe('# Chapter');
    expect(existsSync(join(rootDir, 'docs', 'Outline only.md'))).toBe(false);
    expect(read('docs', 'Slides.md')).toBe('# Slides\n\n## Slide 1: Slide\n');
    expect(read('docs', 'canon', 'The Rule.md')).toBe('The rule text');
    expect(read('sources', 'Notes.txt')).toBe('Legacy notes');
    expect(read('images', `${image.id}.svg`)).toBe('<svg></svg>');
    expect(readFileSync(join(rootDir, 'videos', 'clip.mp4'))).toEqual(video);
    expect(readdirSync(join(rootDir, 'assets'))).toEqual([`${asset.id}.html`]);
    expect(req('ensure_workspace', { creationId: id })).toEqual({ ...result, materialized: false });
    expect(readdirSync(join(rootDir, 'docs', 'Part _ One')).sort()).toEqual(['Chapter-2.md', 'Chapter.md']);
    expect(events).toEqual([{ type: 'creation_upserted', creationId: id, creation: result.creation }]);
  });

  it('migrates legacy reader formats to Markdown with links to actual workspace media', () => {
    const id = 'structured';
    store.createCreation({ id });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><title>Example</title></svg>';
    const image = store.saveAsset(id, { ext: 'svg', content: svg });
    const [source] = store.addSources(id, { files: [{ name: 'Source preview.svg', mimeType: 'image/svg+xml', data: b64(svg) }] });
    const video = Buffer.from('legacy video bytes');
    writeFileSync(join(store.root, '_creations', id, 'assets', 'clip.mp4'), video);
    store.run('INSERT INTO creation_assets VALUES (?,?,?)', id, 'clip', JSON.stringify({ id: 'clip', ext: 'mp4', name: 'Scene (cut).mp4' }));
    store.createNode(id, { title: 'Slides', modality: 'slide_deck', content: JSON.stringify({ title: 'The Deck', slides: [
      { title: 'Launch', bullets: ['First point', 'Second point'], body: 'Slide body', blocks: [{ text: 'Body block' }],
        imageAssetId: image.id, caption: 'Launch image', speakerNotes: 'Pause here.\nThen continue.' },
      { title: 'Missing image', imageAssetId: 'missing' },
    ] }) });
    store.createNode(id, { id: 'folder', title: 'Collection', type: 'folder' });
    store.createNode(id, { id: 'gallery', parentId: 'folder', title: 'Gallery', modality: 'image_gallery', content: { frames: [
      { title: 'Cover', assetId: image.id, caption: 'Cover caption', notes: 'Cover notes' },
      { title: 'Preview', sourceId: source.id }, { title: 'Sketch', svgMarkup: svg },
    ] } });
    store.createNode(id, { title: 'Episode', modality: 'video_episode', content: { videoAssetId: 'clip', posterAssetId: image.id, scenes: [
      { title: 'Intro', durationSec: 5, narration: 'Intro script.', caption: 'Intro subtitles.', assetId: image.id },
      { title: 'Finale', durationSec: 8, narration: 'Finale script.', subtitles: 'Finale subtitles.', assetId: 'clip' },
    ] } });
    const rootDir = join(dir, 'workspace');
    mkdirSync(join(rootDir, 'images'), { recursive: true });
    writeFileSync(join(rootDir, 'images', `${image.id}.svg`), 'Existing image');
    expect(req('ensure_workspace', { creationId: id, rootDir })).toMatchObject({ rootDir, materialized: true });
    const read = (...parts) => readFileSync(join(rootDir, ...parts), 'utf8');
    const deck = read('docs', 'Slides.md');
    for (const text of ['# The Deck', '## Slide 1: Launch', '## Slide 2: Missing image', '- First point\n- Second point',
      'Slide body', 'Body block', `![Launch image](../images/${image.id}-2.svg)`, '> Speaker Notes: Pause here.\n> Then continue.']) {
      expect(deck).toContain(text);
    }
    expect(deck.match(/!\[/g)).toHaveLength(1);
    const gallery = read('docs', 'Collection', 'Gallery.md');
    for (const text of ['## Cover', `![](../../images/${image.id}-2.svg)`, 'Cover caption', '**Notes:** Cover notes',
      '![](../../images/Source%20preview.svg)', '![](../../images/gallery-frame-3.svg)']) expect(gallery).toContain(text);
    const episode = read('docs', 'Episode.md');
    for (const text of ['## Scene 1: Intro', '00:00–00:05', 'Intro script.', 'Intro subtitles.',
      '## Scene 2: Finale', '00:05–00:13', 'Finale script.', 'Finale subtitles.', '[Episode video](../videos/Scene%20%28cut%29.mp4)',
      '[Scene video](../videos/Scene%20%28cut%29.mp4)', `![Episode poster](../images/${image.id}-2.svg)`,
      `![Scene frame](../images/${image.id}-2.svg)`]) expect(episode).toContain(text);
    expect(read('images', `${image.id}.svg`)).toBe('Existing image');
    for (const file of [`${image.id}-2.svg`, 'Source preview.svg', 'gallery-frame-3.svg']) expect(read('images', file)).toBe(svg);
    expect(readFileSync(join(rootDir, 'videos', 'Scene (cut).mp4'))).toEqual(video);
    expect(readdirSync(join(rootDir, 'docs')).sort()).toEqual(['Collection', 'Episode.md', 'Slides.md']);
  });

  it('finds canonical and missing linked paths, misses unrelated folders, and can recreate a missing workspace', () => {
    const rootDir = join(dir, 'old');
    mkdirSync(rootDir);
    const id = 'legacy';
    const creation = store.createCreation({ id, rootDir });
    const alias = join(dir, 'alias');
    symlinkSync(rootDir, alias, 'dir');
    expect(() => req('find_by_folder', { rootDir: alias })).toThrow(err('INVALID_REQUEST'));
    expect(req('find_by_folder', { rootDir: `  ${rootDir}  ` })).toEqual({ creation });
    expect(req('find_by_folder', { rootDir: dir })).toEqual({ creation: null });
    expect(req('find_by_folder', { rootDir: join(dir, 'missing', 'nested') })).toEqual({ creation: null });
    expect(() => req('find_by_folder', { rootDir: join(alias, 'missing') })).toThrow(err('INVALID_REQUEST'));
    rmSync(rootDir, { recursive: true });
    expect(() => req('find_by_folder', { rootDir: alias })).toThrow(err('INVALID_REQUEST'));
    expect(req('find_by_folder', { rootDir })).toEqual({ creation });
    const workspace = join(realpathSync(store.root), '_workspaces', id);
    expect(req('ensure_workspace', { creationId: id })).toMatchObject({ rootDir: workspace, materialized: true });
    expect(req('find_by_folder', { rootDir: workspace }).creation.id).toBe(id);
  });

  it('rejects invalid and non-directory rootDir values', () => {
    store.createCreation({ id: 'book' });
    const file = join(dir, 'file');
    writeFileSync(file, 'not a directory');
    for (const rootDir of [12, '', '  ', 'invalid\0path', 'x'.repeat(4097), file, join(file, 'nested'), join(dir, 'missing')]) {
      expect(() => store.createCreation({ rootDir })).toThrow(err('INVALID_REQUEST'));
      expect(() => store.updateCreation('book', { rootDir })).toThrow(err('INVALID_REQUEST'));
      expect(() => store.ensureWorkspace('book', { rootDir })).toThrow(err('INVALID_REQUEST'));
    }
    for (const rootDir of [undefined, null, 12, '', ' ', 'invalid\0path', 'x'.repeat(4097), file, join(file, 'nested')]) {
      expect(() => req('find_by_folder', { rootDir })).toThrow(err('INVALID_REQUEST'));
    }
  });
});

describe('Creations durable store and operations', () => {
  it('uses WAL/FKs, provides summaries, scopes data, and persists across reopen', async () => {
    expect(store.db.prepare('PRAGMA journal_mode').get().journal_mode).toBe('wal');
    expect(store.db.prepare('PRAGMA foreign_keys').get().foreign_keys).toBe(1);
    expect(store.db.prepare('PRAGMA busy_timeout').get().timeout).toBe(5000);
    const { creation, thread } = req('create_creation', { id: 'sky', title: 'Sky', prompt: 'Mission', autoPlan: false, starterNode: true });
    expect(creation).toMatchObject({ kind: 'book', modality: 'markdown_doc', mission: 'Mission', unitCount: 1, hasReadableContent: false, placement: { arm: 0 } });
    expect(req('update_creation', { creationId: 'sky', patch: { title: 'Night Sky' } }).creation.title).toBe('Night Sky');
    const other = req('create_creation', { kind: 'video', title: 'Film' });
    expect(other.creation.placement.arm).toBe(3);
    expect(() => req('get_thread', { creationId: other.creation.id, threadId: thread.id })).toThrow(err('NOT_FOUND'));
    expect(() => req('create_creation', { id: 'oops', starterNode: { parentId: 'missing' }, textSources: ['rollback'] })).toThrow(err('NOT_FOUND'));
    expect(() => req('get_creation', { creationId: 'oops' })).toThrow(err('NOT_FOUND'));
    expect(req('create_creation', { id: 'oops' }).creation.id).toBe('oops');
    req('delete_creation', { creationId: 'oops' });
    await service.close();
    service = createCreationService({ yeaftDir: dir });
    expect(req('get_creation', { creationId: 'sky' })).toMatchObject({ creation: { title: 'Night Sky' }, thread: { id: thread.id } });
    expect(req('list_creations').creations).toHaveLength(2);
    expect(req('delete_creation', { creationId: 'sky' })).toMatchObject({ deleted: true });
    expect(req('list_creations').creations).toHaveLength(1);
    expect(() => req('constructor')).toThrow(err('UNSUPPORTED'));
  });

  it('scopes FTS5 and updates/deletes index records; AI cannot write locked Canon', () => {
    store.createCreation({ id: 'a' });
    store.createCreation({ id: 'b' });
    const { canon } = req('upsert_canon', { creationId: 'a', id: 'lore', type: 'rule', title: 'Sentinel', contentMd: 'Maple keep', lockedByUser: true });
    store.upsertCanon('b', { id: 'lore', title: 'Maple foreign' });
    expect(store.recallCanon('a', 'Maple')).toEqual([canon]);
    expect(store.recallCanon('a', '" ) OR *')).toEqual([]);
    expect(() => store.upsertCanon('a', { id: 'lore', lockedByUser: false, contentMd: 'Override' }, { actor: 'ai' })).toThrow(err('LOCKED'));
    req('upsert_canon', { creationId: 'a', canon: { id: 'lore', contentMd: 'Cedar keep' } });
    expect(store.recallCanon('a', 'Maple')).toEqual([]);
    expect(store.recallCanon('a', 'Cedar')).toMatchObject([{ id: 'lore', lockedByUser: true }]);
    req('delete_canon', { creationId: 'a', canonId: 'lore' });
    expect(store.recallCanon('a', 'Cedar')).toEqual([]);
    store.deleteCreation('b');
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM creation_canon_fts').get().n).toBe(0);
  });

  it('maintains the node tree, immutable revisions, optimistic conflicts and restores', () => {
    req('create_creation', { id: 'book', kind: 'book', title: 'Epic' });
    const create = node => req('create_node', { creationId: 'book', node }).node;
    create({ id: 'vol1', title: 'Volume One', type: 'folder' });
    create({ id: 'vol2', title: 'Volume Two', type: 'folder' });
    create({ id: 'c1', parentId: 'vol1', title: 'Chapter One' });
    const first = create({ id: 'c2', parentId: 'vol1', title: 'Chapter Two', content: 'One original sentence' });
    create({ id: 'c3', parentId: 'vol2', title: 'Chapter Three', outlineMd: 'Future plot' });
    expect(req('reorder_nodes', { creationId: 'book', parentId: 'vol1', orderedIds: ['c2', 'c1'] }).nodes.filter(n => n.parentId === 'vol1').map(n => n.id)).toEqual(['c2', 'c1']);
    expect(store.getStructure('book').map(n => n.children.map(child => child.id))).toEqual([['c2', 'c1'], ['c3']]);
    expect(() => req('reorder_nodes', { creationId: 'book', parentId: 'vol1', nodeIds: ['c2', 'c2'] })).toThrow(err('INVALID_REQUEST'));
    const second = req('update_node', { creationId: 'book', nodeId: 'c2', baseRevId: first.currentRevId, patch: { content: 'New draft' } }).node;
    expect(req('update_node', { creationId: 'book', nodeId: 'c2', baseRevId: first.currentRevId, content: 'Stale' })).toEqual({ conflict: true, currentRevId: second.currentRevId, currentContent: 'New draft' });
    const path = join(dir, 'creations', '_creations', 'book', 'artifacts', 'c2', 'revisions', `${first.currentRevId}.snap`);
    expect(readFileSync(path, 'utf8')).toBe('One original sentence');
    const restored = req('restore_revision', { creationId: 'book', nodeId: 'c2', revId: first.currentRevId, baseRevId: second.currentRevId }).node;
    expect(restored.currentRevId).not.toBe(first.currentRevId);
    expect(req('get_node', { creationId: 'book', nodeId: 'c2' })).toMatchObject({ node: { content: 'One original sentence' }, revisions: [{ restoredFromRevId: first.currentRevId }, {}, {}] });
    expect(store.getCreation('book')).toMatchObject({ unitCount: 3, readableUnitCount: 1, wordCount: 3, hasReadableContent: true });
    const md = req('export_creation', { creationId: 'book' }).content;
    expect(md).toContain('## Volume One\n\n### Chapter Two\n\nOne original sentence');
    expect(md).toContain('### Chapter Three\n\nFuture plot');
    expect(JSON.parse(req('export_creation', { creationId: 'book', format: 'json' }).content).nodes[0].children[0].content).toBe('One original sentence');
    expect(req('delete_node', { creationId: 'book', nodeId: 'vol1' }).nodeIds).toEqual(expect.arrayContaining(['vol1', 'c1', 'c2']));
    expect(store.getCreation('book')).toMatchObject({ unitCount: 1, readableUnitCount: 0, wordCount: 0, hasReadableContent: false });
  });

  it.each([['deck', 'slides', 'body'], ['gallery', 'images', 'caption'], ['video', 'scenes', 'storyboard']])('exports %s JSON snapshots and merged Markdown', (kind, field, textField) => {
    req('create_creation', { id: 'media', kind });
    const content = { [field]: [{ title: 'Scene A', [textField]: 'A painting of the sky' }] };
    const node = store.createNode('media', { id: 'scene', content });
    expect(JSON.parse(readFileSync(join(dir, 'creations', '_creations', 'media', 'artifacts', 'scene', 'revisions', `${node.currentRevId}.json`)))).toEqual(content);
    expect(req('export_creation', { creationId: 'media' }).content).toContain('A painting of the sky');
    expect(JSON.parse(req('export_creation', { creationId: 'media', format: 'json' }).content).nodes[0].content).toEqual(content);
  });

  it('parses uploaded and pasted sources, reads exact inclusive bytes and rejects path traversal/symlinks', () => {
    const { sources } = req('create_creation', { id: 'c', textSources: [{ text: 'Pasted lore' }], files: [{ name: 'story.md', mimeType: 'text/markdown', data: b64('Hello comet') }] });
    const id = sources[0].id;
    expect(req('get_source', { creationId: 'c', sourceId: id }).source.parsed).toMatchObject({ kind: 'text', chunks: [{ index: 0, text: 'Hello comet' }] });
    expect(req('add_sources', { creationId: 'c', textSources: ['Another note'] }).creation.sourceCount).toBe(3);
    expect(service.handleMediaRead({ requestId: 'relay', creationId: 'c', mediaKind: 'source', mediaId: id, start: 6, end: 99 })).toMatchObject({
      type: 'creation_media_chunk', ok: true, requestId: 'relay', start: 6, end: 10, totalSize: 11, filename: 'story.md', data: b64('comet'),
    });
    expect(() => store.readMediaRange('c', 'source', id, 11)).toThrow(err('INVALID_RANGE'));
    expect(() => store.readMediaRange('c', 'source', '../secret')).toThrow(err('INVALID_REQUEST'));
    expect(() => store.readMediaRange('../c', 'source', id)).toThrow(err('INVALID_REQUEST'));
    const raw = join(dir, 'creations', '_creations', 'c', 'sources', id, 'original');
    const outside = join(dir, 'secret');
    renameSync(raw, `${raw}.old`);
    writeFileSync(outside, 'hidden');
    symlinkSync(outside, raw);
    expect(() => store.readMediaRange('c', 'source', id)).toThrow(err('INVALID_PATH'));
    req('delete_source', { creationId: 'c', sourceId: id });
    expect(readFileSync(outside, 'utf8')).toBe('hidden');
    expect(store.getCreation('c').sourceCount).toBe(2);
  });

  it('persists verified source MIME and video flags independently of upload names and declarations', () => {
    const { sources } = req('create_creation', { id: 'sources', textSources: ['Notes'], files: [
      { name: 'video.bin', mimeType: 'application/octet-stream', data: b64(Buffer.from('000000186674797069736f6d0000020069736f6d6d703431', 'hex')) },
      { name: 'fake.mp4', mimeType: 'video/mp4', data: b64('<!doctype html><html>Not a movie</html>') },
    ] });
    const expected = [
      { name: 'video.bin', mimeType: 'application/octet-stream', kind: 'video', detectedMimeType: 'video/mp4', playableVideo: true },
      { name: 'fake.mp4', detectedMimeType: null, playableVideo: false },
      { name: 'Notes.txt', detectedMimeType: null, playableVideo: false },
    ];
    expect(sources).toMatchObject(expected);
    expect(req('get_creation', { creationId: 'sources' }).sources).toMatchObject(expected);
  });

  it.each([
    ['0000001466747970717420200000000071742020', 'video/mp4'],
    ['000000096d6f6f7600', 'video/mp4'],
    ['000000096d64617400', 'video/mp4'],
    ['000000186674797069736f6d', null], // Truncated ftyp box.
    ['1a45dfa3', null], // Plain EBML / Matroska without WebM DocType.
    ['1a45dfa34282847765626d', 'video/webm'],
    ['89504e470d0a1a0a', 'image/png'],
    ['ffd8ff', 'image/jpeg'],
    ['474946383961', 'image/gif'],
    ['524946460000000057454250', 'image/webp'],
    ['255044462d', 'application/pdf'],
  ])('detects source signature %s as %s', (hex, mimeType) => {
    expect(parseSource(Buffer.from(hex, 'hex')).detectedMimeType).toBe(mimeType);
  });

  it('extracts simple PDF/Flate text, bounds large text, and emits binary metadata', () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n'),
      deflateSync('BT (Hello\\040PDF) Tj [(A) 20 <42>] TJ ET'), Buffer.from('\nendstream\nendobj')]);
    expect(parseSource(pdf, { name: 'refs.pdf' })).toMatchObject({ kind: 'pdf', chunks: [{ text: 'Hello PDF\nAB' }] });
    expect(parseSource(Buffer.from([0, 255]), { name: 'clip.mp4' })).toMatchObject({ kind: 'video', byteLength: 2, chunks: [] });
    const text = parseSource(Buffer.from('x'.repeat(130_000)), { name: 'large.csv' });
    expect(text.truncated).toBe(true);
    expect(text.chunks.map(chunk => chunk.text).join('')).toHaveLength(120_000);
  });

  it('keeps stale proposals pending, supports force/explicit locked Canon acceptance, and rejects without changing prose', () => {
    store.createCreation({ id: 'c' });
    const node = store.createNode('c', { id: 'chapter', content: 'Original' });
    const edit = store.proposeUnitEdit('c', node.id, { proposedContent: 'Proposed' });
    const rejected = store.proposeUnitEdit('c', node.id, { proposedContent: 'Reject me' });
    const canon = store.upsertCanon('c', { id: 'lore', lockedByUser: true, title: 'Lore', contentMd: 'Immutable until accepted' });
    const patch = store.proposeCanonPatch('c', { id: canon.id, contentMd: 'Approved later' });
    expect(store.getCreation('c').pendingProposalCount).toBe(3);
    const resolve = (id, action, force = false) => req('resolve_proposal', { creationId: 'c', proposalId: id, action, force });
    expect(resolve(rejected.id, 'reject').proposal.status).toBe('rejected');
    store.updateNode('c', node.id, { content: 'User revised' });
    expect(resolve(edit.id, 'accept')).toMatchObject({ conflict: true, currentContent: 'User revised' });
    expect(resolve(edit.id, 'accept', true)).toMatchObject({ node: { content: 'Proposed' }, proposal: { status: 'accepted' } });
    expect(resolve(patch.id, 'accept')).toMatchObject({ canon: { lockedByUser: true, contentMd: 'Approved later' } });
    expect(req('list_proposals', { creationId: 'c', status: 'pending' }).proposals).toEqual([]);
  });

  it('recovers interrupted leases without replay and preserves progress', () => {
    store.createCreation({ id: 'c' });
    const run = store.createRun('c', { bootId: 'boot-a', type: 'batch', progress: { completed: 1, total: 3 }, currentNodeId: 'b' });
    const second = createCreationStore({ yeaftDir: dir });
    try {
      expect(second.recoverInterruptedRuns('boot-a')).toEqual([]);
      expect(second.recoverInterruptedRuns('boot-b')).toMatchObject([{ id: run.id, status: 'paused', reason: 'agent_restarted', leaseEpoch: 2, currentNodeId: null, progress: { completed: 1 } }]);
      expect(store.updateRun('c', run.id, run, { status: 'completed' })).toBeNull();
      expect(second.recoverInterruptedRuns('boot-b')).toEqual([]);
    } finally { second.close(); }
  });

  it('relays lazy authenticated requests and the Server’s media-pull contract', async () => {
    const sent = [];
    let loaded = 0;
    const bridge = createCreationBridge({ context: { CONFIG: { yeaftDir: dir, serverUrl: 'wss://one.example' }, agentId: 'agent:1' }, send: msg => sent.push(msg),
      createService: options => { loaded++; return createCreationService(options); } });
    try {
      await bridge.request({ type: 'creation_request', requestId: 'unauth', op: 'list_creations' });
      expect(loaded).toBe(0);
      await bridge.request({ type: 'creation_request', ownerId: 'owner', requestId: 'req', op: 'create_creation', payload: { id: 'relay', textSources: [''] } });
      const response = sent.find(msg => msg.requestId === 'req');
      expect(response).toMatchObject({ ok: true, data: { sources: [{ url: expect.stringContaining('/agent%3A1/relay/media/source/') }] } });
      await bridge.mediaRead({ type: 'creation_media_read', ownerId: 'owner', requestId: 'media', creationId: 'relay', mediaKind: 'source', mediaId: response.data.sources[0].id, start: 0, end: 0 });
      expect(sent.at(-1)).toMatchObject({ type: 'creation_media_chunk', requestId: 'media', ok: true, totalSize: 0, end: -1, data: '' });
      expect(sent.filter(msg => msg.type === 'creation_event')).toMatchObject([{ ownerId: 'owner' }]);
      const alias = join(dir, 'alias');
      symlinkSync(dir, alias, 'dir');
      await bridge.request({ type: 'creation_request', ownerId: 'owner', requestId: 'folder', op: 'find_by_folder', payload: { rootDir: alias } });
      expect(sent.at(-1)).toMatchObject({ type: 'creation_response', requestId: 'folder', ok: false,
        errorCode: 'invalid_request', error: expect.stringContaining('symbolic links') });
      expect(loaded).toBe(1);
    } finally { await bridge.close(); }
  });
});

it('binds runtime storage to all three authenticated identity fields and fences media and retired events', async () => {
  const sent = [], runtimes = [], eventGuards = [];
  const context = { CONFIG: { yeaftDir: dir, serverUrl: 'wss://one.example' }, agentId: 'agent:1' };
  const bridge = createCreationBridge({ context, send: (msg, delivery) => {
    sent.push(msg);
    if (delivery) eventGuards.push(delivery.isCurrent);
  }, createService: options => {
    const runtime = createCreationService(options);
    const record = { ownerId: options.namespaceBinding.ownerId, closed: false, emit: options.emitEvent };
    runtimes.push(record);
    return { ...runtime, async close() { await runtime.close(); record.closed = true; } };
  } });
  const request = async (ownerId, op, payload) => {
    await bridge.request({ type: 'creation_request', ownerId, requestId: 'req', op, payload });
    return sent.at(-1);
  };
  const create = owner => request(owner, 'create_creation', { id: 'same', title: owner, textSources: ['scoped'] });
  try {
    store.createCreation({ id: 'standalone' });
    const first = await create('owner');
    expect(first).toMatchObject({ ok: true, data: { creation: { title: 'owner' } } });
    const oldEvent = eventGuards.at(-1);
    expect(oldEvent()).toBe(true);
    const media = { type: 'creation_media_read', requestId: 'chunk', creationId: 'same', mediaKind: 'source', mediaId: first.data.sources[0].id };
    await bridge.mediaRead(media);
    expect(sent.at(-1)).toMatchObject({ ok: false, errorCode: 'invalid_request' });
    expect(runtimes).toHaveLength(1);
    await bridge.mediaRead({ ...media, ownerId: 'other' });
    expect(sent.at(-1)).toMatchObject({ ok: false, errorCode: 'not_found' });
    expect((await request('other', 'list_creations')).data.creations).toEqual([]);
    expect(oldEvent()).toBe(true);
    expect((await create('other')).ok).toBe(true);
    await bridge.mediaRead({ ...media, ownerId: 'owner' });
    expect(sent.at(-1)).toMatchObject({ ok: true, data: b64('scoped') });
    runtimes[0].emit({ type: 'creation_upserted' });
    expect(sent.at(-1)).toMatchObject({ type: 'creation_event', ownerId: 'owner' });
    expect(sent.filter(msg => msg.type === 'creation_event').some(msg => msg.ownerId === 'other')).toBe(true);

    for (const ownerId of ['third', 'fourth', 'fifth']) await request(ownerId, 'list_creations');
    expect(runtimes.filter(r => r.closed).map(r => r.ownerId)).toEqual(['other']);
    expect(oldEvent()).toBe(true);
    const count = sent.length;
    runtimes[1].emit({ type: 'creation_upserted' });
    expect(sent).toHaveLength(count);
    context.CONFIG.serverUrl = 'wss://two.example';
    expect(oldEvent()).toBe(false);
    expect((await request('other', 'list_creations')).data.creations).toEqual([]);
    expect(runtimes.slice(0, 5).every(r => r.closed)).toBe(true);
    await create('other');
    context.agentId = 'agent:2';
    expect((await request('other', 'list_creations')).data.creations).toEqual([]);
    expect(runtimes[5].closed).toBe(true);
    await bridge.mediaRead({ ...media, ownerId: 'owner' });
    expect(sent.at(-1).ok).toBe(false);
    context.CONFIG.serverUrl = 'wss://one.example';
    context.agentId = 'agent:1';
    expect((await request('owner', 'list_creations')).data.creations).toMatchObject([{ id: 'same', title: 'owner' }]);
    await bridge.mediaRead({ ...media, ownerId: 'owner' });
    expect(sent.at(-1)).toMatchObject({ ok: true, data: b64('scoped') });
    expect(BUFFERABLE_TYPES.has('creation_event')).toBe(false);
    const binding = { serverUrl: context.CONFIG.serverUrl, agentId: context.agentId, ownerId: 'owner' };
    const key = createHash('sha256').update(Object.values(binding).join('\0')).digest('hex').slice(0, 24);
    const marker = join(dir, 'creations', `ns-${key}`, '.namespace.json');
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual(binding);
    for (const ownerId of ['other', 'third', 'fourth', 'fifth']) await request(ownerId, 'list_creations');
    writeFileSync(marker, JSON.stringify({ ...binding, ownerId: 'other' }));
    expect(await request('owner', 'list_creations')).toMatchObject({ ok: false, errorCode: 'invalid_path' });
  } finally { await bridge.close(); }
  expect(runtimes.every(r => r.closed)).toBe(true);
});

it('does not evict active turns or batches when the owner cache overflows or serves uncached media', async () => {
  const context = { CONFIG: { yeaftDir: dir, serverUrl: 'wss://one.example' }, agentId: 'agent:1' };
  const sent = [], runtimes = [], signals = [];
  const { promise: finish, resolve: release } = Promise.withResolvers();
  const writer = createCreationBridge({ context, send: msg => sent.push(msg) });
  const bridge = createCreationBridge({ context, send: msg => sent.push(msg), createService: options => {
    const runtime = createCreationService({ ...options, engineFactory: ({ run, signal, toolRegistry }) => {
      signals.push(signal);
      return { async *query() {
        await finish;
        if (run.type === 'batch') await toolRegistry.execute('creation_write_unit', { nodeId: 'unit', content: 'A full draft.' });
        yield { type: 'turn_end', stopReason: 'end_turn', terminal: true };
      } };
    } });
    const record = { runtime, ownerId: options.namespaceBinding.ownerId, closed: false };
    runtimes.push(record);
    return { ...runtime, close() { record.closed = true; return runtime.close(); } };
  } });
  const request = async (target, ownerId, op, payload = {}) => {
    await target.request({ type: 'creation_request', ownerId, requestId: 'req', op, payload });
    expect(sent.at(-1)).toMatchObject({ ok: true });
    return sent.at(-1).data;
  };
  try {
    const { sources } = await request(writer, 'fifth', 'create_creation', { id: 'book', textSources: ['fifth owner'] });
    await writer.close();
    const runIds = [];
    for (let i = 0; i < 4; i++) {
      const ownerId = `owner${i}`;
      await request(bridge, ownerId, 'create_creation', { id: 'book', starterNode: { id: 'unit' } });
      const { run } = i % 2 === 0
        ? await request(bridge, ownerId, 'send_message', { creationId: 'book', text: 'Plan the book' })
        : await request(bridge, ownerId, 'start_batch_run', { creationId: 'book', nodeIds: ['unit'] });
      runIds.push(run.id);
    }
    const mediaRead = { type: 'creation_media_read', ownerId: 'fifth', requestId: 'media', creationId: 'book', mediaKind: 'source', mediaId: sources[0].id };
    await bridge.mediaRead(mediaRead);
    expect(sent.at(-1)).toMatchObject({ ok: true, data: b64('fifth owner'), version: sources[0].sha256 });
    expect(runtimes).toHaveLength(4); // An uncached media read did not start a runner.
    await request(bridge, 'fifth', 'list_creations');
    expect(runtimes).toHaveLength(5);
    expect(signals).toHaveLength(4);
    expect(signals.every(signal => !signal.aborted)).toBe(true);
    expect(runtimes.every(record => !record.closed)).toBe(true);
    for (const [i, { runtime }] of runtimes.slice(0, 4).entries()) {
      expect(runtime.store.getRun('book', runIds[i]).status).toBe('running');
    }
    release();
    await Promise.all(runIds.map((id, i) => runtimes[i].runtime.runner.waitForRun(id)));
    for (const [i, { runtime }] of runtimes.slice(0, 4).entries()) {
      expect(runtime.store.getRun('book', runIds[i]).status).toBe('completed');
    }
    await request(bridge, 'fifth', 'list_creations');
    expect(runtimes.filter(record => record.closed).map(record => record.ownerId)).toEqual(['owner0']);
  } finally { release(); await Promise.all([writer.close(), bridge.close()]); }
});

it('compacts large snapshot proposals and returns byte-budgeted, node-filtered full pages', () => {
  store.createCreation({ id: 'book' });
  store.createNode('book', { id: 'chapter' });
  store.createNode('book', { id: 'other' });
  const prose = 'é'.repeat(200 * 1024);
  const proposals = Array.from({ length: 15 }, () => store.proposeUnitEdit('book', 'chapter', { proposedContent: prose }));
  store.proposeUnitEdit('book', 'other', { proposedContent: 'Other chapter' });
  store.proposeCanonPatch('book', { title: 'Canon title', contentMd: 'Canon body' });
  const detail = req('get_creation', { creationId: 'book' });
  expect(detail.proposals).toHaveLength(17);
  expect(detail.proposals[0].patch).toMatchObject({ title: 'Canon title' });
  const compact = detail.proposals.at(-1);
  expect(compact.proposedContent).toBeUndefined();
  expect(Buffer.byteLength(compact.preview)).toBe(2048);
  expect(compact.diffStats.addedLines).toBe(1);
  const params = { creationId: 'book', nodeId: 'chapter' };
  const full = req('get_node', params).pendingProposals;
  expect(full).toHaveLength(3);
  for (const item of full) {
    expect(item.proposedContent).toBe(prose);
    expect(item.contentTruncated).toBeUndefined();
  }
  const page = req('list_proposals', params);
  expect(page).toEqual({ proposals: full, hasMore: true, nextOffset: 3 });
  expect(req('list_proposals', { ...params, offset: page.nextOffset, limit: 1 })).toEqual({
    proposals: [proposals[11]], hasMore: true, nextOffset: 4,
  });
  expect(req('list_proposals', { ...params, offset: 14, limit: 1 })).toEqual({
    proposals: [proposals[0]], hasMore: false, nextOffset: null,
  });
  const escaped = store.proposeUnitEdit('book', 'chapter', { proposedContent: '\x00'.repeat(400 * 1024) });
  const [oversized] = req('get_node', params).pendingProposals;
  expect(oversized).toMatchObject({ id: escaped.id, contentTruncated: true });
  expect(oversized.proposedContent).toBeUndefined();
  expect(req('get_proposal', { creationId: 'book', proposalId: escaped.id }).proposal).toEqual(escaped);
  expect(() => req('get_proposal', { creationId: 'missing', proposalId: escaped.id })).toThrow(err('NOT_FOUND'));
});

it('pages large folder thread histories newest-first without exceeding the byte budget', () => {
  store.createCreation({ id: 'book' });
  store.createNode('book', { id: 'folder', type: 'folder' });
  const thread = store.getThread('book', { scopeType: 'node', scopeId: 'folder' });
  const scope = { threadId: thread.id, scopeType: 'node', scopeId: 'folder' };
  expect(store.getThread('book', scope)).toEqual(thread);
  const text = 'x'.repeat(256 * 1024);
  for (let i = 0; i < 15; i++) store.addMessage('book', thread.id, { id: `msg${i}`, role: 'assistant', text, content: text });
  store.addMessage('book', thread.id, { id: 'escaped', role: 'assistant', text: '\x00'.repeat(256 * 1024), content: '\x00'.repeat(256 * 1024) });
  let params = { creationId: 'book', ...scope };
  const seen = [];
  do {
    const page = req('get_thread', params);
    expect(Buffer.byteLength(JSON.stringify(page.messages))).toBeLessThanOrEqual(1.5 * 1024 * 1024);
    expect(page.hasMore).toBe(page.nextBeforeId !== null);
    if (!seen.length) expect(page.messages.at(-1)).toMatchObject({ id: 'escaped', contentTruncated: true });
    seen.unshift(...page.messages.map(m => m.id));
    params = { ...params, beforeId: page.nextBeforeId };
  } while (params.beforeId);
  expect(seen).toEqual([...Array.from({ length: 15 }, (_, i) => `msg${i}`), 'escaped']);
});

it('serves large Markdown and JSON exports as downloadable ranged assets', () => {
  store.createCreation({ id: 'book' });
  for (let i = 0; i < 18; i++) store.createNode('book', { content: 'x'.repeat(480 * 1024) });
  for (const [format, ext, mimeType] of [['markdown', 'md', 'text/markdown'], ['json', 'json', 'application/json']]) {
    const result = req('export_creation', { creationId: 'book', format });
    expect(result).toMatchObject({ format, filename: `book.${ext}`, mimeType, streamed: true, downloadUrl: `/mock/book/asset/${result.assetId}` });
    expect(result.assetId).toBe(`export-${format}`);
    expect(result.byteLength).toBeGreaterThan(8 * 1024 * 1024);
    expect(result.content).toBeUndefined();
    expect(store.readMediaRange('book', 'asset', result.assetId, result.byteLength - 2)).toMatchObject({
      totalSize: result.byteLength, end: result.byteLength - 1, mimeType, filename: result.filename, disposition: 'attachment',
    });
  }
});

it('replaces a streamed export without accumulating assets or files', () => {
  store.createCreation({ id: 'book' });
  const outlineMd = 'x'.repeat(32 * 1024);
  for (let i = 0; i < 100; i++) store.createNode('book', { id: `node${i}`, title: 'Old title', outlineMd });
  const exportAgain = format => req('export_creation', { creationId: 'book', format });
  const first = exportAgain('markdown');
  expect(first.streamed).toBe(true);
  const read = (start = 0) => store.readMediaRange('book', 'asset', first.assetId, start, start + 100);
  const firstChunk = read();
  expect(firstChunk.version).toEqual(expect.any(String));
  expect(firstChunk.bytes.toString()).toContain('Old title');
  const regular = store.saveAsset('book', { ext: 'md', content: 'Separate asset' });
  store.updateNode('book', 'node0', { title: 'New title' });
  expect(() => store.transaction(() => {
    exportAgain('markdown');
    throw new Error('roll back export');
  })).toThrow('roll back export');
  expect(read()).toEqual(firstChunk);
  for (let i = 0; i < 3; i++) expect(exportAgain('md')).toMatchObject({ assetId: first.assetId, byteLength: first.byteLength });
  const nextChunk = read(101);
  expect(nextChunk.totalSize).toBe(firstChunk.totalSize);
  expect(nextChunk.version).not.toBe(firstChunk.version);
  expect(read().version).toBe(nextChunk.version);
  expect(service.handleMediaRead({ requestId: 'relay', creationId: 'book', mediaKind: 'asset', mediaId: first.assetId, start: 101, end: 201 }))
    .toMatchObject({ type: 'creation_media_chunk', version: nextChunk.version, totalSize: firstChunk.totalSize });
  expect(store.listAssets('book').map(asset => asset.id)).toEqual([first.assetId, regular.id]);
  expect(readdirSync(join(dir, 'creations', '_creations', 'book', 'assets')).sort()).toEqual([
    `${first.assetId}.${nextChunk.version}.md`, `${regular.id}.${regular.version}.md`,
  ].sort());
  expect(read().bytes.toString()).toContain('New title');
});

it('reads persisted namespace media after restart without a prior Creation RPC', async () => {
  const context = { CONFIG: { yeaftDir: dir, serverUrl: 'wss://one.example' }, agentId: 'agent:1' };
  const sent = [];
  const open = () => createCreationBridge({ context, send: msg => sent.push(msg) });
  const ownerId = 'owner';
  const writer = open();
  let mediaId;
  try {
    await writer.request({ type: 'creation_request', requestId: 'create', ownerId,
      op: 'create_creation', payload: { id: 'book', textSources: ['persisted'] } });
    mediaId = sent.at(-1).data.sources[0].id;
  } finally { await writer.close(); }
  const reader = open();
  try {
    await reader.mediaRead({ type: 'creation_media_read', ownerId, requestId: 'read', creationId: 'book', mediaKind: 'source', mediaId });
    expect(sent.at(-1)).toMatchObject({ type: 'creation_media_chunk', requestId: 'read', ok: true, data: b64('persisted') });
  } finally { await reader.close(); }
});

it('bounds large creation snapshots without losing the full node or Canon bodies', () => {
  const creationId = 'book';
  store.createCreation({ id: creationId });
  const body = 'x'.repeat(32 * 1024);
  store.transaction(() => {
    for (let i = 0; i < 250; i++) store.createNode(creationId, { id: `node${i}`, outlineMd: body });
    for (let i = 0; i < 500; i++) store.upsertCanon(creationId, { id: `canon${i}`, contentMd: body });
  });
  const detail = req('get_creation', { creationId });
  expect(detail.nodes).toHaveLength(250);
  expect(detail.canon).toHaveLength(500);
  expect(Buffer.byteLength(JSON.stringify(detail))).toBeLessThan(5 * 1024 * 1024);
  expect(detail.nodes[0]).toMatchObject({ outlineMd: body.slice(0, 512), outlineTruncated: true });
  expect(detail.canon[0]).toMatchObject({ contentMd: body.slice(0, 512), contentTruncated: true });
  expect(req('get_node', { creationId, nodeId: 'node0' }).node.outlineMd).toBe(body);
  expect(req('get_canon', { creationId, canonId: 'canon0' }).canon.contentMd).toBe(body);
  expect(() => req('get_canon', { creationId, canonId: 'missing' })).toThrow(err('NOT_FOUND'));
});

it('returns canonical node fields after mutations, including emitted node events', async () => {
  await service.close();
  const events = [];
  service = createCreationService({ yeaftDir: dir, emitEvent: event => events.push(event) });
  store = service.store;
  req('create_creation', { id: 'book' });
  const assertNode = (node, isFolder) => expect(node).toMatchObject({ sortOrder: node.position, isFolder });
  assertNode(store.createNode('book', { id: 'folder', type: 'folder' }), true);
  assertNode(store.updateNode('book', 'folder', { title: 'Revised' }), true);
  assertNode(req('create_node', { creationId: 'book', id: 'unit' }).node, false);
  assertNode(req('update_node', { creationId: 'book', nodeId: 'unit', content: 'Prose' }).node, false);
  const nodeEvents = events.filter(event => ['node_upserted', 'node_content_updated'].includes(event.type));
  expect(nodeEvents.map(event => event.type)).toEqual(['node_upserted', 'node_content_updated']);
  for (const { node } of nodeEvents) assertNode(node, false);
  const [unit, folder] = store.reorderNodes('book', null, ['unit', 'folder']);
  assertNode(unit, false);
  assertNode(folder, true);
  expect(store.getNode('book', 'folder').sortOrder).toBe(1);
  expect(store.listNodes('book').map(node => node.sortOrder)).toEqual([0, 1]);
});

it('deduplicates imports across restarts without replaying sources, starter nodes, or planning', async () => {
  const importKey = 'upload:original';
  expect(() => req('create_creation', { importKey, starterNode: { parentId: 'missing' } })).toThrow(err('NOT_FOUND'));
  const first = req('create_creation', { importKey, starterNode: true, textSources: ['note'] });
  await service.close();
  const events = [];
  service = createCreationService({ yeaftDir: dir, emitEvent: event => events.push(event) });
  const retry = req('create_creation', { importKey, id: 'new-id', prompt: 'Do not plan again', textSources: ['duplicate'] });
  expect(retry).toEqual({ ...req('get_creation', { creationId: first.creation.id }), deduplicated: true });
  expect(retry.sources.map(source => source.id)).toEqual(first.sources.map(source => source.id));
  expect(retry.nodes).toHaveLength(1);
  expect(retry.runs).toEqual([]);
  expect(events).toEqual([]);
  expect(req('list_creations').creations).toHaveLength(1);
  expect(() => req('create_creation', { importKey: 'x'.repeat(129) })).toThrow(err('INVALID_REQUEST'));
});

it('keeps only the latest 50 revision metadata entries on reads and mutations', () => {
  store.createCreation({ id: 'book' });
  const initial = store.createNode('book', { id: 'chapter', content: 'Original' });
  const scope = { creationId: 'book', nodeId: initial.id };
  for (let i = 0; i < 55; i++) store.updateNode('book', initial.id, { content: `Revision ${i}` });
  const update = req('update_node', { ...scope, content: 'Updated' });
  expect(update.revisions).toHaveLength(50);
  expect(update.revisions[0]).toMatchObject({ id: update.node.currentRevId });
  expect(update.revisions[0].content).toBeUndefined();
  expect(req('get_node', scope).revisions).toEqual(update.revisions);
  expect(req('restore_revision', { ...scope, revId: initial.currentRevId }).revisions).toHaveLength(50);
  const proposal = store.proposeUnitEdit('book', initial.id, { proposedContent: 'Accepted' });
  expect(req('resolve_proposal', { ...scope, proposalId: proposal.id, action: 'accept' }).revisions).toHaveLength(50);
});

it('fails interrupted thread runs on service boot and persists one terminal assistant message', async () => {
  store.createCreation({ id: 'book' });
  const thread = store.getThread('book');
  const run = store.createRun('book', { type: 'thread', threadId: thread.id, assistantMessageId: 'assistant', bootId: 'boot-a' });
  await service.close();
  service = createCreationService({ yeaftDir: dir, bootId: 'boot-b' });
  expect(service.store.getRun('book', run.id)).toMatchObject({ status: 'failed', reason: 'agent_restarted' });
  expect(service.store.recoverInterruptedRuns('boot-c')).toEqual([]);
  expect(req('get_thread', { creationId: 'book', threadId: thread.id }).messages).toMatchObject([{
    id: 'assistant', role: 'assistant', status: 'failed', runId: run.id,
    text: 'Turn interrupted by Agent restart.', content: 'Turn interrupted by Agent restart.',
  }]);
});

it('bounds PDF scanning on malformed input and ignores bytes beyond 2 MiB', () => {
  const prefix = Buffer.from('%PDF-1.4\nBT [(escaped\\) literal) <');
  const input = Buffer.concat([prefix, Buffer.alloc(12 * 1024 * 1024, 'a'), Buffer.from('> ] TJ ET\nBT (outside) Tj ET')]);
  const start = performance.now();
  const parsed = parseSource(input, { name: 'huge.pdf' });
  expect(performance.now() - start).toBeLessThan(500); // CI scheduling margin around the parser's 250ms budget.
  expect(parsed).toMatchObject({ kind: 'pdf', truncated: true, chunks: [] });
});

it('rejects plain Matroska EBML without WebM DocType as non-playable video and checks expectedVersion before range bounds', () => {
  store.createCreation({ id: 'book' });
  const mkv = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from('matroska\0\0\0\0')]);
  const webm = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from('4282847765626d', 'hex'), Buffer.alloc(16)]);
  const [mkvSrc, webmSrc] = store.addSources('book', {
    files: [
      { name: 'clip.mkv', mimeType: 'video/x-matroska', data: mkv.toString('base64') },
      { name: 'clip.webm', mimeType: 'application/octet-stream', data: webm.toString('base64') },
    ],
  });
  expect(mkvSrc.detectedMimeType).toBeNull();
  expect(mkvSrc.playableVideo).toBe(false);
  expect(webmSrc.detectedMimeType).toBe('video/webm');
  expect(webmSrc.playableVideo).toBe(true);

  const asset = store.saveAsset('book', { id: 'export-markdown', ext: 'md', bytes: Buffer.from('short') });
  expect(() => store.readMediaRange('book', 'asset', asset.id, 9999, 10050, { expectedVersion: 'stale-version' }))
    .toThrow(err('CONFLICT'));
});

describe('Creation-scoped Workbench files', () => {
  const owner = 'owner-a';
  const creationId = 'files';
  let root;
  let outside;
  let bridge;
  let savedContext;
  let replies;
  let msg;

  beforeEach(async () => {
    const base = realpathSync(dir);
    root = join(base, 'workspace');
    outside = join(base, 'outside');
    mkdirSync(join(root, 'docs'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(root, 'docs', 'note.txt'), 'inside');
    writeFileSync(join(root, 'clip.mp4'), 'video');
    writeFileSync(join(outside, 'note.txt'), 'outside');
    symlinkSync(outside, join(root, 'external'), 'dir');
    symlinkSync(join(root, 'docs'), join(root, 'internal'), 'dir');
    symlinkSync(join(root, 'docs', 'note.txt'), join(root, 'linked.txt'), 'file');
    symlinkSync(join(root, 'missing'), join(root, 'dangling'), 'file');
    savedContext = Object.fromEntries(['CONFIG', 'agentId', 'creationBridge', 'sendToServer'].map(key => [key, ctx[key]]));
    replies = [];
    Object.assign(ctx, {
      CONFIG: { yeaftDir: dir, serverUrl: 'wss://workbench.example', workDir: outside },
      agentId: 'workbench-agent', sendToServer: async reply => { replies.push(reply); return 'sent'; },
    });
    bridge = createCreationBridge({ send: reply => replies.push(reply) });
    await bridge.request({ type: 'creation_request', ownerId: owner, requestId: 'setup', op: 'create_creation', payload: { id: creationId, rootDir: root } });
    expect(replies.pop()).toMatchObject({ ok: true });
    msg = { creationId, _requestUserId: owner, workDir: outside, rootDir: outside };
  });

  afterEach(async () => {
    try { await bridge?.close(); }
    finally { Object.assign(ctx, savedContext); }
  });

  async function invoke(handler, args = {}, request = msg) {
    await handler({ ...request, ...args });
    return replies.pop();
  }

  it('resolves only the authenticated namespace, even without a live runtime', async () => {
    expect(ctx.creationBridge).toBe(bridge);
    const { dev, ino } = lstatSync(root, { bigint: true });
    const binding = { rootDir: root, boundRootIdentity: { dev: String(dev), ino: String(ino) } };
    expect(await resolveCreationWorkspaceBinding(owner, creationId)).toEqual(binding);
    expect(await resolveCreationWorkspaceRoot(owner, creationId)).toBe(root);
    await bridge.close();
    expect(await resolveCreationWorkspaceRoot(owner, creationId)).toBeNull();
    bridge = createCreationBridge();
    expect(await resolveCreationWorkspaceBinding(owner, creationId)).toEqual(binding);
    expect(await resolveCreationWorkspaceRoot(owner, creationId)).toBe(root);
    expect(await resolveCreationWorkspaceRoot('owner-b', creationId)).toBeNull();
    expect(await resolveCreationWorkspaceRoot(owner, 'missing')).toBeNull();
    expect(await resolveCreationWorkspaceRoot(owner, '../bad')).toBeNull();
  });

  it('rejects a workspace replacement after authenticated lookup and before scoped I/O', async () => {
    const original = join(realpathSync(dir), 'original-workspace');
    const filePath = 'docs/note.txt';
    const resolveBinding = bridge.resolveWorkspaceBinding.bind(bridge);
    const lookup = vi.spyOn(bridge, 'resolveWorkspaceBinding').mockImplementationOnce(async (...args) => {
      const binding = await resolveBinding(...args);
      const { dev, ino } = lstatSync(root, { bigint: true });
      expect(binding).toEqual({ rootDir: root, boundRootIdentity: { dev: String(dev), ino: String(ino) } });
      renameSync(root, original);
      mkdirSync(join(root, 'docs'), { recursive: true });
      writeFileSync(join(root, filePath), 'replacement');
      return binding;
    });
    const action = vi.fn();
    const beforeOpen = open.mock.calls.length;
    try {
      await expect(withCreationFiles(msg, action)).rejects.toMatchObject(err('FILE_OUTSIDE_WORKSPACE'));
      expect(lookup).toHaveBeenCalledWith(owner, creationId);
      expect(open.mock.calls.slice(beforeOpen)).toEqual([[root, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY]]);
      expect(action).not.toHaveBeenCalled();
      expect(readFileSync(join(original, filePath), 'utf8')).toBe('inside');
      expect(readFileSync(join(root, filePath), 'utf8')).toBe('replacement');
    } finally { lookup.mockRestore(); }
  });

  it('pins the external binding through commit and rejects an ordinary replacement in scoped file ops', async () => {
    const id = 'commit-bound';
    const filePath = 'note.txt';
    const target = join(realpathSync(dir), 'target');
    const original = join(realpathSync(dir), 'original');
    mkdirSync(target);
    writeFileSync(join(target, filePath), 'original');
    const { dev, ino } = lstatSync(target, { bigint: true });
    const { serverUrl, yeaftDir } = ctx.CONFIG;
    const { agentId } = ctx;
    const namespaceKey = createHash('sha256').update(`${serverUrl}\0${agentId}\0${owner}`).digest('hex').slice(0, 24);
    const writer = createCreationStore({ yeaftDir, namespaceKey, namespaceBinding: { ownerId: owner, serverUrl, agentId } });
    const exec = writer.db.exec.bind(writer.db);
    let pinnedFd;
    let swapped = false;
    const spy = vi.spyOn(writer.db, 'exec').mockImplementation(sql => {
      if (sql === 'COMMIT' && !swapped && writer.getCreation(id).rootDir === target) {
        pinnedFd = readdirSync('/proc/self/fd').map(fd => `/proc/self/fd/${fd}`).find(fd => {
          try { return realpathSync(fd) === target; } catch { return false; }
        });
        renameSync(target, original);
        mkdirSync(target);
        writeFileSync(join(target, filePath), 'replacement');
        swapped = true;
      }
      return exec(sql);
    });
    try {
      writer.createCreation({ id });
      expect(writer.ensureWorkspace(id, { rootDir: target })).toMatchObject({ materialized: true, rootDir: target });
      expect(swapped).toBe(true);
      expect(pinnedFd).toBeDefined();
      expect(existsSync(pinnedFd)).toBe(false);
      const record = JSON.parse(writer.one('SELECT data FROM creations WHERE id=?', id).data);
      expect(record.boundRootIdentity).toEqual({ dev: String(dev), ino: String(ino) });
      expect(record).not.toHaveProperty('ownsWorkspace');
      expect(record).not.toHaveProperty('workspaceIdentity');
      expect(writer.resolveWorkspaceRoot(id)).toBeNull();
      expect(await resolveCreationWorkspaceRoot(owner, id)).toBeNull();
      for (const [handler, args] of [[handleReadFile, { filePath }], [handleWriteFile, { filePath, content: 'overwrite' }]]) {
        expect(await invoke(handler, args, { ...msg, creationId: id })).toMatchObject({ errorCode: 'FILE_OUTSIDE_WORKSPACE' });
      }
      writer.deleteCreation(id, { purgeWorkspace: true });
      expect(readFileSync(join(original, filePath), 'utf8')).toBe('original');
      expect(readFileSync(join(target, filePath), 'utf8')).toBe('replacement');
    } finally {
      spy.mockRestore();
      writer.close();
    }
  });

  it('checks traversal, absolute paths, every symlink segment, and the registered root', async () => {
    expect(await resolveWorkItemPath({ ...msg, creationId: ` ${creationId} `, workbenchRoute: { runtimeProvider: 'work-center' } },
      'docs/note.txt', outside)).toBe(join(root, 'docs', 'note.txt'));
    expect(await resolveWorkItemPath(msg, 'docs/new/deep.txt', outside)).toBe(join(root, 'docs', 'new', 'deep.txt'));
    for (const path of ['../outside/note.txt', join(outside, 'note.txt'), 'external/note.txt', 'internal/new.txt', 'linked.txt', 'dangling']) {
      await expect(resolveWorkItemPath(msg, path, outside)).rejects.toMatchObject(err('FILE_OUTSIDE_WORKSPACE'));
    }
    expect(await resolveWorkItemPath(msg, 'docs/note.txt', outside, { resolveCreationWorkspaceRoot: async () => root }))
      .toBe(join(root, 'docs', 'note.txt'));
    for (const fakeRoot of ['relative', join(root, 'linked.txt'), join(root, 'internal'), join(root, 'missing')]) {
      await expect(resolveWorkItemPath(msg, '.', outside, { resolveCreationWorkspaceRoot: async () => fakeRoot }))
        .rejects.toMatchObject(err('FILE_OUTSIDE_WORKSPACE'));
    }
  });

  it('lists the recorded root by default, filters links, and reports listing metadata', async () => {
    const ordinary = await invoke(handleListDirectory, { dirPath: root }, {});
    expect(ordinary.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'docs', isSymlink: false, mtimeMs: statSync(join(root, 'docs')).mtimeMs }),
      expect.objectContaining({ name: 'external', isSymlink: true, mtimeMs: statSync(outside).mtimeMs }),
      expect.objectContaining({ name: 'dangling', isSymlink: true, mtimeMs: 0 }),
    ]));
    const scoped = await invoke(handleListDirectory);
    expect(scoped.dirPath).toBe(root);
    expect(scoped.entries.map(entry => entry.name)).toEqual(['docs', 'clip.mp4']);
    for (const entry of scoped.entries) {
      expect(entry.isSymlink).toBe(false);
      expect(entry.mtimeMs).toBeGreaterThan(0);
    }
  });

  it('advertises scoped I/O only when the required platform primitives exist', () => {
    const linux = Boolean(constants.O_NOFOLLOW) && process.platform === 'linux' && existsSync('/proc/self/fd');
    // Windows uses handle-relative NtCreateFile access (koffi) instead of /proc/self/fd.
    expect(supportsCreationWorkbenchFiles()).toBe(process.platform === 'win32' || linux);
    if (process.platform === 'win32') return;
    // Reporting win32 without the Windows system libraries never enables it.
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try { expect(supportsCreationWorkbenchFiles()).toBe(false); }
    finally { Object.defineProperty(process, 'platform', { value: platform }); }
  });

  it.each([true, false])('cleans up a new entry after its pinned parent moves outside the root (directory=%s)', async isDirectory => {
    const relocated = join(outside, 'relocated');
    const operation = isDirectory ? mkdir : open;
    const real = operation.getMockImplementation();
    const filePath = 'docs/new';
    let moved = false;
    operation.mockImplementation(async (path, ...args) => {
      if (!moved && path.startsWith('/proc/self/fd/') && (isDirectory ? path.endsWith('/new') : basename(path).startsWith('.creation-save-'))) {
        moved = true;
        renameSync(join(root, 'docs'), relocated);
      }
      return real(path, ...args);
    });
    try {
      const response = isDirectory ? await invoke(handleCreateFile, { filePath, isDirectory })
        : await invoke(handleWriteFile, { filePath, content: 'must not escape' });
      expect(response).toMatchObject({ success: false, errorCode: 'FILE_OUTSIDE_WORKSPACE' });
      expect(moved).toBe(true);
      expect(readdirSync(relocated)).toEqual(['note.txt']);
      expect(readFileSync(join(relocated, 'note.txt'), 'utf8')).toBe('inside');
    } finally { operation.mockImplementation(real); }
  });

  it.each(['docs/note.txt', 'docs'])('fails closed moving %s without touching either side', async source => {
    const reason = 'Creation-scoped move requires atomic no-replace rename support.';
    const dest = join(root, 'destination');
    const name = basename(source);
    const note = join(root, 'docs', 'note.txt');
    const original = statSync(note);
    await expect(withCreationFiles(msg, files => files.move(join(root, source), join(dest, name), { createParents: true })))
      .rejects.toMatchObject({ code: 'FILE_OUTSIDE_WORKSPACE', message: reason });
    expect(await invoke(handleMoveFiles, { paths: [source], destination: 'destination' }))
      .toMatchObject({ success: false, movedCount: 0, message: `Failed: ${name}: ${reason}` });
    expect(existsSync(dest)).toBe(false);
    mkdirSync(dest);
    const existing = join(dest, name);
    writeFileSync(existing, 'existing destination');
    const before = statSync(existing);
    expect(await invoke(handleMoveFiles, { paths: [source], destination: 'destination' }))
      .toMatchObject({ success: false, movedCount: 0, message: `Failed: ${name}: ${reason}` });
    expect(statSync(existing)).toMatchObject({ ino: before.ino, ctimeMs: before.ctimeMs });
    expect(readFileSync(existing, 'utf8')).toBe('existing destination');
    expect(readdirSync(dest)).toEqual([name]);
    expect(statSync(note)).toMatchObject({ ino: original.ino, ctimeMs: original.ctimeMs, nlink: original.nlink });
    expect(readdirSync(join(root, 'docs'))).toEqual(['note.txt']);
    expect(readFileSync(note, 'utf8')).toBe('inside');
  });

  it.each([{ content: null }, {}])('rejects invalid write content before resolving scope or opening a file (%j)', async args => {
    const resolveRoot = vi.spyOn(bridge, 'resolveWorkspaceBinding');
    try {
      const filePath = 'docs/note.txt';
      expect(await invoke(handleWriteFile, { filePath, ...args })).toMatchObject({ type: 'file_saved', success: false,
        errorCode: 'INVALID_CONTENT', error: 'File content must be a string.' });
      expect(resolveRoot).not.toHaveBeenCalled();
      expect(readFileSync(join(root, filePath), 'utf8')).toBe('inside');
      expect(await invoke(handleWriteFile, { filePath: join(outside, 'note.txt'), ...args }, {}))
        .toMatchObject({ success: false, errorCode: 'INVALID_CONTENT' });
      expect(readFileSync(join(outside, 'note.txt'), 'utf8')).toBe('outside');
    } finally { resolveRoot.mockRestore(); }
  });

  it('checks the actual target for binary bytes and checks both write preconditions without truncating', async () => {
    const filePath = 'docs/note.txt';
    const absolute = join(root, filePath);
    const before = await invoke(handleReadFile, { filePath });
    expect(before).toMatchObject({ content: 'inside', size: 6, mtimeMs: statSync(absolute).mtimeMs });
    const binary = Buffer.from([0x41, 0, 0x42]);
    renameSync(absolute, `${absolute}.original`);
    writeFileSync(absolute, binary);
    const write = { filePath, content: 'é', requireTextTarget: true };
    expect(await invoke(handleWriteFile, write)).toMatchObject({ success: false, errorCode: 'FILE_IS_BINARY' });
    expect(readFileSync(absolute)).toEqual(binary);
    writeFileSync(absolute, 'new copy');
    const { size, mtimeMs } = statSync(absolute);
    for (const conditions of [{ expectedSize: before.size, expectedMtimeMs: mtimeMs }, { expectedSize: size, expectedMtimeMs: mtimeMs - 1000 }]) {
      expect(await invoke(handleWriteFile, { ...write, ...conditions })).toMatchObject({ success: false, errorCode: 'FILE_CONFLICT' });
      expect(readFileSync(absolute, 'utf8')).toBe('new copy');
    }
    const saved = await invoke(handleWriteFile, { ...write, expectedSize: size, expectedMtimeMs: mtimeMs });
    expect(saved).toMatchObject({ success: true, size: 2, mtimeMs: statSync(absolute).mtimeMs });
    expect(readFileSync(absolute, 'utf8')).toBe('é');
  });

  it('keeps the prior inode and bytes when a partial staged write fails with ENOSPC', async () => {
    const filePath = 'docs/note.txt';
    const target = join(root, filePath);
    chmodSync(target, 0o640);
    const before = lstatSync(target, { bigint: true });
    const handle = await open(target, 'r');
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const { write } = prototype;
    const inject = vi.spyOn(prototype, 'write').mockImplementationOnce(async function (bytes, offset, _length, position) {
      await write.call(this, bytes, offset, 2, position);
      throw Object.assign(new Error('Injected full disk'), { code: 'ENOSPC' });
    });
    try {
      expect(await invoke(handleWriteFile, { filePath, content: 'replacement', expectedSize: 6 }))
        .toMatchObject({ success: false, errorCode: 'ENOSPC' });
      expect(inject).toHaveBeenCalledOnce();
      expect(readFileSync(target, 'utf8')).toBe('inside');
      expect(lstatSync(target, { bigint: true })).toMatchObject({ ino: before.ino, mode: before.mode, ctimeNs: before.ctimeNs });
      expect(readdirSync(dirname(target))).toEqual(['note.txt']);
    } finally { inject.mockRestore(); }

    expect(await invoke(handleWriteFile, { filePath, content: 'replacement', expectedSize: 6 })).toMatchObject({ success: true });
    expect(readFileSync(target, 'utf8')).toBe('replacement');
    const after = lstatSync(target, { bigint: true });
    expect(after).toMatchObject({ mode: before.mode, uid: before.uid, gid: before.gid });
    expect(after.ino).not.toBe(before.ino);
    expect(readdirSync(dirname(target))).toEqual(['note.txt']);
  });

  it.each(['new file', 'plain mode', 'named ACL'])('uses the correct access ACL on atomic save (%s)', async aclKind => {
    const filePath = 'docs/note.txt';
    const target = join(root, filePath);
    const parent = dirname(target);
    const probe = join(parent, 'inheritance-probe');
    chmodSync(target, 0o640);
    // Use real Linux ACL xattrs without requiring the setfacl/getfacl packages.
    const acl = (code, ...paths) => {
      const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-c', `
import errno, os, struct, sys
access = 'system.posix_acl_access'
def make_acl(uid):
    entries = [(1, 6, -1), (2, 4, uid), (4, 0, -1), (16, 4, -1), (32, 0, -1)]
    return struct.pack('<I', 2) + b''.join(struct.pack('<HHi', *entry) for entry in entries)
def read_acl(path):
    try:
        return os.getxattr(path, access).hex()
    except OSError as error:
        if error.errno != errno.ENODATA:
            raise
        return 'absent'
${code}
`, ...paths], { encoding: 'utf8', timeout: 5000 });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    acl(`os.setxattr(sys.argv[1], 'system.posix_acl_default', make_acl(61001))`, parent);
    if (aclKind === 'named ACL') acl('os.setxattr(sys.argv[1], access, make_acl(61002))', target);
    writeFileSync(probe, '', { mode: 0o666 });
    const inheritedAcl = acl('print(read_acl(sys.argv[1]))', probe);
    expect(inheritedAcl).not.toBe('absent');
    const isNew = aclKind === 'new file';
    const before = statSync(isNew ? probe : target);
    const expectedAcl = isNew ? inheritedAcl : acl('print(read_acl(sys.argv[1]))', target);
    if (isNew) unlinkSync(target);
    else {
      expect(expectedAcl).not.toBe(inheritedAcl);
      expect(expectedAcl === 'absent').toBe(aclKind === 'plain mode');
    }
    unlinkSync(probe);

    expect(await invoke(handleWriteFile, { filePath, content: 'replacement' })).toMatchObject({ success: true });
    expect(acl('print(read_acl(sys.argv[1]))', target)).toBe(expectedAcl);
    expect(statSync(target)).toMatchObject({ mode: before.mode, uid: before.uid, gid: before.gid });
    if (!isNew) expect(statSync(target).ino).not.toBe(before.ino);
    expect(readFileSync(target, 'utf8')).toBe('replacement');
    expect(readdirSync(parent)).toEqual(['note.txt']);
  });

  it('preserves binary and empty Linux user xattrs when replacing an existing file', async () => {
    const filePath = 'docs/note.txt';
    const target = join(root, filePath);
    const xattrs = source => {
      const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-c', source, target], { encoding: 'utf8', timeout: 5000 });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    xattrs(`
import os, sys
os.setxattr(sys.argv[1], 'user.creation-binary', bytes.fromhex('00ff80'))
os.setxattr(sys.argv[1], 'user.creation-empty', b'')
`);
    const readAttrs = `
import json, os, sys
path = sys.argv[1]
print(json.dumps({name: os.getxattr(path, name).hex() for name in os.listxattr(path) if name.startswith('user.')}))
`;
    const attrs = { 'user.creation-binary': '00ff80', 'user.creation-empty': '' };
    expect(JSON.parse(xattrs(readAttrs))).toEqual(attrs);
    const before = statSync(target);
    expect(await invoke(handleWriteFile, { filePath, content: 'replacement' })).toMatchObject({ success: true });
    expect(readFileSync(target, 'utf8')).toBe('replacement');
    expect(statSync(target).ino).not.toBe(before.ino);
    expect(JSON.parse(xattrs(readAttrs))).toEqual(attrs);
    expect(readdirSync(dirname(target))).toEqual(['note.txt']);
  });

  it.each(['missing', 'rejecting metadata access', 'timing out'])('fails closed when the metadata helper is %s', async problem => {
    const filePath = 'docs/note.txt';
    const target = join(root, filePath);
    const before = lstatSync(target, { bigint: true });
    const real = spawn.getMockImplementation();
    const injected = vi.fn((file, args, options) => problem === 'missing'
      ? real(join(root, 'no-metadata-helper'), args, options)
      : real(file, ['-I', '-S', '-c', problem === 'timing out'
        ? 'import time; time.sleep(30)' : 'raise OSError(95, "Operation not supported")'], options));
    spawn.mockImplementationOnce(injected);
    try {
      expect(await invoke(handleWriteFile, { filePath, content: 'must not publish' }))
        .toMatchObject({ success: false, errorCode: 'FILE_METADATA_UNAVAILABLE' });
      expect(injected).toHaveBeenCalledOnce();
      expect(lstatSync(target, { bigint: true })).toMatchObject({ ino: before.ino, ctimeNs: before.ctimeNs, mode: before.mode });
      expect(readFileSync(target, 'utf8')).toBe('inside');
      expect(readdirSync(dirname(target))).toEqual(['note.txt']);
    } finally { spawn.mockReset(); }
  }, 10000);

  it('rejects hard-linked originals without changing either name', async () => {
    const filePath = 'docs/note.txt';
    const target = join(root, filePath);
    const alias = join(outside, 'alias.txt');
    linkSync(target, alias);
    const before = lstatSync(target, { bigint: true });
    expect(await invoke(handleWriteFile, { filePath, content: 'must not publish' }))
      .toMatchObject({ success: false, errorCode: 'FILE_OUTSIDE_WORKSPACE' });
    for (const path of [target, alias]) {
      expect(lstatSync(path, { bigint: true })).toMatchObject({ ino: before.ino, ctimeNs: before.ctimeNs, nlink: 2n });
      expect(readFileSync(path, 'utf8')).toBe('inside');
    }
    expect(readdirSync(dirname(target))).toEqual(['note.txt']);
  });

  it.each(['same bytes edited in place', 'symlink replacement', 'new arrival'])('does not publish over a %s during staging', async change => {
    const filePath = 'docs/note.txt';
    const target = join(root, filePath);
    const outsideFile = join(outside, 'note.txt');
    const expectedContentHash = createHash('sha256').update('inside').digest('hex');
    const isNew = change === 'new arrival';
    if (isNew) unlinkSync(target);
    else utimesSync(target, 1, 1);
    const handle = await open(outsideFile, 'r');
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const { sync } = prototype;
    const once = vi.spyOn(prototype, 'sync').mockImplementationOnce(async function () {
      if (change === 'symlink replacement') {
        renameSync(target, `${target}.original`);
        symlinkSync(outsideFile, target);
      } else {
        writeFileSync(target, isNew ? 'new arrival' : 'inside');
        if (!isNew) utimesSync(target, 1, 1);
      }
      return sync.call(this);
    });
    try {
      const args = isNew ? {} : { expectedContentHash, expectedMtimeMs: 1000, expectedSize: 6 };
      expect(await invoke(handleWriteFile, { filePath, content: 'must not publish', ...args }))
        .toMatchObject({ success: false, errorCode: isNew ? 'EEXIST' : 'FILE_CONFLICT' });
      expect(once).toHaveBeenCalledOnce();
      expect(readFileSync(outsideFile, 'utf8')).toBe('outside');
      if (change === 'symlink replacement') {
        expect(lstatSync(target).isSymbolicLink()).toBe(true);
        expect(readFileSync(`${target}.original`, 'utf8')).toBe('inside');
        expect(readdirSync(dirname(target)).sort()).toEqual(['note.txt', 'note.txt.original']);
      } else {
        expect(readFileSync(target, 'utf8')).toBe(isNew ? 'new arrival' : 'inside');
        expect(readdirSync(dirname(target))).toEqual(['note.txt']);
      }
    } finally { once.mockRestore(); }
  });

  it.runIf(process.platform === 'linux')('reference saves keep concurrent writes through an already open descriptor recoverable', async () => {
    const filePath = 'docs/note.txt';
    const target = join(root, filePath);
    const { bindingRevision } = await bridge.resolveWorkspaceBinding(owner, creationId);
    const save = (before, content) => invoke(handleWriteFile, { filePath, content, referenceWrite: true,
      requireTextTarget: true, expectedWritingLocks: [], expectedBindingRevision: bindingRevision,
      expectedContentHash: createHash('sha256').update(before).digest('hex') });
    expect(await save('inside', 'normal')).toMatchObject({ success: true });
    expect(readdirSync(dirname(target))).toEqual(['note.txt']);
    const writer = await open(target, 'r+');
    let response;
    try {
      response = await save('normal', 'from reference');
      await writer.write('from another editor', 0);
      await writer.sync();
    } finally { await writer.close(); }
    expect(response).toMatchObject({ success: false, errorCode: 'FILE_CONFLICT' });
    expect(response.recoveryFile).toMatch(/^note\.txt\.concurrent-backup-/);
    expect(readFileSync(join(dirname(target), response.recoveryFile), 'utf8')).toBe('from another editor');
    expect(readFileSync(target, 'utf8')).toBe('from reference');
  });

  it('serializes canonical-path saves and rejects the stale hash even with identical metadata', async () => {
    const filePath = 'docs/note.txt';
    const target = join(root, filePath);
    const hash = text => createHash('sha256').update(text).digest('hex');
    utimesSync(target, 1, 1);
    const { mtimeMs, size } = statSync(target);
    const loaded = await invoke(handleReadFile, { filePath });
    const expectedContentHash = hash('inside');
    const conditions = { expectedMtimeMs: mtimeMs, expectedSize: size, expectedContentHash, requireTextTarget: true };

    const handle = await open(target, 'r');
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const { write } = prototype;
    const stageWrite = vi.spyOn(prototype, 'write').mockImplementationOnce(async function (...args) {
      const result = await write.apply(this, args);
      utimesSync(`/proc/self/fd/${this.fd}`, 1, 1);
      return result;
    });
    const publish = rename.getMockImplementation();
    const { promise: firstRename, resolve: enteredRename } = Promise.withResolvers();
    rename.mockImplementationOnce(async (...args) => {
      enteredRename();
      // Let an unqueued save validate the original bytes while the first is
      // between its final descriptor check and its atomic publication.
      await new Promise(resolve => setTimeout(resolve, 150));
      return publish(...args);
    });
    try {
      const first = handleWriteFile({ ...msg, ...conditions, filePath, requestId: 'first-save', content: 'winner' });
      // Do not hang if the first save fails before reaching publication.
      await Promise.race([firstRename, first.then(() => { throw new Error('First save never entered rename'); })]);
      expect(readFileSync(target, 'utf8')).toBe('inside');
      await Promise.all([
        first,
        handleWriteFile({ ...msg, ...conditions, filePath: target, requestId: 'second-save', content: 'losing' }),
        handleReadFile({ ...msg, filePath, requestId: 'overlapping-read' }),
      ]);
      expect(replies.find(reply => reply.requestId === 'first-save'))
        .toMatchObject({ success: true, size, mtimeMs, contentHash: hash('winner') });
      expect(replies.find(reply => reply.requestId === 'second-save'))
        .toMatchObject({ success: false, errorCode: 'FILE_CONFLICT' });
      expect(replies.find(reply => reply.requestId === 'overlapping-read'))
        .toMatchObject({ content: 'winner', size, mtimeMs, contentHash: hash('winner') });
      expect(loaded).toMatchObject({ size, mtimeMs, contentHash: expectedContentHash });
      expect(readFileSync(target, 'utf8')).toBe('winner');
    } finally {
      stageWrite.mockRestore();
      rename.mockImplementation(publish);
    }

    expect(await invoke(handleWriteFile, { filePath, content: 'next', expectedContentHash: hash('winner') }))
      .toMatchObject({ success: true, contentHash: hash('next') });
    expect(await invoke(handleWriteFile, { filePath, content: 'force', requireTextTarget: true }))
      .toMatchObject({ success: true, contentHash: hash('force') });
    expect(readFileSync(target, 'utf8')).toBe('force');
  });

  it.each([
    ['invalid UTF-8 with no NUL', Buffer.from([0x41, 0xff, 0x42])],
    ['NUL at 16 KiB', Buffer.concat([Buffer.alloc(16 * 1024, 0x41), Buffer.from([0])])],
    ['incomplete final UTF-8 sequence', Buffer.concat([Buffer.alloc(64 * 1024, 0x41), Buffer.from([0xe2, 0x82])])],
  ])('rejects a text save on %s without truncating', async (_, bytes) => {
    const filePath = 'docs/note.txt';
    const target = join(root, filePath);
    writeFileSync(target, bytes);
    expect(await invoke(handleWriteFile, { filePath, content: 'replacement', requireTextTarget: true }))
      .toMatchObject({ success: false, errorCode: 'FILE_IS_BINARY', error: 'Cannot overwrite a binary file from text Canvas.' });
    expect(readFileSync(target)).toEqual(bytes);
  });

  it('refuses binary control characters in submitted text before replacing a healthy source', async () => {
    const filePath = 'docs/note.txt';
    const target = join(root, filePath);
    writeFileSync(target, 'safe');
    expect(await invoke(handleWriteFile, { filePath, content: 'idea\0end', requireTextTarget: true }))
      .toMatchObject({ success: false, errorCode: 'FILE_IS_BINARY' });
    expect(readFileSync(target, 'utf8')).toBe('safe');
  });

  it.each(['edited in place', 'replaced'])('rejects a text save when a multi-chunk file is %s mid-scan', async change => {
    const filePath = 'docs/note.txt';
    const target = join(root, filePath);
    const displaced = `${target}.original`;
    const initial = Buffer.alloc(128 * 1024, 'a');
    const newer = Buffer.alloc(initial.length, 'b');
    writeFileSync(target, initial);
    utimesSync(target, 1, 1);
    const { size: expectedSize, mtimeMs: expectedMtimeMs, ino } = statSync(target);
    const handle = await open(target, 'r');
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const { read } = prototype;
    let chunks = 0;
    const spy = vi.spyOn(prototype, 'read').mockImplementation(async function (...args) {
      const result = await read.apply(this, args);
      if (result.bytesRead && ++chunks === 1) {
        expect(result.bytesRead).toBe(64 * 1024);
        if (change === 'replaced') renameSync(target, displaced);
        writeFileSync(target, newer);
      }
      return result;
    });
    try {
      expect(await invoke(handleWriteFile, { filePath, content: 'stale save', requireTextTarget: true, expectedSize, expectedMtimeMs }))
        .toMatchObject({ success: false, errorCode: 'FILE_CONFLICT', error: 'File changed on disk during save validation.' });
      expect(chunks).toBe(2);
      expect(readFileSync(target)).toEqual(newer);
      if (change === 'replaced') expect(readFileSync(displaced)).toEqual(initial);
      else expect(statSync(target).ino).toBe(ino);
    } finally { spy.mockRestore(); }
  });

  it('accepts a UTF-8 character split across the 64 KiB scan boundary', async () => {
    const filePath = 'docs/note.txt';
    const target = join(root, filePath);
    writeFileSync(target, `${'a'.repeat(64 * 1024 - 1)}€`);
    expect(await invoke(handleWriteFile, { filePath, content: 'saved', requireTextTarget: true })).toMatchObject({ success: true });
    expect(readFileSync(target, 'utf8')).toBe('saved');
  });

  it.each(['expectedSize', 'expectedMtimeMs', 'expectedContentHash'])('does not recreate a loaded file deleted before saving with %s', async key => {
    const filePath = 'docs/note.txt';
    const target = join(root, filePath);
    const { size, mtimeMs, contentHash } = await invoke(handleReadFile, { filePath });
    const conditions = { expectedSize: size, expectedMtimeMs: mtimeMs, expectedContentHash: contentHash };
    rmSync(target);
    expect(await invoke(handleWriteFile, { filePath, content: 'saved', requireTextTarget: true, [key]: conditions[key] }))
      .toMatchObject({ success: false, errorCode: 'FILE_CONFLICT', error: 'File no longer exists on disk.' });
    expect(existsSync(target)).toBe(false);
  });

  it('reads, writes, creates, uploads and streams video inside the recorded root', async () => {
    expect(await invoke(handleReadFile, { filePath: 'docs/note.txt', workspaceBoundPreview: true })).toMatchObject({ content: 'inside' });
    expect(await invoke(handleWriteFile, { filePath: 'docs/new.txt', content: 'write' })).toMatchObject({ success: true });
    expect(await invoke(handleCreateFile, { filePath: 'nested/new.txt' })).toMatchObject({ success: true });
    expect(await invoke(handleUploadToDir, { dirPath: 'uploads/new', files: [{ name: 'upload.txt', data: b64('uploaded') }] }))
      .toMatchObject({ success: true, uploadedCount: 1 });
    expect(readFileSync(join(root, 'docs', 'new.txt'), 'utf8')).toBe('write');
    expect(readFileSync(join(root, 'nested', 'new.txt'), 'utf8')).toBe('');
    expect(readFileSync(join(root, 'uploads', 'new', 'upload.txt'), 'utf8')).toBe('uploaded');
    const video = await invoke(handleVideoMetadata, { filePath: 'clip.mp4' });
    expect(video).toMatchObject({ size: 5, mimeType: 'video/mp4' });
    expect(await invoke(handleVideoChunk, { filePath: video.filePath, start: 0, end: 4, expectedSize: video.size, expectedMtimeMs: video.mtimeMs }))
      .toMatchObject({ content: b64('video') });
  });

  it('rejects escaping paths and both internal and external symlinks across handlers', async () => {
    for (const path of ['../outside', outside, 'external', 'internal']) {
      expect(await invoke(handleListDirectory, { dirPath: path })).toMatchObject({ entries: [], errorCode: 'FILE_OUTSIDE_WORKSPACE' });
      expect(await invoke(handleReadFile, { filePath: `${path}/note.txt` })).toMatchObject({ errorCode: 'FILE_OUTSIDE_WORKSPACE' });
      expect(await invoke(handleWriteFile, { filePath: `${path}/note.txt`, content: 'overwrite' })).toMatchObject({ success: false, errorCode: 'FILE_OUTSIDE_WORKSPACE' });
      expect(await invoke(handleCreateFile, { filePath: `${path}/new.txt` })).toMatchObject({ success: false, errorCode: 'FILE_OUTSIDE_WORKSPACE' });
      expect(await invoke(handleUploadToDir, { dirPath: path, files: [{ name: 'new.txt', data: b64('upload') }] }))
        .toMatchObject({ success: false, errorCode: 'FILE_OUTSIDE_WORKSPACE' });
      expect(await invoke(handleVideoMetadata, { filePath: `${path}/clip.mp4` })).toMatchObject({ errorCode: 'FILE_OUTSIDE_WORKSPACE' });
      expect(await invoke(handleVideoChunk, { filePath: `${path}/clip.mp4` })).toMatchObject({ errorCode: 'FILE_OUTSIDE_WORKSPACE' });
    }
    expect(await invoke(handleReadFile, { filePath: join(outside, 'note.txt'), responseImagePreview: true })).toMatchObject({ errorCode: 'FILE_OUTSIDE_WORKSPACE' });
    expect(await invoke(handleUploadToDir, { files: ['linked.txt', 'dangling', '../outside/note.txt'].map(name => ({ name, data: b64('overwrite') })) }))
      .toMatchObject({ success: false, errorCount: 3 });
    expect(readFileSync(join(root, 'docs', 'note.txt'), 'utf8')).toBe('inside');
    expect(readdirSync(join(root, 'docs'))).toEqual(['note.txt']);
    expect(readFileSync(join(outside, 'note.txt'), 'utf8')).toBe('outside');
    expect(readdirSync(outside)).toEqual(['note.txt']);
  });

  it('revalidates persisted private roots in both the live and read-only bridge', async () => {
    const namespaceKey = createHash('sha256').update(`wss://workbench.example\0workbench-agent\0${owner}`).digest('hex').slice(0, 24);
    const writer = createCreationStore({ yeaftDir: dir, namespaceKey,
      namespaceBinding: { ownerId: owner, serverUrl: 'wss://workbench.example', agentId: 'workbench-agent' } });
    try {
      const sibling = join(writer.creationsRoot, 'ns-sibling');
      const sameNamespaceWrongId = join(writer.root, '_workspaces', 'another');
      mkdirSync(sibling);
      mkdirSync(sameNamespaceWrongId, { recursive: true });
      const invalid = [sibling, writer.creationsRoot, realpathSync(dir), dirname(realpathSync(dir)), sameNamespaceWrongId];
      for (const rootDir of invalid) {
        writer.run("UPDATE creations SET data=json_set(data,'$.rootDir',?) WHERE id=?", rootDir, creationId);
        expect(await resolveCreationWorkspaceRoot(owner, creationId)).toBeNull();
      }
      await bridge.close();
      bridge = createCreationBridge();
      for (const rootDir of invalid) {
        writer.run("UPDATE creations SET data=json_set(data,'$.rootDir',?) WHERE id=?", rootDir, creationId);
        expect(await resolveCreationWorkspaceRoot(owner, creationId)).toBeNull();
      }
      const legacy = join(writer.root, 'workspaces', creationId);
      mkdirSync(legacy, { recursive: true });
      // Model a pre-identity row, not a path change with a stale binding identity.
      writer.run("UPDATE creations SET data=json_set(json_remove(data,'$.boundRootIdentity'),'$.rootDir',?) WHERE id=?", legacy, creationId);
      expect(await resolveCreationWorkspaceBinding(owner, creationId)).toEqual({ rootDir: legacy, boundRootIdentity: null });
      expect(await resolveCreationWorkspaceRoot(owner, creationId)).toBe(legacy);
    } finally { writer.close(); }
  });

  it('rejects destructive operations on the bound root and symlinks but allows strict children', async () => {
    for (const path of ['.', root]) {
      await expect(resolveWorkItemPath(msg, path, outside, { strictDescendant: true })).rejects.toMatchObject(err('FILE_OUTSIDE_WORKSPACE'));
      expect(await invoke(handleDeleteFiles, { paths: [path] })).toMatchObject({ success: false, deletedCount: 0 });
      expect(await invoke(handleMoveFiles, { paths: [path], destination: 'move-here' })).toMatchObject({ success: false, movedCount: 0 });
      expect(await invoke(handleCopyFiles, { paths: [path], destination: '.' })).toMatchObject({ success: false, copiedCount: 0 });
    }
    expect(readdirSync(root)).not.toContain('move-here');
    expect(readFileSync(join(root, 'docs', 'note.txt'), 'utf8')).toBe('inside');
    symlinkSync(outside, join(root, 'docs', 'nested-link'), 'dir');
    for (const path of ['linked.txt', 'external/note.txt', 'docs']) {
      expect(await invoke(handleDeleteFiles, { paths: [path] })).toMatchObject({ success: false });
      expect(await invoke(handleMoveFiles, { paths: [path], destination: 'moved' })).toMatchObject({ success: false });
      expect(await invoke(handleCopyFiles, { paths: [path], destination: 'copied' })).toMatchObject({ success: false });
    }
    expect(await invoke(handleCopyFiles, { paths: ['docs/note.txt'], destination: 'copied' })).toMatchObject({ success: true });
    expect(readFileSync(join(root, 'copied', 'note.txt'), 'utf8')).toBe('inside');
    expect(await invoke(handleDeleteFiles, { paths: ['docs/note.txt'] })).toMatchObject({ success: true, deletedCount: 1 });
    expect(existsSync(join(root, 'docs', 'note.txt'))).toBe(false);
    expect(statSync(root).isDirectory()).toBe(true);
  });

  it('keeps read metadata and bytes on the same descriptor if the pathname changes', async () => {
    const path = join(root, 'docs', 'note.txt');
    const handle = await open(path, 'r');
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const read = prototype.read;
    let replaced = false;
    const spy = vi.spyOn(prototype, 'read').mockImplementation(async function (...args) {
      if (!replaced && realpathSync(`/proc/self/fd/${this.fd}`) === path) {
        replaced = true;
        renameSync(path, join(root, 'docs', 'original.txt'));
        writeFileSync(path, 'replacement');
      }
      return read.apply(this, args);
    });
    try {
      expect(await invoke(handleReadFile, { filePath: path })).toMatchObject({ content: 'inside' });
      expect(replaced).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe('replacement');
    } finally { spy.mockRestore(); }
  });

  it('closes pinned descriptors on success and rejection, and rejects leaf links and non-regular files', async () => {
    const procFds = '/proc/self/fd';
    const openWorkspaceFds = () => readdirSync(procFds).flatMap(fd => {
      try { return realpathSync(join(procFds, fd)).startsWith(root) ? [fd] : []; } catch { return []; }
    });
    symlinkSync(join(root, 'clip.mp4'), join(root, 'linked.mp4'));
    mkdirSync(join(root, 'directory.mp4'));
    for (const filePath of ['linked.mp4', 'directory.mp4']) {
      expect(await invoke(handleVideoMetadata, { filePath })).toMatchObject({ errorCode: 'FILE_OUTSIDE_WORKSPACE' });
      expect(await invoke(handleVideoChunk, { filePath })).toMatchObject({ errorCode: 'FILE_OUTSIDE_WORKSPACE' });
      expect(await invoke(handleWriteFile, { filePath, content: 'overwrite' })).toMatchObject({ success: false });
      expect(await invoke(handleReadFile, { filePath })).toMatchObject({ errorCode: 'FILE_OUTSIDE_WORKSPACE' });
    }
    expect(await invoke(handleCreateFile, { filePath: 'linked.txt' })).toMatchObject({ success: false });
    expect(await invoke(handleWriteFile, { filePath: 'docs/note.txt', content: 'new' })).toMatchObject({ success: true });
    expect(await invoke(handleReadFile, { filePath: 'docs/note.txt' })).toMatchObject({ content: 'new' });
    expect(await invoke(handleVideoMetadata, { filePath: 'clip.mp4' })).toMatchObject({ size: 5 });
    expect(await invoke(handleVideoChunk, { filePath: 'clip.mp4', start: 10, end: 11 })).toMatchObject({ errorCode: 'VIDEO_RANGE_INVALID' });
    expect(openWorkspaceFds()).toEqual([]);
  });

  it('fails closed for missing or unowned creations and absent authenticated ownership', async () => {
    for (const args of [{ creationId: 'missing' }, { creationId: '' }, { _requestUserId: 'owner-b' }, { _requestUserId: undefined }]) {
      await expect(resolveWorkItemPath({ ...msg, ...args }, '.', outside)).rejects.toMatchObject(err('FILE_OUTSIDE_WORKSPACE'));
      for (const [handler, payload] of [
        [handleListDirectory, {}], [handleReadFile, { filePath: 'docs/note.txt' }],
        [handleWriteFile, { filePath: 'docs/note.txt', content: 'overwrite' }], [handleCreateFile, { filePath: 'new.txt' }],
        [handleUploadToDir, { files: [{ name: 'new.txt', data: b64('upload') }] }],
      ]) {
        expect(await invoke(handler, { ...args, ...payload })).toMatchObject({ errorCode: 'FILE_OUTSIDE_WORKSPACE' });
      }
    }
  });
});

// Windows pins every directory from the drive root down and opens one child
// at a time relative to it (NtCreateFile, no reparse). These run on Windows
// hosts; Linux CI covers the /proc/self/fd implementation above.
describe.runIf(process.platform === 'win32')('Creation-scoped Workbench files on Windows', () => {
  const owner = 'owner-win';
  const creationId = 'win-files';
  const sha = text => createHash('sha256').update(text, 'utf8').digest('hex');
  let root;
  let outside;
  let bridge;
  let savedContext;
  let replies;
  let msg;

  beforeEach(async () => {
    const base = realpathSync.native(dir);
    root = join(base, 'workspace');
    outside = join(base, 'outside');
    mkdirSync(join(root, 'docs'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(root, 'docs', 'note.md'), 'inside');
    writeFileSync(join(outside, 'secret.md'), 'outside');
    savedContext = Object.fromEntries(['CONFIG', 'agentId', 'creationBridge', 'sendToServer'].map(key => [key, ctx[key]]));
    replies = [];
    Object.assign(ctx, {
      CONFIG: { yeaftDir: dir, serverUrl: 'wss://workbench.example', workDir: outside },
      agentId: 'workbench-agent', sendToServer: async reply => { replies.push(reply); return 'sent'; },
    });
    bridge = createCreationBridge({ send: reply => replies.push(reply) });
    await bridge.request({ type: 'creation_request', ownerId: owner, requestId: 'setup', op: 'create_creation',
      payload: { id: creationId, rootDir: root, initializeFolder: true } });
    expect(replies.pop()).toMatchObject({ ok: true });
    // A junction to a folder outside the workspace, created after binding.
    symlinkSync(outside, join(root, 'external'), 'junction');
    msg = { creationId, _requestUserId: owner, workDir: outside, rootDir: outside };
  });

  afterEach(async () => {
    try { await bridge?.close(); }
    finally { Object.assign(ctx, savedContext); }
  });

  async function invoke(handler, args = {}) {
    await handler({ ...msg, ...args });
    return replies.pop();
  }

  it('advertises the workbench and lists, reads and saves inside the bound folder', async () => {
    expect(supportsCreationWorkbenchFiles()).toBe(true);
    const listing = await invoke(handleListDirectory);
    expect(listing.dirPath).toBe(root);
    const names = listing.entries.map(entry => entry.name);
    expect(names).toEqual(expect.arrayContaining(['docs', 'sources', 'README.md']));
    expect(names).not.toContain('external');

    const note = join(root, 'docs', 'note.md');
    const read = await invoke(handleReadFile, { filePath: 'docs/note.md' });
    expect(read).toMatchObject({ content: 'inside', size: 6, contentHash: sha('inside') });
    const saved = await invoke(handleWriteFile, { filePath: 'docs/note.md', content: '新的内容', requireTextTarget: true,
      expectedSize: read.size, expectedMtimeMs: read.mtimeMs, expectedContentHash: read.contentHash });
    expect(saved).toMatchObject({ success: true, size: Buffer.byteLength('新的内容'), contentHash: sha('新的内容') });
    expect(readFileSync(note, 'utf8')).toBe('新的内容');
    expect(saved.mtimeMs).toBe(statSync(note).mtimeMs);
    expect(readdirSync(join(root, 'docs'))).toEqual(['note.md']);

    // Autosave chains saves from the previous reply, with no read in between.
    let previous = saved;
    for (const content of ['第二次保存', '第三次保存']) {
      previous = await invoke(handleWriteFile, { filePath: 'docs/note.md', content, requireTextTarget: true,
        expectedSize: previous.size, expectedMtimeMs: previous.mtimeMs, expectedContentHash: previous.contentHash });
      expect(previous).toMatchObject({ success: true, contentHash: sha(content) });
      expect(readFileSync(note, 'utf8')).toBe(content);
    }

    // The old hash no longer matches: nothing is written.
    expect(await invoke(handleWriteFile, { filePath: 'docs/note.md', content: 'stale', expectedContentHash: read.contentHash }))
      .toMatchObject({ success: false, errorCode: 'FILE_CONFLICT' });
    expect(readFileSync(note, 'utf8')).toBe('第三次保存');
  });

  it('accepts a ChangeTime-only change (e.g. an endpoint DLP stamp) between lookup and the locked open', async () => {
    const note = join(root, 'docs', 'note.md');
    const read = await invoke(handleReadFile, { filePath: 'docs/note.md' });
    let stamped = false;
    windowsHooks.afterInspect = name => {
      if (name !== 'note.md') return;
      windowsHooks.afterInspect = null;
      stamped = true;
      // Toggling an attribute changes only ChangeTime, like a filter adding an EA.
      expect(spawnSync('attrib', ['+H', note]).status).toBe(0);
      expect(spawnSync('attrib', ['-H', note]).status).toBe(0);
    };
    try {
      expect(await invoke(handleWriteFile, { filePath: 'docs/note.md', content: 'after a stamp',
        expectedSize: read.size, expectedMtimeMs: read.mtimeMs, expectedContentHash: read.contentHash }))
        .toMatchObject({ success: true });
    } finally { windowsHooks.afterInspect = null; }
    expect(stamped).toBe(true);
    expect(readFileSync(note, 'utf8')).toBe('after a stamp');
  });

  it('creates, copies and deletes entries but never the workspace root', async () => {
    expect(await invoke(handleCreateFile, { filePath: 'drafts/ch1.md' })).toMatchObject({ success: true });
    expect(await invoke(handleCreateFile, { filePath: 'drafts/ch1.md' })).toMatchObject({ success: false, errorCode: 'EEXIST' });
    expect(await invoke(handleCreateFile, { filePath: 'drafts/parts', isDirectory: true })).toMatchObject({ success: true });
    expect(await invoke(handleCopyFiles, { paths: ['docs'], destination: 'drafts' })).toMatchObject({ success: true, copiedCount: 1 });
    expect(readFileSync(join(root, 'drafts', 'docs', 'note.md'), 'utf8')).toBe('inside');
    expect(await invoke(handleDeleteFiles, { paths: ['drafts'] })).toMatchObject({ success: true, deletedCount: 1 });
    expect(existsSync(join(root, 'drafts'))).toBe(false);
    expect(await invoke(handleDeleteFiles, { paths: ['.'] })).toMatchObject({ success: false, deletedCount: 0 });
    expect(readFileSync(join(root, 'docs', 'note.md'), 'utf8')).toBe('inside');
  });

  it('refuses junction, parent and stream escapes for every operation', async () => {
    expect(await invoke(handleReadFile, { filePath: 'external/secret.md' })).toMatchObject({ errorCode: 'FILE_OUTSIDE_WORKSPACE' });
    expect(await invoke(handleWriteFile, { filePath: 'external/secret.md', content: 'pwned' }))
      .toMatchObject({ success: false, errorCode: 'FILE_OUTSIDE_WORKSPACE' });
    expect(await invoke(handleListDirectory, { dirPath: 'external' })).toMatchObject({ entries: [], errorCode: 'FILE_OUTSIDE_WORKSPACE' });
    expect(await invoke(handleCreateFile, { filePath: 'external/new.md' })).toMatchObject({ success: false, errorCode: 'FILE_OUTSIDE_WORKSPACE' });
    expect(await invoke(handleDeleteFiles, { paths: ['external'] })).toMatchObject({ success: false, deletedCount: 0 });
    expect(await invoke(handleCopyFiles, { paths: ['external'], destination: 'docs' })).toMatchObject({ success: false, copiedCount: 0 });
    expect(await invoke(handleReadFile, { filePath: '../outside/secret.md' })).toMatchObject({ errorCode: 'FILE_OUTSIDE_WORKSPACE' });
    expect(await invoke(handleReadFile, { filePath: 'docs/note.md:Zone.Identifier' })).toMatchObject({ errorCode: 'INVALID_PATH' });
    expect(readdirSync(outside)).toEqual(['secret.md']);
    expect(readFileSync(join(outside, 'secret.md'), 'utf8')).toBe('outside');
    expect(lstatSync(join(root, 'external')).isSymbolicLink()).toBe(true);
  });

  it('refuses to replace a file another program is writing, and keeps its ACL and streams on save', async () => {
    const note = join(root, 'docs', 'note.md');
    writeFileSync(`${note}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
    expect(spawnSync('icacls', [note, '/grant', '*S-1-5-32-545:(R)']).status).toBe(0);
    const acl = () => spawnSync('icacls', [note], { encoding: 'utf8' }).stdout.replace(note, '').trim();
    const before = acl();
    expect(before).toContain('BUILTIN\\Users:(R)');
    const writer = openSync(note, 'r+');
    try {
      expect(await invoke(handleWriteFile, { filePath: 'docs/note.md', content: 'blocked' }))
        .toMatchObject({ success: false, errorCode: 'FILE_CONFLICT' });
    } finally { closeSync(writer); }
    expect(readFileSync(note, 'utf8')).toBe('inside');
    expect(await invoke(handleWriteFile, { filePath: 'docs/note.md', content: 'saved' })).toMatchObject({ success: true });
    expect(readFileSync(note, 'utf8')).toBe('saved');
    expect(readFileSync(`${note}:Zone.Identifier`, 'utf8')).toContain('ZoneId=3');
    expect(acl()).toBe(before);
    expect(readdirSync(join(root, 'docs'))).toEqual(['note.md']);
  });

  it('applies a document version after backing up the replaced bytes, and not while another program writes', async () => {
    const folder = join(realpathSync.native(dir), 'apply-win');
    mkdirSync(folder);
    const target = join(folder, 'ch1.md');
    writeFileSync(target, 'Original on disk\n');
    const { creation } = req('create_creation', { id: 'apply-win', title: 'Win', rootDir: folder, initializeFolder: true });
    const scope = { creationId: 'apply-win', expectedBindingRevision: creation.workspaceBindingRevision, filePath: 'ch1.md' };
    req('create_doc_version', { ...scope, versionId: 'cand', label: 'Candidate', content: 'Candidate applied\n' });
    const apply = extra => req('apply_doc_version', { ...scope, versionId: 'cand',
      expectedContentHash: sha('Original on disk\n'), draftContent: 'Original on disk\n', ...extra });

    const writer = openSync(target, 'r+');
    try {
      await expect(apply()).rejects.toThrow(err('FILE_CONFLICT'));
    } finally { closeSync(writer); }
    expect(readFileSync(target, 'utf8')).toBe('Original on disk\n');

    expect(await apply({ applyId: 'apply-win-1' })).toMatchObject({ applied: true, applyId: 'apply-win-1' });
    expect(readFileSync(target, 'utf8')).toBe('Candidate applied\n');
    const listed = req('list_doc_versions', scope);
    expect(listed.recentApplyIds).toContain('apply-win-1');
    const backups = listed.versions.filter(v => v.source === 'auto-backup')
      .map(v => req('get_doc_version', { ...scope, versionId: v.id }).version.content);
    expect(backups).toContain('Original on disk\n');

    // A second apply right after the first, with no read in between.
    req('create_doc_version', { ...scope, versionId: 'cand2', label: 'Second', content: 'Second candidate\n' });
    expect(await req('apply_doc_version', { ...scope, versionId: 'cand2', applyId: 'apply-win-2',
      expectedContentHash: sha('Candidate applied\n'), draftContent: 'Candidate applied\n' }))
      .toMatchObject({ applied: true, applyId: 'apply-win-2' });
    expect(readFileSync(target, 'utf8')).toBe('Second candidate\n');
    expect(readdirSync(folder).filter(name => name.startsWith('.creation-') || name.includes('concurrent-backup'))).toEqual([]);
  });

  it('gives reading Q&A ListDir, FileRead and Grep tools that never cross a junction', async () => {
    writeFileSync(join(outside, 'secret.md'), 'inside the other folder');
    const binding = await resolveCreationWorkspaceBinding(owner, creationId);
    const { defs, hasLocalTools } = await buildDefaultReadingQaTools({
      workspaceBinding: binding, config: { search: { disableWebResearch: true } },
    });
    expect(hasLocalTools).toBe(true);
    const tool = name => defs.find(def => def.name === name);
    const listed = JSON.parse(await tool('ListDir').execute({ path: '.' }));
    expect(listed.entries.map(entry => entry.path)).toEqual(expect.arrayContaining(['docs/', 'README.md']));
    expect(listed.entries.map(entry => entry.path)).not.toContain('external/');
    expect(JSON.parse(await tool('FileRead').execute({ file_path: 'docs/note.md' })).content).toBe('1: inside');
    expect(JSON.parse(await tool('Grep').execute({ pattern: 'inside' })).matches)
      .toEqual([{ path: 'docs/note.md', line: 1, text: 'inside' }]);
    await expect(tool('FileRead').execute({ file_path: 'external/secret.md' })).rejects.toThrow();
    await expect(tool('ListDir').execute({ path: 'external' })).rejects.toThrow();
  });

  it('imports a source folder into sources/ without following junctions', () => {
    const source = join(realpathSync.native(dir), 'research');
    mkdirSync(join(source, 'notes'), { recursive: true });
    writeFileSync(join(source, 'a.md'), 'alpha');
    writeFileSync(join(source, 'notes', 'b.md'), 'beta');
    symlinkSync(outside, join(source, 'escape'), 'junction');
    const folder = join(realpathSync.native(dir), 'import-win');
    mkdirSync(folder);
    // The source folder must not overlap the Agent's private storage.
    const importService = createCreationService({ yeaftDir: join(dir, 'yeaft-private-win') });
    try {
      const request = (op, payload) => importService.request({ op, payload });
      const { creation } = request('create_creation', { id: 'import-win', rootDir: folder, initializeFolder: true, autoPlan: false });
      const first = request('import_source_folder', { creationId: creation.id, sourceDir: source, importKey: 'win:a' });
      expect(first.imported).toMatchObject({ folderName: 'research', destRelPath: 'sources/research', copiedFiles: 2, skippedFiles: 1 });
      expect(readFileSync(join(folder, 'sources', 'research', 'notes', 'b.md'), 'utf8')).toBe('beta');
      expect(existsSync(join(folder, 'sources', 'research', 'escape'))).toBe(false);
      expect(request('import_source_folder', { creationId: creation.id, sourceDir: source, importKey: 'win:a' }).imported)
        .toMatchObject({ folderName: 'research' });
      expect(request('import_source_folder', { creationId: creation.id, sourceDir: source }).imported)
        .toMatchObject({ folderName: 'research-2', copiedFiles: 2 });
      expect(readdirSync(outside)).toEqual(['secret.md']);
    } finally { importService.close(); }
  });

  it('reads the base document and reference files for multi-model drafts, refusing junctions', async () => {
    const folder = join(realpathSync.native(dir), 'refs-win');
    mkdirSync(join(folder, 'chapters'), { recursive: true });
    writeFileSync(join(folder, 'chapters', 'ch03.md'), 'Old combat beat.');
    writeFileSync(join(folder, 'chapters', 'STATE.md'), 'Hero injury: sprained left wrist.');
    writeFileSync(join(outside, 'secret.md'), 'TOP-SECRET-7731');
    symlinkSync(outside, join(folder, 'linked'), 'junction');
    const prompts = [];
    const customService = createCreationService({
      yeaftDir: join(dir, 'agent-refs-win'),
      adapterFactory: async () => ({
        adapter: {
          getModelPolicy: ref => ({ id: ref.split('/').at(-1), protocol: 'openai-responses', maxOutput: 16_384, contextWindow: 128_000, effortOptions: ['high'] }),
          captureStream: async function* (params) {
            prompts.push(params.messages[0].content);
            yield { type: 'text_delta', text: 'Rewritten beat' };
            yield { type: 'stop', stopReason: 'end_turn' };
          },
        },
        model: 'p/m1',
        config: { availableModels: [{ id: 'm1', ref: 'p/m1', provider: 'p', label: 'M1', protocol: 'openai-responses', effortOptions: ['high'], maxOutput: 16_384 }] },
      }),
    });
    try {
      const { creation } = customService.request({ op: 'create_creation', payload: { id: 'refs-win', title: 'Refs', rootDir: folder, initializeFolder: true } });
      const payload = { creationId: 'refs-win', expectedBindingRevision: creation.workspaceBindingRevision,
        filePath: 'chapters/ch03.md', mode: 'rewrite_doc', models: [{ modelRef: 'p/m1' }] };
      await expect(customService.request({ op: 'generate_doc_versions', payload: { ...payload, referenceFiles: ['linked/secret.md'] } }))
        .rejects.toMatchObject({ code: 'INVALID_PATH' });
      const ack = await customService.request({
        op: 'generate_doc_versions',
        payload: { ...payload, referenceFiles: ['chapters/STATE.md'] },
        meta: { targetClientId: 'tab-win', ownerId: 'owner-1', isOriginActive: () => true },
      });
      await Promise.all(ack.versions.map(v => customService.aiAssistant.waitForJob(v.id)));
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('Old combat beat.');
      expect(prompts[0]).toContain('Hero injury: sprained left wrist.');
      expect(prompts[0]).not.toContain('TOP-SECRET-7731');
    } finally { await customService.close(); }
  });
});

describe('Creation categories and document review workflow', () => {
  it('derives kinds for new categories and infers legacy categories without a write', () => {
    const { creation } = req('create_creation', { category: 'media' });
    expect(creation).toMatchObject({ kind: 'video', modality: 'video_episode', category: 'media' });
    const { id } = store.createCreation({ kind: 'gallery' });
    store.run("UPDATE creations SET data=json_remove(data,'$.category') WHERE id=?", id);
    expect(store.getCreation(id).category).toBe('media');
    expect(store.listCreations().find(item => item.id === id).category).toBe('media');
    expect(JSON.parse(store.one('SELECT data FROM creations WHERE id=?', id).data)).not.toHaveProperty('category');
    expect(req('update_creation', { creationId: id, category: 'article' }).creation).toMatchObject({ kind: 'gallery', category: 'article' });
    expect(() => req('update_creation', { creationId: id, category: 'constructor' })).toThrow(err('INVALID_REQUEST'));
    expect(() => store.createCreation({ category: 'unknown' })).toThrow(err('INVALID_REQUEST'));
    expect(store.createCreation({ category: 'deck' })).toMatchObject({ kind: 'deck', category: 'deck' });
  });

  it('normalizes paths, counts open comments, and cascades stored workflow on deletion', () => {
    const { id } = store.createCreation({});
    const creationId = id;
    const filePath = 'docs/chapter.md';
    expect(req('get_doc_states', { creationId })).toEqual({ states: {} });
    expect(req('get_doc_review', { creationId, filePath })).toEqual({ review: null });
    expect(req('set_doc_state', { creationId, filePath, status: 'draft' }))
      .toEqual({ filePath, status: 'draft', updatedAt: expect.any(String) });
    store.setDocState(id, '__proto__', 'final');
    const annotation = { id: 'a', status: 'open' };
    store.saveDocReview(id, filePath, { annotations: [annotation, { id: 'b', status: 'dismissed' }], lensResults: [{ annotations: [annotation] }] });
    expect(req('get_doc_states', { creationId }).states[filePath]).toMatchObject({ status: 'draft', openReviewCount: 1 });
    expect(Object.hasOwn(store.listDocStates(id), '__proto__')).toBe(true);
    expect(req('update_review_annotation', { creationId, filePath, annotationId: 'a', status: 'accepted' }).review.lensResults[0].annotations[0].status).toBe('accepted');
    expect(req('get_doc_states', { creationId }).states[filePath].openReviewCount).toBe(0);
    expect(() => store.updateDocReviewAnnotation(id, filePath, 'missing', 'accepted')).toThrow(err('NOT_FOUND'));
    expect(() => store.updateDocReviewAnnotation(id, 'missing.md', 'a', 'accepted')).toThrow(err('NOT_FOUND'));
    expect(() => store.updateDocReviewAnnotation(id, filePath, 'a', 'final')).toThrow(err('INVALID_REQUEST'));
    expect(() => store.setDocState(id, filePath, 'active')).toThrow(err('INVALID_REQUEST'));
    for (const unsafePath of ['', '/./', 'here/../there', 'here/./there', 'a\0b', 'a\u0085b', '🌟'.repeat(257)]) {
      expect(() => store.getDocReview(id, unsafePath)).toThrow(err('INVALID_REQUEST'));
    }
    expect(() => store.saveDocReview(id, filePath, { text: 'x'.repeat(512 * 1024) })).toThrow(err('LIMIT_EXCEEDED'));
    expect(() => store.listDocStates('unknown')).toThrow(err('NOT_FOUND'));
    store.beginDocReviewAttempt(id, filePath);
    req('delete_creation', { creationId });
    for (const table of ['creation_doc_states', 'creation_doc_reviews', 'creation_doc_review_attempts']) {
      expect(store.one(`SELECT COUNT(*) AS count FROM ${table} WHERE creation_id=?`, creationId).count).toBe(0);
    }
  });

  it('caps the union of workflow paths while keeping existing paths writable', () => {
    const { creation: { id } } = req('create_creation');
    const { creation: { id: otherId } } = req('create_creation');
    const reviewOnly = 'review-only.md';
    store.saveDocReview(id, reviewOnly, { annotations: [{ status: 'open' }, { status: 'accepted' }] });
    expect(store.getDocState(id, reviewOnly)).toBeNull();
    expect(store.listDocStates(id)[reviewOnly]).toEqual({ status: 'draft', updatedAt: expect.any(String), openReviewCount: 1 });
    for (let i = 0; i < 498; i++) store.setDocState(id, `docs/${i}.md`, 'draft');
    const pending = store.beginDocReviewAttempt(id, 'pending.md');
    expect(store.beginDocReviewAttempt(id, 'pending.md').attemptToken).not.toBe(pending.attemptToken);
    const overflow = store.beginDocReviewAttempt(id, 'overflow.md');
    store.setDocState(id, 'pending.md', 'draft');
    expect(() => store.setDocState(id, 'overflow.md', 'draft')).toThrow(err('LIMIT_EXCEEDED'));
    expect(() => store.saveDocReview(id, 'overflow.md', {}, overflow)).toThrow(err('LIMIT_EXCEEDED'));
    const updated = store.setDocState(id, reviewOnly, 'final');
    store.saveDocReview(id, 'docs/0.md', { annotations: [] });
    store.saveDocReview(id, reviewOnly, { annotations: [] });
    expect(Object.keys(store.listDocStates(id))).toHaveLength(500);
    expect(store.setDocState(otherId, 'overflow.md', 'draft')).toMatchObject({ status: 'draft' });
    const one = vi.spyOn(store, 'one');
    const all = vi.spyOn(store, 'all');
    expect(store.getDocState(id, reviewOnly)).toEqual(updated);
    expect(one).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/WHERE creation_id=\? AND file_path=\?/), id, reviewOnly);
    expect(all).not.toHaveBeenCalled();
  });

  it('uses only canonical relative paths as persisted workflow keys', () => {
    const { creation: { id } } = req('create_creation');
    const valid = 'chapter/draft.md';
    const state = store.setDocState(id, valid, 'draft');
    const first = store.beginDocReviewAttempt(id, valid);
    const second = store.beginDocReviewAttempt(id, valid);
    expect(() => store.saveDocReview(id, valid, {}, first)).toThrow(err('STALE'));
    store.clearDocReviewAttempt(id, valid, first.attemptToken);
    const review = store.saveDocReview(id, valid, { annotations: [] }, second);
    for (const filePath of ['chapter\\draft.md', '/chapter/draft.md', '//host/chapter/draft.md',
      '\\\\host\\chapter\\draft.md', 'C:chapter/draft.md', './chapter/draft.md', 'bad\uD800.md']) {
      expect(() => store.setDocState(id, filePath, 'final')).toThrow(err('INVALID_REQUEST'));
      expect(() => store.saveDocReview(id, filePath, {})).toThrow(err('INVALID_REQUEST'));
      expect(() => store.beginDocReviewAttempt(id, filePath)).toThrow(err('INVALID_REQUEST'));
    }
    expect(() => store.saveDocReview(id, valid, {}, first)).toThrow(err('STALE'));
    expect(() => store.saveDocReview(id, valid, {}, second)).toThrow(err('STALE'));
    expect(() => store.saveDocReview(id, 'missing-attempt.md', {}, second)).toThrow(err('STALE'));
    expect(store.getDocState(id, valid)).toEqual(state);
    expect(store.getDocReview(id, valid)).toEqual(review);
    expect(Object.keys(store.listDocStates(id))).toEqual([valid]);
  });

  it.each(['close', 'replacement', 'prompt replacement without another request', 'commit fence before replacement is observed'])('fences reviews on Agent socket %s', async mode => {
    const origin = new EventEmitter();
    const context = { CONFIG: { yeaftDir: dir, serverUrl: 'wss://reviews.example' }, agentId: 'agent:1', ws: origin };
    const sent = [];
    let runtime;
    let finish;
    const call = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const bridge = createCreationBridge({ context, send: message => sent.push(message), createService: options => {
      return runtime = createCreationService({ ...options, adapterFactory: () => ({ adapter: { call } }) });
    } });
    const request = async (op, payload) => {
      await bridge.request({ type: 'creation_request', requestId: op, ownerId: 'owner', op, payload, targetClientId: 'tab-a' });
      return sent.find(message => message.requestId === op);
    };
    try {
      const { data: { creation: { id: creationId } } } = await request('create_creation', {});
      const filePath = 'doc.md';
      const { data: { jobId } } = await request('review_document', { creationId, filePath, content: 'Draft.', lensIds: ['chief_editor'] });
      const done = runtime.aiAssistant.waitForJob(jobId);
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
      expect(origin.listenerCount('close')).toBe(1);
      if (mode === 'close') origin.emit('close');
      else context.ws = new EventEmitter();
      if (mode === 'prompt replacement without another request') bridge.cancelSocketJobs(origin);
      if (mode === 'replacement') await request('get_creation', { creationId });
      if (mode !== 'commit fence before replacement is observed') {
        expect(call.mock.calls[0][0].signal.aborted).toBe(true);
        expect(origin.listenerCount('close')).toBe(mode === 'prompt replacement without another request' ? 1 : 0);
      }
      finish({ text: '{"summary":"late","annotations":[]}' });
      expect(await done).toMatchObject({ status: 'cancelled' });
      expect(runtime.store.getDocReview(creationId, filePath)).toBeNull();
      expect(runtime.store.getDocState(creationId, filePath)).toBeNull();
      expect(runtime.store.all('SELECT * FROM creation_doc_review_attempts')).toEqual([]);
      expect(sent.some(message => message.event?.type.startsWith('doc_'))).toBe(false);
    } finally { await bridge.close(); }
    expect(origin.listenerCount('close')).toBe(0);
    expect(context.ws.listenerCount('close')).toBe(0);
  });

  it.each([true, false])('supersedes reviews across SQLite connections (newer commits first: %s)', async newerCommitsFirst => {
    const pending = [];
    const startRuntime = bootId => createCreationService({ yeaftDir: dir, bootId,
      adapterFactory: () => ({ adapter: { call: () => new Promise(resolve => pending.push(resolve)) } }),
    });
    const first = startRuntime('review-a');
    let second;
    try {
      const { id: creationId } = first.store.createCreation({});
      const filePath = 'doc.md';
      const start = runtime => {
        const { jobId } = runtime.request({ op: 'review_document', payload: { creationId, filePath, content: 'Draft.', lensIds: ['chief_editor'] } });
        return runtime.aiAssistant.waitForJob(jobId);
      };
      const older = start(first);
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      second = startRuntime('review-b');
      const newer = start(second);
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      const complete = (index, summary) => pending[index]({ text: JSON.stringify({ summary, annotations: [] }) });
      if (newerCommitsFirst) {
        complete(1, 'newer');
        await newer;
      }
      complete(0, 'older');
      expect(await older).toMatchObject({ superseded: true });
      if (!newerCommitsFirst) {
        expect(first.store.getDocReview(creationId, filePath)).toBeNull();
        complete(1, 'newer');
      }
      const result = await newer;
      expect(result).toMatchObject({ status: 'completed', overallSummary: expect.stringContaining('newer') });
      expect(first.store.getDocReview(creationId, filePath)).toEqual(result);
      expect(second.store.getDocReview(creationId, filePath)).toEqual(result);
      expect(second.store.all('SELECT * FROM creation_doc_review_attempts')).toEqual([]);
    } finally { await Promise.all([first.close(), second?.close()]); }
  });

  it('keeps pre-ACK cancellations across namespace eviction and does not open uncached namespaces', async () => {
    const sent = [];
    const context = { CONFIG: { yeaftDir: dir, serverUrl: 'wss://reviews.example' }, agentId: 'agent:1', ws: new EventEmitter() };
    const call = vi.fn();
    const createService = vi.fn(options => createCreationService({ ...options, adapterFactory: () => ({ adapter: { call } }) }));
    const bridge = createCreationBridge({ context, send: message => sent.push(message), createService });
    let sequence = 0;
    const request = async (ownerId, op, payload = {}, targetClientId = 'tab-a') => {
      const requestId = `req-${++sequence}`;
      await bridge.request({ type: 'creation_request', requestId, op, ownerId, targetClientId, payload });
      return sent.find(message => message.requestId === requestId);
    };
    let reader;
    try {
      expect(await request('owner', 'cancel_client_ai_jobs', {}, 'uncached-tab')).toMatchObject({ ok: true, data: { cancelledCount: 0 } });
      expect(createService).not.toHaveBeenCalled();
      expect(await request('owner', 'inline_edit', {}, 'uncached-tab')).toMatchObject({ ok: false, errorCode: 'stale' });
      expect(createService).not.toHaveBeenCalled();
      const { data: { creation: { id: creationId } } } = await request('owner', 'create_creation');
      const { store: ownerStore } = createService.mock.results[0].value;
      const close = vi.spyOn(ownerStore, 'close');
      expect(await request('owner', 'cancel_client_ai_jobs')).toMatchObject({ ok: true, data: { cancelledCount: 0 } });
      for (let i = 0; i < 5; i++) expect(await request(`other-${i}`, 'list_creations')).toMatchObject({ ok: true });
      expect(close).toHaveBeenCalledTimes(1);
      reader = createCreationStore({ ...createService.mock.calls[0][0], readOnly: true });
      const before = reader.one('PRAGMA data_version');
      const path = { creationId, filePath: 'doc.md' };
      expect(await request('owner', 'review_document', { ...path, content: 'Draft.', lensIds: ['chief_editor'] }))
        .toMatchObject({ ok: false, errorCode: 'stale', error: 'Client connection was cancelled' });
      expect(await request('owner', 'inline_edit', { ...path, selectedText: 'Draft.', preset: 'polish' }))
        .toMatchObject({ ok: false, errorCode: 'stale' });
      expect(createService).toHaveBeenCalledTimes(6);
      expect(call).not.toHaveBeenCalled();
      expect(reader.one('PRAGMA data_version')).toEqual(before);
      expect(reader.listDocStates(creationId)).toEqual({});
      expect(reader.all('SELECT * FROM creation_doc_review_attempts')).toEqual([]);
    } finally { reader?.close(); await bridge.close(); }
  });

  it('rejects a review after another SQLite runtime rebinds X → Y → X', async () => {
    let finish;
    const first = createCreationService({ yeaftDir: dir, bootId: 'review-a',
      adapterFactory: () => ({ adapter: { call: () => new Promise(resolve => { finish = resolve; }) } }) });
    let second;
    try {
      const x = join(dir, 'x'), y = join(dir, 'y');
      mkdirSync(x);
      mkdirSync(y);
      const { id: creationId, workspaceBindingRevision: original } = first.store.createCreation({ rootDir: x });
      const filePath = 'doc.md';
      const { jobId } = first.request({ op: 'review_document', payload: { creationId, filePath, content: 'Draft.', lensIds: ['chief_editor'] } });
      const done = first.aiAssistant.waitForJob(jobId);
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      second = createCreationService({ yeaftDir: dir, bootId: 'review-b' });
      const bind = rootDir => second.request({ op: 'update_creation', payload: { creationId, rootDir } }).creation;
      expect(new Set([original, bind(y).workspaceBindingRevision, bind(x).workspaceBindingRevision]).size).toBe(3);
      expect(first.store.getCreation(creationId).rootDir).toBe(x);
      finish({ text: '{"summary":"stale","annotations":[]}' });
      expect(await done).toMatchObject({ superseded: true });
      expect(second.store.getDocReview(creationId, filePath)).toBeNull();
      expect(second.store.getDocState(creationId, filePath)).toBeNull();
      expect(second.store.all('SELECT * FROM creation_doc_review_attempts')).toEqual([]);
    } finally { await Promise.all([first.close(), second?.close()]); }
  });

  it('does not leak pending slots or consume durable quota after 505 failures and cancellations', async () => {
    const runtime = createCreationService({ yeaftDir: dir, bootId: 'review-failures',
      adapterFactory: () => ({ adapter: { call: () => { throw new Error('Unsuccessful provider call'); } } }) });
    try {
      const { id: creationId } = runtime.store.createCreation({});
      for (let i = 0; i < 505; i++) {
        const { jobId } = runtime.request({ op: 'review_document', payload: { creationId, filePath: `doc-${i}.md`, content: 'Draft.', lensIds: ['chief_editor'] } });
        const cancelled = i % 2 === 0;
        if (cancelled) runtime.aiAssistant.cancelJob(jobId);
        expect(await runtime.aiAssistant.waitForJob(jobId)).toMatchObject({ status: cancelled ? 'cancelled' : 'failed' });
      }
      expect(runtime.store.all('SELECT * FROM creation_doc_review_attempts')).toEqual([]);
      expect(runtime.store.listDocStates(creationId)).toEqual({});
      expect(runtime.store.setDocState(creationId, 'new-state.md', 'draft')).toMatchObject({ status: 'draft' });
      expect(runtime.store.saveDocReview(creationId, 'new-review.md', { annotations: [] })).toEqual({ annotations: [] });
    } finally { await runtime.close(); }
  });

  it('bounds pending attempts separately and reclaims expired slots without reusing tokens', () => {
    const { creation: { id } } = req('create_creation');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    try {
      const expired = store.beginDocReviewAttempt(id, 'expiring.md', { ttlMs: 1 });
      for (let i = 0; i < 499; i++) store.beginDocReviewAttempt(id, `pending-${i}.md`);
      expect(() => store.beginDocReviewAttempt(id, 'overflow.md')).toThrow(err('LIMIT_EXCEEDED'));
      clock.mockReturnValue(10_001);
      const fresh = store.beginDocReviewAttempt(id, 'expiring.md');
      expect(fresh.attemptToken).not.toBe(expired.attemptToken);
      expect(() => store.saveDocReview(id, 'expiring.md', {}, expired)).toThrow(err('STALE'));
      expect(store.saveDocReview(id, 'expiring.md', {}, fresh)).toEqual({});
      expect(store.all('SELECT * FROM creation_doc_review_attempts')).toHaveLength(499);
    } finally { clock.mockRestore(); }
  });

  it('replaces the pre-release attempts schema without losing committed reviews', () => {
    const { creation: { id } } = req('create_creation');
    const review = store.saveDocReview(id, 'review.md', { annotations: [] });
    store.db.exec(`DROP TABLE creation_doc_review_attempts;
      CREATE TABLE creation_doc_review_attempts (
        creation_id TEXT NOT NULL REFERENCES creations ON DELETE CASCADE,
        file_path TEXT NOT NULL, attempt_id INTEGER NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (creation_id, file_path));`);
    store.run('INSERT INTO creation_doc_review_attempts VALUES (?,?,?,?)', id, 'pending.md', 1, new Date().toISOString());
    const reopened = createCreationStore({ yeaftDir: dir });
    try {
      expect(reopened.getDocReview(id, 'review.md')).toEqual(review);
      expect(reopened.all('SELECT * FROM creation_doc_review_attempts')).toEqual([]);
      const attempt = reopened.beginDocReviewAttempt(id, 'pending.md');
      expect(reopened.saveDocReview(id, 'pending.md', review, attempt)).toEqual(review);
    } finally { reopened.close(); }
  });

  it('acknowledges bridge jobs without blocking, protects private events, and broadcasts only durable review changes', async () => {
    const sent = [];
    let runtime;
    let emitEvent;
    let finish;
    const call = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const bridge = createCreationBridge({ context: { CONFIG: { yeaftDir: dir, serverUrl: 'wss://reviews.example' }, agentId: 'agent:1' },
      send: message => sent.push(message), createService: options => {
        emitEvent = options.emitEvent;
        return runtime = createCreationService({ ...options, adapterFactory: () => ({ adapter: { call } }) });
      } });
    let sequence = 0;
    const request = async (op, payload, targetClientId = 'tab-a') => {
      const requestId = `req-${++sequence}`;
      await bridge.request({ type: 'creation_request', requestId, op, payload, targetClientId, ownerId: 'owner' });
      return sent.find(message => message.requestId === requestId);
    };
    try {
      const created = await request('create_creation', { category: 'article' });
      const creationId = created.data.creation.id;
      const before = sent.length;
      for (const type of ['inline_edit_delta', 'inline_edit_complete', 'review_lens_complete', 'review_complete']) {
        for (const _targetClientId of [undefined, '', 123, ' tab-a', 'tab-a\n', 'x'.repeat(129)]) emitEvent({ type, _targetClientId });
      }
      expect(sent).toHaveLength(before);
      const filePath = 'doc.md';
      const path = { creationId, filePath };
      const content = 'Line one\nLine two';
      expect(await request('review_document', { ...path, content }, 'bad id')).toMatchObject({ ok: false, errorCode: 'invalid_request' });
      const started = await request('review_document', { ...path, content, lensIds: ['chief_editor'], targetClientId: 'tab-b' });
      expect(started).toMatchObject({ ok: true, data: { status: 'running', category: 'article' } });
      const { jobId } = started.data;
      const done = runtime.aiAssistant.waitForJob(jobId);
      expect(runtime.hasActiveWork()).toBe(true);
      expect(await request('get_doc_states', path, 'tab-b')).toMatchObject({ ok: true, data: { states: {} } });
      expect(await request('cancel_ai_job', { jobId }, 'tab-b')).toMatchObject({ ok: false, errorCode: 'not_found' });
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
      finish({ text: JSON.stringify({ summary: 'Finding', annotations: [{ quote: 'Line two', severity: 'blocker' }] }) });
      const result = await done;
      const jobEvents = sent.filter(message => message.event?.jobId === jobId);
      expect(jobEvents.map(message => message.event.type)).toEqual(['review_lens_complete', 'review_complete']);
      expect(jobEvents.every(message => message.targetClientId === 'tab-a' && !Object.hasOwn(message.event, '_targetClientId'))).toBe(true);
      const durable = sent.filter(message => message.event?.type.startsWith('doc_'));
      expect(durable.map(message => message.event.type)).toEqual(['doc_review_updated', 'doc_state_updated']);
      expect(durable.every(message => message.ownerId === 'owner' && !Object.hasOwn(message, 'targetClientId'))).toBe(true);
      expect(await request('get_doc_review', path)).toMatchObject({ ok: true, data: { review: result } });
      expect(runtime.store.listDocStates(creationId)[filePath]).toMatchObject({ status: 'review', openReviewCount: 1 });
      await request('set_doc_state', { ...path, status: 'final' });
      const rerun = await request('review_document', { ...path, content, customPrompt: 'review one' });
      const rerunDone = runtime.aiAssistant.waitForJob(rerun.data.jobId);
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
      finish({ text: '{"summary":"fine","annotations":[]}' });
      expect(await rerunDone).toMatchObject({ status: 'completed' });
      expect(runtime.store.listDocStates(creationId)[filePath]).toMatchObject({ status: 'final', openReviewCount: 0 });
      expect(sent.filter(message => message.event?.type === 'doc_state_updated')).toHaveLength(2);
      expect(runtime.store.listRuns(creationId)).toHaveLength(0);
      const edit = await request('inline_edit', { ...path, selectedText: 'Line one', preset: 'polish' });
      const editDone = runtime.aiAssistant.waitForJob(edit.data.jobId);
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(3));
      expect(await request('cancel_client_ai_jobs', { targetClientId: 'tab-b' })).toMatchObject({ ok: true, data: { cancelledCount: 1 } });
      expect(await editDone).toMatchObject({ status: 'cancelled' });
    } finally { await bridge.close(); }
  });

  it('safely copies a local reference folder into workspace sources/, enforces idempotency/limits, and rolls back cleanly', async () => {
    const yeaftRoot = join(dir, 'yeaft-private');
    const externalWorkspace = join(dir, 'external-workspace');
    const externalRoot = join(dir, 'study-materials');
    mkdirSync(yeaftRoot, { recursive: true });
    mkdirSync(externalWorkspace, { recursive: true });
    mkdirSync(join(externalRoot, 'chapters'), { recursive: true });
    mkdirSync(join(externalRoot, '.git'), { recursive: true });
    mkdirSync(join(externalRoot, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(externalRoot, 'overview.md'), '# Overview\nCore notes');
    writeFileSync(join(externalRoot, 'chapters', 'ch1.md'), '# Chapter 1');
    writeFileSync(join(externalRoot, '.git', 'HEAD'), 'ref: refs/heads/main');
    writeFileSync(join(externalRoot, 'node_modules', 'pkg', 'index.js'), 'export default 1;');
    writeFileSync(join(externalRoot, '.DS_Store'), 'junk');
    symlinkSync(join(externalRoot, 'overview.md'), join(externalRoot, 'linked.md'));

    const service = createCreationService({ yeaftDir: yeaftRoot });
    try {
      const { creation } = service.request({
        op: 'create_creation',
        payload: { title: 'Study Workspace', rootDir: externalWorkspace, initializeFolder: true, autoPlan: false },
      });

      const res1 = service.request({
        op: 'import_source_folder',
        payload: { creationId: creation.id, sourceDir: externalRoot, importKey: 'attempt-1:dir:a' },
      });
      expect(res1.imported).toMatchObject({
        folderName: 'study-materials',
        destRelPath: 'sources/study-materials',
        copiedFiles: 2,
      });
      expect(res1.imported.skippedFiles).toBeGreaterThanOrEqual(4);
      expect(readFileSync(join(creation.rootDir, 'sources', 'study-materials', 'overview.md'), 'utf8')).toBe('# Overview\nCore notes');
      expect(readFileSync(join(creation.rootDir, 'sources', 'study-materials', 'chapters', 'ch1.md'), 'utf8')).toBe('# Chapter 1');
      expect(existsSync(join(creation.rootDir, 'sources', 'study-materials', '.git'))).toBe(false);
      expect(existsSync(join(creation.rootDir, 'sources', 'study-materials', 'node_modules'))).toBe(false);
      expect(existsSync(join(creation.rootDir, 'sources', 'study-materials', '.DS_Store'))).toBe(false);
      expect(existsSync(join(creation.rootDir, 'sources', 'study-materials', 'linked.md'))).toBe(false);
      // Original folder remains intact
      expect(readFileSync(join(externalRoot, 'overview.md'), 'utf8')).toBe('# Overview\nCore notes');

      // Replaying with the same importKey returns the cached result without duplicating
      const replay = service.request({
        op: 'import_source_folder',
        payload: { creationId: creation.id, sourceDir: externalRoot, importKey: 'attempt-1:dir:a' },
      });
      expect(replay.imported).toEqual(res1.imported);
      expect(existsSync(join(creation.rootDir, 'sources', 'study-materials-2'))).toBe(false);

      // Second import with a different importKey auto-deduplicates to study-materials-2
      const res2 = service.request({
        op: 'import_source_folder',
        payload: { creationId: creation.id, sourceDir: externalRoot, importKey: 'attempt-2:dir:a' },
      });
      expect(res2.imported).toMatchObject({
        folderName: 'study-materials-2',
        destRelPath: 'sources/study-materials-2',
        copiedFiles: 2,
      });

      // Oversized folder (> 500 files) with importKey fails with LIMIT_EXCEEDED, rolls back cleanly, and retires pending receipt
      const tooManyDir = join(dir, 'too-many-files');
      mkdirSync(tooManyDir, { recursive: true });
      for (let i = 0; i <= 500; i += 1) writeFileSync(join(tooManyDir, `f-${i}.txt`), 'x');
      expect(() => service.request({
        op: 'import_source_folder',
        payload: { creationId: creation.id, sourceDir: tooManyDir, importKey: 'attempt-fail:dir:big' },
      })).toThrow(/exceeds maximum file count/i);
      const sourcesEntries = readdirSync(join(creation.rootDir, 'sources'));
      expect(sourcesEntries.filter((n) => n.startsWith('.import-staging-') || n.startsWith('too-many-files'))).toEqual([]);
      expect(service.store.one('SELECT data FROM creation_source_folder_imports WHERE creation_id=? AND import_key=?', creation.id, 'attempt-fail:dir:big')).toBeUndefined();

      // Rejects stale expectedBindingRevision before touching the filesystem
      expect(() => service.request({
        op: 'import_source_folder',
        payload: { creationId: creation.id, sourceDir: externalRoot, expectedBindingRevision: 'stale-rev' },
      })).toThrow(/workspace binding changed/i);
      expect(() => service.request({
        op: 'update_creation',
        payload: { creationId: creation.id, patch: { mission: 'new', expectedBindingRevision: 'stale-rev' } },
      })).toThrow(/workspace binding changed/i);

      // When native sessions storage exists on disk, verifySessionExists uses native loadSessionMeta semantics:
      // valid session.json and legacy group.json with matching workDir succeed; deleted, missing-roster,
      // invalid-canonical-over-legacy, empty workDir, or mismatched workDir fail.
      mkdirSync(join(yeaftRoot, 'sessions', 'live-session'), { recursive: true });
      writeFileSync(join(yeaftRoot, 'sessions', 'live-session', 'session.json'), JSON.stringify({ id: 'live-session', roster: [], workDir: creation.rootDir }));
      mkdirSync(join(yeaftRoot, 'sessions', 'legacy-session'), { recursive: true });
      writeFileSync(join(yeaftRoot, 'sessions', 'legacy-session', 'group.json'), JSON.stringify({ id: 'legacy-session', roster: [], workDir: creation.rootDir }));
      mkdirSync(join(yeaftRoot, 'sessions', 'empty-workdir-session'), { recursive: true });
      writeFileSync(join(yeaftRoot, 'sessions', 'empty-workdir-session', 'session.json'), JSON.stringify({ id: 'empty-workdir-session', roster: [] }));
      mkdirSync(join(yeaftRoot, 'sessions', 'wrong-workdir-session'), { recursive: true });
      writeFileSync(join(yeaftRoot, 'sessions', 'wrong-workdir-session', 'session.json'), JSON.stringify({ id: 'wrong-workdir-session', roster: [], workDir: externalRoot }));
      mkdirSync(join(yeaftRoot, 'sessions', 'corrupt-session'), { recursive: true });
      writeFileSync(join(yeaftRoot, 'sessions', 'corrupt-session', 'session.json'), JSON.stringify({ id: 'corrupt-session' }));
      mkdirSync(join(yeaftRoot, 'sessions', 'bad-canonical-session'), { recursive: true });
      writeFileSync(join(yeaftRoot, 'sessions', 'bad-canonical-session', 'session.json'), '{broken');
      writeFileSync(join(yeaftRoot, 'sessions', 'bad-canonical-session', 'group.json'), JSON.stringify({ id: 'bad-canonical-session', roster: [], workDir: creation.rootDir }));
      expect(() => service.request({
        op: 'update_creation',
        payload: { creationId: creation.id, patch: { sessionId: 'deleted-session', verifySessionExists: true } },
      })).toThrow(/no longer exists/i);
      expect(() => service.request({
        op: 'update_creation',
        payload: { creationId: creation.id, patch: { sessionId: 'corrupt-session', verifySessionExists: true } },
      })).toThrow(/no longer exists/i);
      expect(() => service.request({
        op: 'update_creation',
        payload: { creationId: creation.id, patch: { sessionId: 'bad-canonical-session', verifySessionExists: true } },
      })).toThrow(/no longer exists/i);
      expect(() => service.request({
        op: 'update_creation',
        payload: { creationId: creation.id, patch: { sessionId: 'empty-workdir-session', verifySessionExists: true } },
      })).toThrow(/working directory does not match/i);
      expect(() => service.request({
        op: 'update_creation',
        payload: { creationId: creation.id, patch: { sessionId: 'wrong-workdir-session', verifySessionExists: true } },
      })).toThrow(/working directory does not match/i);
      const linked = service.request({
        op: 'update_creation',
        payload: { creationId: creation.id, patch: { sessionId: 'live-session', verifySessionExists: true } },
      });
      expect(linked.creation.sessionId).toBe('live-session');
      const linkedLegacy = service.request({
        op: 'update_creation',
        payload: { creationId: creation.id, patch: { sessionId: 'legacy-session', verifySessionExists: true } },
      });
      expect(linkedLegacy.creation.sessionId).toBe('legacy-session');

      // Reject private Agent storage, self, ancestor, already-inside-sources, non-existent, and file paths
      expect(() => service.request({ op: 'import_source_folder', payload: { creationId: creation.id, sourceDir: yeaftRoot } }))
        .toThrow(/private storage/i);
      expect(() => service.request({ op: 'import_source_folder', payload: { creationId: creation.id, sourceDir: creation.rootDir } }))
        .toThrow(/cannot be the workspace itself|ancestor/i);
      expect(() => service.request({ op: 'import_source_folder', payload: { creationId: creation.id, sourceDir: dirname(creation.rootDir) } }))
        .toThrow(/ancestor|private storage/i);
      expect(() => service.request({ op: 'import_source_folder', payload: { creationId: creation.id, sourceDir: join(creation.rootDir, 'sources', 'study-materials') } }))
        .toThrow(/already inside workspace sources/i);
      expect(() => service.request({ op: 'import_source_folder', payload: { creationId: creation.id, sourceDir: join(dir, 'does-not-exist') } }))
        .toThrow(/does not exist/i);
      expect(() => service.request({ op: 'import_source_folder', payload: { creationId: creation.id, sourceDir: join(externalRoot, 'overview.md') } }))
        .toThrow(/must be a directory/i);
    } finally {
      await service.close();
    }
  });
});

describe('Creation document versions (store, multi-model generation, and safe apply)', () => {
  it('stores manual snapshots per binding revision, archives across A->B->A rebind, enforces quotas, and marks running rows interrupted on restart', () => {
    const folderA = join(realpathSync(dir), 'v-folder-a');
    const folderB = join(realpathSync(dir), 'v-folder-b');
    mkdirSync(folderA);
    mkdirSync(folderB);

    const created = req('create_creation', { id: 'novel-v', title: 'Novel', rootDir: folderA });
    const revA1 = created.creation.workspaceBindingRevision;
    expect(typeof revA1).toBe('string');

    // Reject unsupported extension and invalid path
    expect(() => req('create_doc_version', {
      creationId: 'novel-v', expectedBindingRevision: revA1, filePath: 'cover.png', label: 'bad', content: 'x',
    })).toThrow(err('INVALID_REQUEST'));

    // Empty document and CRLF preserved verbatim
    const emptySnap = req('create_doc_version', {
      creationId: 'novel-v', expectedBindingRevision: revA1, filePath: 'ch1.md', versionId: 'ver-empty', label: 'Empty', content: '',
    });
    expect(emptySnap.version).toMatchObject({ id: 'ver-empty', byteLength: 0, wordCount: 0, status: 'ready', source: 'manual' });

    const crlfBody = '# Chapter 1\r\n\r\nHello world.\r\n';
    const snap1 = req('create_doc_version', {
      creationId: 'novel-v', expectedBindingRevision: revA1, filePath: 'ch1.md', versionId: 'ver-1', label: 'Draft 1', note: 'first cut', content: crlfBody,
    });
    expect(snap1.deduplicated).toBe(false);
    // Idempotent retry with same versionId + content succeeds without duplicating
    const retry = req('create_doc_version', {
      creationId: 'novel-v', expectedBindingRevision: revA1, filePath: 'ch1.md', versionId: 'ver-1', label: 'Draft 1', content: crlfBody,
    });
    expect(retry.deduplicated).toBe(true);
    // Same versionId with different content fails with CONFLICT
    expect(() => req('create_doc_version', {
      creationId: 'novel-v', expectedBindingRevision: revA1, filePath: 'ch1.md', versionId: 'ver-1', label: 'Draft 1', content: 'different',
    })).toThrow(err('CONFLICT'));

    const fetched = req('get_doc_version', { creationId: 'novel-v', expectedBindingRevision: revA1, filePath: 'ch1.md', versionId: 'ver-1' });
    expect(fetched.version.content).toBe(crlfBody);
    expect(fetched.archived).toBe(false);

    // Rebind A -> B -> A: old versions stay archived under revA1, never re-attached to revA2
    req('update_creation', { creationId: 'novel-v', patch: { rootDir: folderB } });
    const backToA = req('update_creation', { creationId: 'novel-v', patch: { rootDir: folderA } });
    const revA2 = backToA.creation.workspaceBindingRevision;
    expect(revA2).not.toBe(revA1);

    const currentList = req('list_doc_versions', { creationId: 'novel-v', expectedBindingRevision: revA2, filePath: 'ch1.md', scope: 'current' });
    expect(currentList.versions).toEqual([]);
    expect(currentList.archivedCount).toBe(2);

    const archivedList = req('list_doc_versions', { creationId: 'novel-v', expectedBindingRevision: revA2, scope: 'archived' });
    expect(archivedList.versions.map(v => v.id)).toEqual(expect.arrayContaining(['ver-1', 'ver-empty']));

    const archivedGet = req('get_doc_version', {
      creationId: 'novel-v', expectedBindingRevision: revA2, bindingRevision: revA1, filePath: 'ch1.md', versionId: 'ver-1',
    });
    expect(archivedGet.archived).toBe(true);
    expect(archivedGet.version.content).toBe(crlfBody);

    // Archived version can be explicitly deleted using its original bindingRevision
    expect(req('delete_doc_version', {
      creationId: 'novel-v', expectedBindingRevision: revA2, bindingRevision: revA1, filePath: 'ch1.md', versionId: 'ver-empty',
    }).deleted).toBe(true);

    // Simulate a running model row left behind across Agent restart -> marked interrupted on reopen
    store.docVersions.reserveModelBatch('novel-v', {
      expectedBindingRevision: revA2,
      filePath: 'ch1.md',
      batchId: 'batch-crash',
      requestDigest: createHash('sha256').update('crash').digest('hex'),
      candidates: [{ modelRef: 'openai/gpt-5', label: 'gpt-5', versionId: 'ver-running' }],
    });
    // Deleting a running version is rejected
    expect(() => req('delete_doc_version', {
      creationId: 'novel-v', expectedBindingRevision: revA2, filePath: 'ch1.md', versionId: 'ver-running',
    })).toThrow(err('BUSY'));

    const reopened = createCreationStore({ yeaftDir: dir });
    try {
      const afterRestart = reopened.docVersions.getDocVersion('novel-v', {
        expectedBindingRevision: revA2, filePath: 'ch1.md', versionId: 'ver-running',
      });
      expect(afterRestart.version.status).toBe('interrupted');
      expect(afterRestart.version.errorCode).toBe('interrupted');
    } finally {
      reopened.close();
    }

    // Enforce per-document 30-version quota without silently evicting existing versions
    for (let i = 0; i < 29; i += 1) {
      req('create_doc_version', {
        creationId: 'novel-v', expectedBindingRevision: revA2, filePath: 'ch1.md', label: `Snap ${i}`, content: `Body ${i}`,
      });
    }
    expect(() => req('create_doc_version', {
      creationId: 'novel-v', expectedBindingRevision: revA2, filePath: 'ch1.md', label: 'Overflow', content: 'Too many',
    })).toThrow(err('LIMIT_EXCEEDED'));
  });

  it('generates multi-model candidate versions in parallel with mixed outcomes, selection assembly, idempotent batchId replay, and cancellation', async () => {
    const folder = join(realpathSync(dir), 'gen-folder');
    mkdirSync(folder);
    const events = [];
    let releaseSlow;
    const slowGate = new Promise(resolve => { releaseSlow = resolve; });
    const fakeAdapter = {
      getModelPolicy: ref => ({
        id: ref.split('/').at(-1),
        protocol: 'openai-responses',
        maxOutput: 8192,
        effortOptions: ['medium', 'xhigh'],
      }),
      captureStream: async function* (params) {
        if (params.model === 'p/model-a') {
          yield { type: 'text_delta', text: 'Rewritten ' };
          yield { type: 'text_delta', text: 'by A' };
          yield { type: 'stop', stopReason: 'end_turn' };
          return;
        }
        if (params.model === 'p/model-b') {
          throw new Error('upstream 500');
        }
        if (params.model === 'p/model-c') {
          await slowGate;
          params.signal?.throwIfAborted?.();
          yield { type: 'text_delta', text: 'Slow C' };
          yield { type: 'stop', stopReason: 'end_turn' };
        }
      },
    };
    const customService = createCreationService({
      yeaftDir: join(dir, 'gen-agent'),
      emitEvent: ev => events.push(ev),
      adapterFactory: async () => ({
        adapter: fakeAdapter,
        model: 'p/model-a',
        config: {
          availableModels: [
            { id: 'model-a', ref: 'p/model-a', provider: 'p', label: 'Model A', protocol: 'openai-responses', effortOptions: ['medium', 'xhigh'], maxOutput: 8192 },
            { id: 'model-b', ref: 'p/model-b', provider: 'p', label: 'Model B', protocol: 'openai-responses', effortOptions: ['medium', 'xhigh'], maxOutput: 8192 },
            { id: 'model-c', ref: 'p/model-c', provider: 'p', label: 'Model C', protocol: 'openai-responses', effortOptions: ['medium', 'xhigh'], maxOutput: 8192 },
          ],
        },
        maxOutputFor: () => 8192,
      }),
    });
    try {
      const { creation } = customService.request({ op: 'create_creation', payload: { id: 'gen-book', title: 'Book', rootDir: folder } });
      const rev = creation.workspaceBindingRevision;

      // Reject unknown model and unsupported effort
      await expect(customService.request({
        op: 'generate_doc_versions',
        payload: {
          creationId: 'gen-book', expectedBindingRevision: rev, filePath: 'ch1.md',
          mode: 'rewrite_doc', baseContent: 'Base', models: [{ modelRef: 'p/unknown' }],
        },
      })).rejects.toThrow(err('INVALID_REQUEST'));
      await expect(customService.request({
        op: 'generate_doc_versions',
        payload: {
          creationId: 'gen-book', expectedBindingRevision: rev, filePath: 'ch1.md',
          mode: 'rewrite_doc', baseContent: 'Base', models: [{ modelRef: 'p/model-a', effort: 'ultra' }],
        },
      })).rejects.toThrow(err('INVALID_REQUEST'));

      // Launch 3 models in rewrite_selection mode
      const baseDoc = 'Intro.\n\nOld middle passage.\n\nOutro.';
      const selStart = baseDoc.indexOf('Old middle passage.');
      const selEnd = selStart + 'Old middle passage.'.length;
      const ack = await customService.request({
        op: 'generate_doc_versions',
        payload: {
          creationId: 'gen-book', expectedBindingRevision: rev, filePath: 'ch1.md',
          batchId: 'batch-1', mode: 'rewrite_selection', baseContent: baseDoc,
          selectionStart: selStart, selectionEnd: selEnd, prompt: 'Punchier',
          models: [{ modelRef: 'p/model-a', effort: 'medium' }, { modelRef: 'p/model-b' }, { modelRef: 'p/model-c' }],
        },
        meta: { targetClientId: 'client-1', isOriginActive: () => true },
      });
      expect(ack.versions).toHaveLength(3);

      // Idempotent replay with same batchId + digest returns existing rows without spawning new jobs
      const replay = await customService.request({
        op: 'generate_doc_versions',
        payload: {
          creationId: 'gen-book', expectedBindingRevision: rev, filePath: 'ch1.md',
          batchId: 'batch-1', mode: 'rewrite_selection', baseContent: baseDoc,
          selectionStart: selStart, selectionEnd: selEnd, prompt: 'Punchier',
          models: [{ modelRef: 'p/model-a', effort: 'medium' }, { modelRef: 'p/model-b' }, { modelRef: 'p/model-c' }],
        },
        meta: { targetClientId: 'client-1', isOriginActive: () => true },
      });
      expect(replay.deduplicated).toBe(true);
      expect(replay.versions.map(v => v.id)).toEqual(ack.versions.map(v => v.id));

      // Cancel slow model C before releasing gate
      const scopedCancel = { creationId: 'gen-book', expectedBindingRevision: rev, filePath: 'ch1.md', versionId: ack.versions[2].id };
      expect(() => customService.request({ op: 'cancel_ai_job', payload: { jobId: scopedCancel.versionId },
        meta: { targetClientId: 'client-1' } })).toThrow(err('NOT_FOUND'));
      expect(() => customService.request({ op: 'cancel_doc_version', payload: { ...scopedCancel, filePath: 'another.md' } })).toThrow(err('NOT_FOUND'));
      expect(customService.request({ op: 'cancel_doc_version', payload: scopedCancel })).toMatchObject({ cancelled: true });
      releaseSlow();
      await Promise.all(ack.versions.map(v => customService.aiAssistant.waitForJob(v.id)));

      const verA = customService.request({ op: 'get_doc_version', payload: { creationId: 'gen-book', expectedBindingRevision: rev, filePath: 'ch1.md', versionId: ack.versions[0].id } });
      const verB = customService.request({ op: 'get_doc_version', payload: { creationId: 'gen-book', expectedBindingRevision: rev, filePath: 'ch1.md', versionId: ack.versions[1].id } });
      const verC = customService.request({ op: 'get_doc_version', payload: { creationId: 'gen-book', expectedBindingRevision: rev, filePath: 'ch1.md', versionId: ack.versions[2].id } });

      expect(verA.version.status).toBe('ready');
      expect(verA.version.content).toBe('Intro.\n\nRewritten by A\n\nOutro.');
      expect(verB.version.status).toBe('failed');
      expect(verB.version.content).toBeNull();
      expect(verC.version.status).toBe('cancelled');
      expect(verC.version.content).toBeNull();
      expect(events.some(e => e.type === 'doc_version_delta' && e._targetClientId === 'client-1')).toBe(true);
      expect(events.some(e => e.type === 'doc_versions_changed' && e.versionId === ack.versions[0].id)).toBe(true);
    } finally {
      await customService.close();
    }
  });

  it('backs up both disk bytes and a different unsaved draft before applying a version, and never writes when backup quota fails', async () => {
    const folder = join(realpathSync(dir), 'apply-folder');
    mkdirSync(folder);
    let diskText = 'Original disk text';
    const writes = [];
    const fakeWriteDiskFile = vi.fn(async ({ content, expectedContentHash, beforePublish }) => {
      const diskHash = createHash('sha256').update(diskText).digest('hex');
      if (expectedContentHash !== diskHash) {
        throw Object.assign(new Error('File changed on disk'), { code: 'FILE_CONFLICT' });
      }
      await beforePublish?.({ disk: { content: diskText, contentHash: diskHash } });
      diskText = content;
      writes.push(content);
      return { filePath: join(folder, 'ch1.md'), mtimeMs: 200, size: Buffer.byteLength(content), contentHash: createHash('sha256').update(content).digest('hex') };
    });

    const customService = createCreationService({ yeaftDir: join(dir, 'apply-agent'), writeDiskFile: fakeWriteDiskFile });
    try {
      const { creation } = customService.request({ op: 'create_creation', payload: { id: 'apply-book', title: 'Book', rootDir: folder } });
      const rev = creation.workspaceBindingRevision;
      const candidate = customService.request({
        op: 'create_doc_version',
        payload: { creationId: 'apply-book', expectedBindingRevision: rev, filePath: 'ch1.md', versionId: 'cand-1', label: 'Model A', content: 'Candidate prose' },
      });
      expect(candidate.version.id).toBe('cand-1');

      // Conflict check: wrong hash rejects without writing or creating backups
      await expect(customService.request({
        op: 'apply_doc_version',
        payload: {
          creationId: 'apply-book', expectedBindingRevision: rev, filePath: 'ch1.md', versionId: 'cand-1',
          expectedContentHash: createHash('sha256').update('stale').digest('hex'),
          draftContent: 'Unsaved edits',
        },
      })).rejects.toThrow(err('FILE_CONFLICT'));
      expect(writes).toHaveLength(0);

      // Valid apply backs up both diskText and different draftContent, then replaces disk
      const doc = { creationId: 'apply-book', expectedBindingRevision: rev, filePath: 'ch1.md' };
      const record = { schema: 1, baseline: diskText, tasks: [], history: [], locks: [{ start: 0, end: 1, original: diskText[0], level: 'fixed' }] };
      customService.request({ op: 'set_writing_state', payload: { ...doc, revision: 0, state: record } });
      await expect(customService.request({ op: 'apply_doc_version', payload: { ...doc, versionId: 'cand-1',
        expectedContentHash: createHash('sha256').update(diskText).digest('hex') } })).rejects.toThrow(err('FILE_CONFLICT'));
      expect(writes).toHaveLength(0);
      customService.request({ op: 'set_writing_state', payload: { ...doc, revision: 1, state: { ...record, locks: [] } } });
      const applied = await customService.request({
        op: 'apply_doc_version',
        payload: {
          creationId: 'apply-book', expectedBindingRevision: rev, filePath: 'ch1.md', versionId: 'cand-1',
          expectedContentHash: createHash('sha256').update(diskText).digest('hex'),
          draftContent: 'Unsaved edits',
        },
      });
      expect(applied.applied).toBe(true);
      expect(applied.createdBackupIds).toHaveLength(2);
      expect(diskText).toBe('Candidate prose');
      const listed = customService.request({ op: 'list_doc_versions', payload: { creationId: 'apply-book', expectedBindingRevision: rev, filePath: 'ch1.md' } });
      expect(listed.versions.filter(v => v.source === 'auto-backup')).toHaveLength(2);

      // Quota failure during backup must reject apply before touching disk
      for (let i = 0; i < 27; i += 1) {
        customService.request({
          op: 'create_doc_version',
          payload: { creationId: 'apply-book', expectedBindingRevision: rev, filePath: 'ch1.md', label: `Fill ${i}`, content: `Fill body ${i}` },
        });
      }
      diskText = 'Brand new unbacked disk text';
      await expect(customService.request({
        op: 'apply_doc_version',
        payload: {
          creationId: 'apply-book', expectedBindingRevision: rev, filePath: 'ch1.md', versionId: 'cand-1',
          expectedContentHash: createHash('sha256').update(diskText).digest('hex'),
          draftContent: diskText,
        },
      })).rejects.toThrow(err('LIMIT_EXCEEDED'));
      expect(diskText).toBe('Brand new unbacked disk text');
    } finally {
      await customService.close();
    }
  });

  it('enforces required expectedBindingRevision, rejects binary control bytes, budgets candidates per-model rather than default model, preserves batch receipts after delete, and releases slot on partial launch failure', async () => {
    const folder = join(realpathSync(dir), 'policy-folder');
    mkdirSync(folder);
    const events = [];
    let capturedParams = null;
    const fakeAdapter = {
      getModelPolicy: ref => {
        if (ref === 'p/big-claude') {
          // Router policy intentionally omits contextWindow to verify catalog override is preserved.
          return { id: 'claude-3-7-sonnet', protocol: 'anthropic', maxOutput: 64000, effortOptions: ['medium', 'high'] };
        }
        return { id: 'tiny-default', protocol: 'openai-responses', maxOutput: 1024, effortOptions: ['medium'] };
      },
      captureStream: async function* (params) {
        capturedParams = params;
        yield { type: 'text_delta', text: 'Big model output' };
        yield { type: 'stop', stopReason: 'end_turn' };
      },
    };
    const customService = createCreationService({
      yeaftDir: join(dir, 'policy-agent'),
      emitEvent: ev => events.push(ev),
      adapterFactory: async () => ({
        adapter: fakeAdapter,
        model: 'p/tiny-default',
        config: {
          // Default model inferred a tiny 1024 output cap, but no explicit Agent ceiling was set.
          maxOutputTokens: 1024,
          explicitMaxOutputTokens: null,
          maxContextTokens: 8192,
          availableModels: [
            { id: 'tiny-default', ref: 'p/tiny-default', provider: 'p', label: 'Tiny', protocol: 'openai-responses', maxOutput: 1024, contextWindow: 8192 },
            { id: 'claude-3-7-sonnet', ref: 'p/big-claude', provider: 'p', label: 'Big Claude', protocol: 'anthropic', maxOutput: 64000, contextWindow: 200000, effortOptions: ['medium', 'high'] },
          ],
        },
        maxOutputFor: () => 1024,
      }),
    });
    try {
      const { creation } = customService.request({ op: 'create_creation', payload: { id: 'pol-book', title: 'Book', rootDir: folder } });
      const rev = creation.workspaceBindingRevision;

      // 1. Omitting expectedBindingRevision is rejected across all version RPCs.
      expect(() => customService.request({ op: 'list_doc_versions', payload: { creationId: 'pol-book', filePath: 'ch1.md' } })).toThrow(err('INVALID_REQUEST'));
      expect(() => customService.request({ op: 'create_doc_version', payload: { creationId: 'pol-book', filePath: 'ch1.md', label: 'NoRev', content: 'ok' } })).toThrow(err('INVALID_REQUEST'));
      expect(() => customService.request({ op: 'get_doc_version', payload: { creationId: 'pol-book', filePath: 'ch1.md', versionId: 'v1' } })).toThrow(err('INVALID_REQUEST'));
      expect(() => customService.request({ op: 'delete_doc_version', payload: { creationId: 'pol-book', filePath: 'ch1.md', versionId: 'v1' } })).toThrow(err('INVALID_REQUEST'));

      // 2. Binary control bytes (e.g. \x00 or \x07) are rejected at snapshot admission so an editable doc cannot become binary.
      expect(() => customService.request({
        op: 'create_doc_version',
        payload: { creationId: 'pol-book', expectedBindingRevision: rev, filePath: 'ch1.md', label: 'BadCtrl', content: 'hello\u0007world' },
      })).toThrow(err('FILE_IS_BINARY'));

      // 3. Large candidate with Anthropic manual thinking succeeds even when default model has 1024 output / 8192 context.
      const ack = await customService.request({
        op: 'generate_doc_versions',
        payload: {
          creationId: 'pol-book', expectedBindingRevision: rev, filePath: 'ch1.md',
          batchId: 'batch-budget', mode: 'rewrite_doc', baseContent: 'Paragraph '.repeat(900),
          prompt: 'Polish', locale: 'en', category: 'book',
          models: [{ modelRef: 'p/big-claude', effort: 'high' }],
        },
        meta: { targetClientId: 'c1', isOriginActive: () => true },
      });
      await customService.aiAssistant.waitForJob(ack.versions[0].id);
      const got = customService.request({ op: 'get_doc_version', payload: { creationId: 'pol-book', expectedBindingRevision: rev, filePath: 'ch1.md', versionId: ack.versions[0].id } });
      expect(got.version.status).toBe('ready');
      expect(capturedParams.maxTokens).toBeGreaterThanOrEqual(8192);

      // 4. Delete all candidate rows in batch-budget; replay with same batchId still detects replay/conflict (including locale/category changes).
      customService.request({ op: 'delete_doc_version', payload: { creationId: 'pol-book', expectedBindingRevision: rev, filePath: 'ch1.md', versionId: ack.versions[0].id } });
      const sameReplay = await customService.request({
        op: 'generate_doc_versions',
        payload: {
          creationId: 'pol-book', expectedBindingRevision: rev, filePath: 'ch1.md',
          batchId: 'batch-budget', mode: 'rewrite_doc', baseContent: 'Paragraph '.repeat(900),
          prompt: 'Polish', locale: 'en', category: 'book',
          models: [{ modelRef: 'p/big-claude', effort: 'high' }],
        },
      });
      expect(sameReplay.deduplicated).toBe(true);
      await expect(customService.request({
        op: 'generate_doc_versions',
        payload: {
          creationId: 'pol-book', expectedBindingRevision: rev, filePath: 'ch1.md',
          batchId: 'batch-budget', mode: 'rewrite_doc', baseContent: 'Paragraph '.repeat(900),
          prompt: 'Polish', locale: 'zh-CN', category: 'book',
          models: [{ modelRef: 'p/big-claude', effort: 'high' }],
        },
      })).rejects.toThrow(err('CONFLICT'));

      // 5. Partial launch failure on 2nd model releases slot and settles unlaunched row cleanly.
      const origLaunch = customService.aiAssistant.launchManagedJob;
      let callCount = 0;
      customService.aiAssistant.launchManagedJob = (...args) => {
        callCount += 1;
        if (callCount === 2) throw new Error('simulated launch error');
        return origLaunch(...args);
      };
      await expect(customService.request({
        op: 'generate_doc_versions',
        payload: {
          creationId: 'pol-book', expectedBindingRevision: rev, filePath: 'ch1.md',
          batchId: 'batch-fail-2nd', mode: 'rewrite_doc', baseContent: 'Short',
          models: [{ modelRef: 'p/tiny-default' }, { modelRef: 'p/big-claude' }],
        },
      })).rejects.toThrow('simulated launch error');
      customService.aiAssistant.launchManagedJob = origLaunch;
      // Wait for first cancelled sibling to settle; then verify another batch can launch (no leaked global slot or stuck running row).
      const afterFailList = customService.request({ op: 'list_doc_versions', payload: { creationId: 'pol-book', expectedBindingRevision: rev, filePath: 'ch1.md' } });
      for (const v of afterFailList.versions) {
        await customService.aiAssistant.waitForJob(v.id);
      }
      const afterSettle = customService.request({ op: 'list_doc_versions', payload: { creationId: 'pol-book', expectedBindingRevision: rev, filePath: 'ch1.md' } });
      expect(afterSettle.versions.every(v => v.status !== 'running')).toBe(true);
    } finally {
      await customService.close();
    }
  });

  it.runIf(process.platform === 'linux' && supportsCreationWorkbenchFiles())('real filesystem apply_doc_version atomically exchanges and preserves external atomic replacement, and retains a disk recovery copy when backup quota fails', async () => {
    const folder = join(realpathSync(dir), 'real-apply-folder');
    mkdirSync(folder);
    const targetFile = join(folder, 'ch1.md');
    writeFileSync(targetFile, 'Original on disk\n', 'utf8');
    const origHash = createHash('sha256').update('Original on disk\n', 'utf8').digest('hex');

    const { creation } = req('create_creation', { id: 'real-apply', title: 'Real', rootDir: folder });
    const rev = creation.workspaceBindingRevision;
    req('create_doc_version', {
      creationId: 'real-apply', expectedBindingRevision: rev, filePath: 'ch1.md',
      versionId: 'cand-real', label: 'Candidate', content: 'Candidate applied\n',
    });

    // Case 1: External editor performs an ATOMIC save (writes a new inode and renames
    // it over `ch1.md`) right before our RENAME_EXCHANGE fires. Because RENAME_EXCHANGE
    // swaps with the actual entry at `ch1.md`, the brand-new external inode is captured
    // and persisted into version history as a concurrent auto-backup.
    const realSpawn = (await vi.importActual('node:child_process')).spawn;
    let atomicReplaced = false;
    spawn.mockImplementation((cmd, args, opts) => {
      if (!atomicReplaced && Array.isArray(args) && args.some(a => typeof a === 'string' && a.includes('RENAME_EXCHANGE'))) {
        atomicReplaced = true;
        const extTmp = join(folder, '.ext-editor-tmp');
        writeFileSync(extTmp, 'External atomic replacement inode!\n', 'utf8');
        renameSync(extTmp, targetFile);
      }
      return realSpawn(cmd, args, opts);
    });

    try {
      const res = await req('apply_doc_version', {
        creationId: 'real-apply', expectedBindingRevision: rev, filePath: 'ch1.md',
        versionId: 'cand-real', applyId: 'apply-atomic-1', expectedContentHash: origHash, draftContent: 'Original on disk\n',
      });
      expect(res.applied).toBe(true);
      expect(res.applyId).toBe('apply-atomic-1');
      expect(readFileSync(targetFile, 'utf8')).toBe('Candidate applied\n');
      const listed = req('list_doc_versions', { creationId: 'real-apply', expectedBindingRevision: rev, filePath: 'ch1.md' });
      expect(listed.recentApplyIds).toContain('apply-atomic-1');
      const backupTexts = listed.versions
        .filter(v => v.source === 'auto-backup')
        .map(v => req('get_doc_version', { creationId: 'real-apply', expectedBindingRevision: rev, filePath: 'ch1.md', versionId: v.id }).version.content);
      expect(backupTexts).toContain('Original on disk\n');
      expect(backupTexts).toContain('External atomic replacement inode!\n');

      // Case 2: Concurrent external atomic replacement when version quota is already full
      // (30/30). Apply MUST NOT silently delete the displaced file or report clean success:
      // it fails with FILE_CONFLICT and keeps the displaced bytes as a sibling recovery file.
      const currentCount = req('list_doc_versions', { creationId: 'real-apply', expectedBindingRevision: rev, filePath: 'ch1.md', limit: 50 }).versions.length;
      for (let i = currentCount; i < 30; i += 1) {
        req('create_doc_version', {
          creationId: 'real-apply', expectedBindingRevision: rev, filePath: 'ch1.md',
          label: `QuotaFill ${i}`, content: `Quota filler body ${i}\n`,
        });
      }
      const currentHash = createHash('sha256').update('Candidate applied\n', 'utf8').digest('hex');
      let quotaRaceFired = false;
      spawn.mockImplementation((cmd, args, opts) => {
        if (!quotaRaceFired && Array.isArray(args) && args.some(a => typeof a === 'string' && a.includes('RENAME_EXCHANGE'))) {
          quotaRaceFired = true;
          const extTmp = join(folder, '.ext-editor-quota-tmp');
          writeFileSync(extTmp, 'Unbacked concurrent bytes must survive!\n', 'utf8');
          renameSync(extTmp, targetFile);
        }
        return realSpawn(cmd, args, opts);
      });
      await expect(req('apply_doc_version', {
        creationId: 'real-apply', expectedBindingRevision: rev, filePath: 'ch1.md',
        versionId: 'cand-real', expectedContentHash: currentHash, draftContent: 'Candidate applied\n',
      })).rejects.toThrow(err('FILE_CONFLICT'));
      const recoveryFiles = readdirSync(folder).filter(name => name.startsWith('ch1.md.concurrent-backup-'));
      expect(recoveryFiles.length).toBe(1);
      expect(readFileSync(join(folder, recoveryFiles[0]), 'utf8')).toBe('Unbacked concurrent bytes must survive!\n');

      // Case 3: An external writer holds an open write FD on the displaced inode across
      // RENAME_EXCHANGE and mutates an already-read block during backup reading. Because
      // F_SETLEASE detects the open writer (and stability check catches the mutation),
      // apply MUST reject with FILE_CONFLICT and preserve a named sibling recovery file
      // rather than unlinking the displaced inode after a torn backup.
      const openWriterFolder = join(realpathSync(dir), 'open-writer-folder');
      mkdirSync(openWriterFolder);
      const owTarget = join(openWriterFolder, 'ch1.md');
      const initialBig = `${'A'.repeat(65 * 1024)}\n`;
      writeFileSync(owTarget, initialBig, 'utf8');
      const owHash = createHash('sha256').update(initialBig, 'utf8').digest('hex');
      const { creation: owCreation } = req('create_creation', { id: 'real-ow', title: 'OW', rootDir: openWriterFolder });
      const owRev = owCreation.workspaceBindingRevision;
      req('create_doc_version', {
        creationId: 'real-ow', expectedBindingRevision: owRev, filePath: 'ch1.md',
        versionId: 'cand-ow', label: 'Candidate OW', content: 'Candidate OW applied\n',
      });
      // External process opens ch1.md read-write BEFORE exchange and keeps the FD open.
      const extWriterHandle = await (await vi.importActual('node:fs/promises')).open(owTarget, constants.O_RDWR);
      let owLeaseCalls = 0;
      spawn.mockImplementation((cmd, args, opts) => {
        if (Array.isArray(args) && args.some(a => typeof a === 'string' && a.includes('F_SETLEASE'))) {
          owLeaseCalls += 1;
          // 1st F_SETLEASE is preflight on `temp`; 2nd is on the displaced inode AFTER exchange.
          if (owLeaseCalls === 2) {
            void extWriterHandle.write(Buffer.from('LIVE-INPLACE-EDIT'), 0, 17, 0).catch(() => {});
          }
        }
        return realSpawn(cmd, args, opts);
      });
      try {
        await expect(req('apply_doc_version', {
          creationId: 'real-ow', expectedBindingRevision: owRev, filePath: 'ch1.md',
          versionId: 'cand-ow', expectedContentHash: owHash, draftContent: initialBig,
        })).rejects.toThrow(err('FILE_CONFLICT'));
        // Finish writing through the open FD; the preserved recovery file points to that exact inode!
        await extWriterHandle.write(Buffer.from('FINAL-INPLACE-BYTES'), 0, 19, 0);
        const owRecoveries = readdirSync(openWriterFolder).filter(name => name.startsWith('ch1.md.concurrent-backup-'));
        expect(owRecoveries.length).toBe(1);
        expect(readFileSync(join(openWriterFolder, owRecoveries[0]), 'utf8').startsWith('FINAL-INPLACE-BYTES')).toBe(true);
      } finally {
        await extWriterHandle.close().catch(() => {});
      }

      // Case 4: Unsupported filesystem (renameat2 exits 2 with UNSUPPORTED:) surfaces UNSUPPORTED, not FILE_CONFLICT.
      const unsupFolder = join(realpathSync(dir), 'unsup-folder');
      mkdirSync(unsupFolder);
      const unsupTarget = join(unsupFolder, 'ch1.md');
      writeFileSync(unsupTarget, 'Original unsup\n', 'utf8');
      const unsupHash = createHash('sha256').update('Original unsup\n', 'utf8').digest('hex');
      const { creation: unsupCreation } = req('create_creation', { id: 'real-unsup', title: 'Unsup', rootDir: unsupFolder });
      const unsupRev = unsupCreation.workspaceBindingRevision;
      req('create_doc_version', {
        creationId: 'real-unsup', expectedBindingRevision: unsupRev, filePath: 'ch1.md',
        versionId: 'cand-unsup', label: 'Candidate Unsup', content: 'Candidate unsup\n',
      });
      spawn.mockImplementation((cmd, args, opts) => {
        if (Array.isArray(args) && args.some(a => typeof a === 'string' && a.includes('RENAME_EXCHANGE'))) {
          return realSpawn('/usr/bin/python3', ['-c', 'import sys; sys.stderr.write("UNSUPPORTED:EOPNOTSUPP\\n"); sys.exit(2)'], opts);
        }
        return realSpawn(cmd, args, opts);
      });
      await expect(req('apply_doc_version', {
        creationId: 'real-unsup', expectedBindingRevision: unsupRev, filePath: 'ch1.md',
        versionId: 'cand-unsup', expectedContentHash: unsupHash, draftContent: 'Original unsup\n',
      })).rejects.toThrow(err('UNSUPPORTED'));
      expect(readFileSync(unsupTarget, 'utf8')).toBe('Original unsup\n');

      // Case 5: Host supports RENAME_EXCHANGE, but F_SETLEASE returns EOPNOTSUPP.
      // Preflight MUST fail with UNSUPPORTED BEFORE touching the live file on disk.
      const leaseUnsupFolder = join(realpathSync(dir), 'lease-unsup-folder');
      mkdirSync(leaseUnsupFolder);
      const luTarget = join(leaseUnsupFolder, 'ch1.md');
      writeFileSync(luTarget, 'Original lease-unsup\n', 'utf8');
      const luHash = createHash('sha256').update('Original lease-unsup\n', 'utf8').digest('hex');
      const { creation: luCreation } = req('create_creation', { id: 'real-lu', title: 'LU', rootDir: leaseUnsupFolder });
      const luRev = luCreation.workspaceBindingRevision;
      req('create_doc_version', {
        creationId: 'real-lu', expectedBindingRevision: luRev, filePath: 'ch1.md',
        versionId: 'cand-lu', label: 'Candidate LU', content: 'Candidate lease-unsup\n',
      });
      spawn.mockImplementation((cmd, args, opts) => {
        if (Array.isArray(args) && args.some(a => typeof a === 'string' && a.includes('F_SETLEASE'))) {
          return realSpawn('/usr/bin/python3', ['-c', 'import sys; sys.stdout.write("UNSUPPORTED:95:EOPNOTSUPP\\n"); sys.stdout.flush(); sys.exit(1)'], opts);
        }
        return realSpawn(cmd, args, opts);
      });
      await expect(req('apply_doc_version', {
        creationId: 'real-lu', expectedBindingRevision: luRev, filePath: 'ch1.md',
        versionId: 'cand-lu', expectedContentHash: luHash, draftContent: 'Original lease-unsup\n',
      })).rejects.toThrow(err('UNSUPPORTED'));
      expect(readFileSync(luTarget, 'utf8')).toBe('Original lease-unsup\n');

      // Case 6: Writer opens the displaced slot AFTER the helper has ALREADY chosen the
      // clean branch (synchronized via SYNC_BEFORE_SLOT_UNLINK) and BEFORE `os.unlink(slot)`.
      // Because the guarded-unlink protocol keeps `nlink >= 1` via `guard` and re-checks the
      // lease AFTER `slot` is unlinked, the late writer's open() breaks the lease, `guard`
      // promotes the EXACT SAME INODE via RENAME_NOREPLACE, and writes AFTER apply returns
      // land cleanly in the durably-named recovery file.
      const sneakyFolder = join(realpathSync(dir), 'sneaky-writer-folder');
      mkdirSync(sneakyFolder);
      const swTarget = join(sneakyFolder, 'ch1.md');
      writeFileSync(swTarget, 'Original sneaky\n', 'utf8');
      const swHash = createHash('sha256').update('Original sneaky\n', 'utf8').digest('hex');
      const { creation: swCreation } = req('create_creation', { id: 'real-sw', title: 'SW', rootDir: sneakyFolder });
      const swRev = swCreation.workspaceBindingRevision;
      req('create_doc_version', {
        creationId: 'real-sw', expectedBindingRevision: swRev, filePath: 'ch1.md',
        versionId: 'cand-sw', label: 'Candidate SW', content: 'Candidate sneaky\n',
      });
      const actualFs = await vi.importActual('node:fs/promises');
      let lateWriterOpenPromise = null;
      let leaseSpawnCount = 0;
      spawn.mockImplementation((cmd, args, opts) => {
        const child = realSpawn(cmd, args, opts);
        if (Array.isArray(args) && args.some(a => typeof a === 'string' && a.includes('F_SETLEASE'))) {
          leaseSpawnCount += 1;
          if (leaseSpawnCount === 2) {
            const origWrite = child.stdin.write.bind(child.stdin);
            let injectedSync = false;
            child.stdin.write = (chunk, ...rest) => {
              const s = String(chunk);
              if (!injectedSync && s.startsWith('UNLINK_IF_INTACT\t')) {
                injectedSync = true;
                // Ask helper to pause right AFTER choosing clean branch & linking guard,
                // and right BEFORE `os.unlink(slot_name)`.
                return origWrite(`${s.trimEnd()}\tSYNC_BEFORE_SLOT_UNLINK\n`, ...rest);
              }
              return origWrite(chunk, ...rest);
            };
            let pausedOnce = false;
            const origOn = child.stdout.on.bind(child.stdout);
            child.stdout.on = (ev, listener) => {
              if (ev === 'data') {
                return origOn(ev, data => {
                  const txt = String(data);
                  if (!pausedOnce && txt.includes('READY_TO_UNLINK_SLOT')) {
                    pausedOnce = true;
                    const stageDir = readdirSync(sneakyFolder).find(n => n.startsWith('.creation-stage-'));
                    const slotFile = stageDir ? readdirSync(join(sneakyFolder, stageDir)).find(n => n.startsWith('slot-')) : null;
                    if (stageDir && slotFile) {
                      // Open writer AFTER clean branch was chosen and BEFORE os.unlink(slot)!
                      lateWriterOpenPromise = actualFs.open(join(sneakyFolder, stageDir, slotFile), constants.O_RDWR);
                    }
                    setTimeout(() => origWrite('CONTINUE\n'), 30);
                    const remainder = txt.replace(/READY_TO_UNLINK_SLOT\r?\n/, '');
                    if (remainder) listener(remainder);
                    return;
                  }
                  listener(data);
                });
              }
              return origOn(ev, listener);
            };
          }
        }
        return child;
      });
      await expect(req('apply_doc_version', {
        creationId: 'real-sw', expectedBindingRevision: swRev, filePath: 'ch1.md',
        versionId: 'cand-sw', expectedContentHash: swHash, draftContent: 'Original sneaky\n',
      })).rejects.toThrow(err('FILE_CONFLICT'));
      // Now finish writing through the writer FD AFTER apply/recovery already returned!
      expect(lateWriterOpenPromise).toBeTruthy();
      const lateWriterHandle = await lateWriterOpenPromise;
      try {
        await lateWriterHandle.write(Buffer.from('LATE-WRITER-AFTER-RECOVERY!\n'), 0, 28, 0);
      } finally {
        await lateWriterHandle.close();
      }
      const swRecoveries = readdirSync(sneakyFolder).filter(name => name.startsWith('ch1.md.concurrent-backup-'));
      expect(swRecoveries.length).toBe(1);
      expect(readFileSync(join(sneakyFolder, swRecoveries[0]), 'utf8')).toBe('LATE-WRITER-AFTER-RECOVERY!\n');
      // Exact backup set: only the pre-apply disk backup (no torn/extra backup version).
      const swListed = req('list_doc_versions', { creationId: 'real-sw', expectedBindingRevision: swRev, filePath: 'ch1.md' });
      const swBackups = swListed.versions
        .filter(v => v.source === 'auto-backup')
        .map(v => req('get_doc_version', { creationId: 'real-sw', expectedBindingRevision: swRev, filePath: 'ch1.md', versionId: v.id }).version.content);
      expect(swBackups).toEqual(['Original sneaky\n']);

      // Case 7: Post-exchange EACCES when opening the displaced inode must RETAIN the exact
      // displaced inode on disk (promoted via RENAME_NOREPLACE) instead of unlinking it in finally.
      const eaccesFolder = join(realpathSync(dir), 'eacces-displaced-folder');
      mkdirSync(eaccesFolder);
      const eaTarget = join(eaccesFolder, 'ch1.md');
      writeFileSync(eaTarget, 'Original ea\n', 'utf8');
      const eaHash = createHash('sha256').update('Original ea\n', 'utf8').digest('hex');
      const { creation: eaCreation } = req('create_creation', { id: 'real-ea', title: 'EA', rootDir: eaccesFolder });
      const eaRev = eaCreation.workspaceBindingRevision;
      req('create_doc_version', {
        creationId: 'real-ea', expectedBindingRevision: eaRev, filePath: 'ch1.md',
        versionId: 'cand-ea', label: 'Candidate EA', content: 'Candidate ea\n',
      });
      let eaReplacedIno = null;
      let eaExchanged = false;
      spawn.mockImplementation((cmd, args, opts) => {
        if (!eaExchanged && Array.isArray(args) && args.some(a => typeof a === 'string' && a.includes('RENAME_EXCHANGE'))) {
          eaExchanged = true;
          const extTmp = join(eaccesFolder, '.ext-eacces-tmp');
          writeFileSync(extTmp, 'Unreadable replaced inode bytes!\n', 'utf8');
          eaReplacedIno = statSync(extTmp, { bigint: true }).ino;
          renameSync(extTmp, eaTarget);
        }
        return realSpawn(cmd, args, opts);
      });
      // Simulate EACCES on opening the displaced `.creation-save-*` entry post-exchange.
      let injectedEacces = false;
      open.mockImplementation(async (p, flags, ...rest) => {
        if (eaExchanged && !injectedEacces && String(p).includes('/slot-')) {
          injectedEacces = true;
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return actualFs.open(p, flags, ...rest);
      });
      try {
        await expect(req('apply_doc_version', {
          creationId: 'real-ea', expectedBindingRevision: eaRev, filePath: 'ch1.md',
          versionId: 'cand-ea', expectedContentHash: eaHash, draftContent: 'Original ea\n',
        })).rejects.toThrow(err('FILE_CONFLICT'));
        const eaRecoveries = readdirSync(eaccesFolder).filter(name => name.startsWith('ch1.md.concurrent-backup-'));
        expect(eaRecoveries.length).toBe(1);
        const recoveredStat = statSync(join(eaccesFolder, eaRecoveries[0]), { bigint: true });
        expect(recoveredStat.ino).toBe(eaReplacedIno);
        expect(readFileSync(join(eaccesFolder, eaRecoveries[0]), 'utf8')).toBe('Unreadable replaced inode bytes!\n');
      } finally {
        open.mockImplementation(actualFs.open);
      }

      // Case 8: Helper closing stdin immediately after reporting terminal status must never
      // emit an uncaught EPIPE error on the parent process.
      const { acquireReadLease } = await import('../../../../agent/workbench/work-item-path.js');
      const pipeTestFile = join(eaccesFolder, 'pipe-test.md');
      writeFileSync(pipeTestFile, 'pipe', 'utf8');
      const pipeHandle = await actualFs.open(pipeTestFile, constants.O_RDONLY);
      spawn.mockImplementation((cmd, args, opts) => (
        realSpawn('/usr/bin/python3', ['-c', 'import sys; sys.stdout.write("CONTENDED:11:EAGAIN\\n"); sys.stdout.flush(); sys.stdin.close(); sys.exit(1)'], opts)
      ));
      try {
        const res = await acquireReadLease(pipeHandle);
        expect(res).toMatchObject({ status: 'contended' });
      } finally {
        await pipeHandle.close();
      }

      // Case 9: Leaf swap after lease acquisition — if an external actor replaces the staged
      // `slot-*` entry with a brand-new inode after the lease on the old inode is acquired,
      // the helper MUST verify dev+ino, refuse to unlink the replacement, and preserve the
      // replacement inode intact as a recovery file.
      const swapFolder = join(realpathSync(dir), 'leaf-swap-folder');
      mkdirSync(swapFolder);
      const leafTarget = join(swapFolder, 'ch1.md');
      writeFileSync(leafTarget, 'Original leaf\n', 'utf8');
      const leafHash = createHash('sha256').update('Original leaf\n', 'utf8').digest('hex');
      const { creation: leafCreation } = req('create_creation', { id: 'real-leaf', title: 'Leaf', rootDir: swapFolder });
      const leafRev = leafCreation.workspaceBindingRevision;
      req('create_doc_version', {
        creationId: 'real-leaf', expectedBindingRevision: leafRev, filePath: 'ch1.md',
        versionId: 'cand-leaf', label: 'Candidate Leaf', content: 'Candidate leaf\n',
      });
      let swappedIno = null;
      let swapLeaseCount = 0;
      spawn.mockImplementation((cmd, args, opts) => {
        const child = realSpawn(cmd, args, opts);
        if (Array.isArray(args) && args.some(a => typeof a === 'string' && a.includes('F_SETLEASE'))) {
          swapLeaseCount += 1;
          if (swapLeaseCount === 2) {
            const origWrite = child.stdin.write.bind(child.stdin);
            let swappedOnce = false;
            child.stdin.write = (chunk, ...rest) => {
              if (!swappedOnce && String(chunk).startsWith('UNLINK_IF_INTACT\t')) {
                swappedOnce = true;
                const stageDir = readdirSync(swapFolder).find(n => n.startsWith('.creation-stage-'));
                const slotFile = stageDir ? readdirSync(join(swapFolder, stageDir)).find(n => n.startsWith('slot-')) : null;
                if (stageDir && slotFile) {
                  const replacementTmp = join(swapFolder, '.swap-replacement');
                  writeFileSync(replacementTmp, 'Replacement leaf inode must NEVER be unlinked!\n', 'utf8');
                  swappedIno = statSync(replacementTmp, { bigint: true }).ino;
                  renameSync(replacementTmp, join(swapFolder, stageDir, slotFile));
                }
              }
              return origWrite(chunk, ...rest);
            };
          }
        }
        return child;
      });
      await expect(req('apply_doc_version', {
        creationId: 'real-leaf', expectedBindingRevision: leafRev, filePath: 'ch1.md',
        versionId: 'cand-leaf', expectedContentHash: leafHash, draftContent: 'Original leaf\n',
      })).rejects.toThrow(err('FILE_CONFLICT'));
      const leafRecoveries = readdirSync(swapFolder).filter(name => name.startsWith('ch1.md.concurrent-backup-'));
      expect(leafRecoveries.length).toBe(1);
      expect(statSync(join(swapFolder, leafRecoveries[0]), { bigint: true }).ino).toBe(swappedIno);
      expect(readFileSync(join(swapFolder, leafRecoveries[0]), 'utf8')).toBe('Replacement leaf inode must NEVER be unlinked!\n');
    } finally {
      spawn.mockImplementation(realSpawn);
    }
  });

  it('retries and continues from the immutable original selection and reference bytes after restart', async () => {
    const folder = join(realpathSync(dir), 'immutable-refs');
    mkdirSync(folder);
    const refPath = join(folder, 'brief.txt');
    writeFileSync(refPath, 'ORIGINAL PROJECT BRIEF');
    const calls = [];
    const retryGate = Promise.withResolvers();
    const adapter = {
      getModelPolicy: () => ({ id: 'm', protocol: 'openai-responses', maxOutput: 16_384 }),
      async *captureStream(params) {
        calls.push(params);
        if (calls.length === 1) throw new Error('failed before any text');
        if (calls.length === 2) {
          await retryGate.promise;
          yield { type: 'text_delta', text: 'Partial passage.' };
          throw new Error('failed after text');
        }
        yield { type: 'text_delta', text: 'Partial passage. New ending.' };
        yield { type: 'stop', stopReason: 'end_turn' };
      },
    };
    const open = () => createCreationService({
      yeaftDir: join(dir, 'agent-immutable-refs'),
      adapterFactory: async () => ({ adapter, config: { availableModels: [{ id: 'm', ref: 'p/m' }] } }),
    });
    let customService = open();
    try {
      const { creation } = customService.request({ op: 'create_creation', payload: { id: 'immutable', title: 'Snapshot', rootDir: folder } });
      const scope = { creationId: 'immutable', expectedBindingRevision: creation.workspaceBindingRevision, filePath: 'chapter.md' };
      const req = (op, attrs = {}) => customService.request({ op, payload: { ...scope, ...attrs } });
      const get = versionId => req('get_doc_version', { versionId }).version;
      const wait = ({ versions }) => customService.aiAssistant.waitForJob(versions[0].id);
      const initial = await req('generate_doc_versions', {
        mode: 'rewrite_selection', baseContent: 'Before. Original selection. After.', selectionText: 'Original selection.',
        referenceFiles: ['brief.txt'], referenceAttachments: [{ name: 'voice.txt', content: 'ORIGINAL ATTACHMENT' }], models: [{ modelRef: 'p/m' }],
      });
      await wait(initial);
      const originalId = initial.versions[0].id;
      expect(get(originalId)).toMatchObject({ status: 'failed', content: null });
      expect(JSON.stringify(get(originalId))).not.toContain('ORIGINAL ATTACHMENT');
      writeFileSync(refPath, 'REPLACEMENT BRIEF');
      await customService.close();
      customService = open();

      const [retry, replay, coalesced] = await Promise.all(['retry-batch', 'retry-batch', 'second-click'].map(batchId =>
        req('continue_doc_version', { versionId: originalId, batchId })));
      expect(retry.batchId).toBe('retry-batch');
      for (const duplicate of [replay, coalesced]) {
        expect(duplicate).toMatchObject({ batchId: retry.batchId, deduplicated: true, versions: [{ id: retry.versions[0].id }] });
      }
      retryGate.resolve();
      await wait(retry);
      const retryId = retry.versions[0].id;
      expect(await req('continue_doc_version', { versionId: originalId, batchId: 'second-click' }))
        .toMatchObject({ batchId: retry.batchId, deduplicated: true, versions: [{ id: retryId }] });
      expect(calls).toHaveLength(2);
      expect(calls[1].messages).toEqual(calls[0].messages);
      expect(calls[1].messages[0].content).toContain('ORIGINAL PROJECT BRIEF');
      expect(calls[1].messages[0].content).toContain('ORIGINAL ATTACHMENT');
      expect(get(retryId)).toMatchObject({ status: 'ready', incomplete: true, incompleteReason: 'stream_interrupted',
        content: 'Before. Partial passage. After.', candidateFragment: 'Partial passage.' });

      // Removing the original result must not remove input still referenced by its children.
      req('delete_doc_version', { versionId: originalId });
      const continued = await req('continue_doc_version', { versionId: retryId, batchId: 'continue-batch' });
      await wait(continued);
      expect(calls).toHaveLength(3);
      expect(calls[2].messages[0]).toEqual(calls[0].messages[0]);
      expect(calls[2].messages[1]).toEqual({ role: 'assistant', content: 'Partial passage.' });
      expect(get(continued.versions[0].id)).toMatchObject({ status: 'ready', content: 'Before. Partial passage. New ending. After.' });
    } finally {
      retryGate.resolve();
      await customService.close();
    }
  });

  it.each(['provider failure', 'user cancel', 'initial user cancel', 'grant revocation'])('settles buffered continuation text on %s', async (outcome) => {
    const folder = join(realpathSync(dir), 'checkpoint');
    mkdirSync(folder);
    const waiting = Promise.withResolvers();
    const providerGate = Promise.withResolvers();
    let grantActive = true;
    let providerRounds = 0;
    const adapter = {
      getModelPolicy: () => ({ id: 'm', protocol: 'openai-responses', maxOutput: 16_384 }),
      async *captureStream() {
        if (++providerRounds === 1 && outcome !== 'initial user cancel') {
          yield { type: 'text_delta', text: 'First sentence.' };
          yield { type: 'stop', stopReason: 'max_tokens' };
          return;
        }
        yield { type: 'text_delta', text: 'First sentence. New prose.' };
        waiting.resolve();
        await providerGate.promise;
        throw new Error('provider dropped the stream');
      },
    };
    const customService = createCreationService({
      yeaftDir: join(dir, 'agent-checkpoint'),
      adapterFactory: async () => ({ adapter, config: { availableModels: [{ id: 'm', ref: 'p/m' }] } }),
    });
    try {
      const { creation } = customService.request({ op: 'create_creation', payload: { id: 'checkpoint', title: 'Checkpoint', rootDir: folder } });
      const scope = { creationId: 'checkpoint', expectedBindingRevision: creation.workspaceBindingRevision, filePath: 'chapter.md' };
      const meta = { targetClientId: 'checkpoint-tab', grantId: 'checkpoint-grant', isGrantActive: () => grantActive };
      const batch = await customService.request({ op: 'generate_doc_versions', payload: { ...scope, baseContent: 'Original', models: [{ modelRef: 'p/m' }] }, meta });
      const versionId = batch.versions[0].id;
      await waiting.promise;
      if (outcome === 'grant revocation') {
        grantActive = false;
        expect(customService.aiAssistant.cancelClientJobs(null, { grantId: meta.grantId }).cancelledCount).toBe(1);
      } else if (outcome.endsWith('user cancel')) {
        expect(customService.aiAssistant.cancelJob(versionId, meta).cancelled).toBe(true);
      }
      providerGate.resolve();
      await customService.aiAssistant.waitForJob(versionId);
      const { version } = customService.request({ op: 'get_doc_version', payload: { ...scope, versionId } });
      if (outcome === 'grant revocation') {
        expect(version).toMatchObject({ status: 'cancelled', content: null });
      } else {
        expect(version).toMatchObject({ status: 'ready', incomplete: true, content: 'First sentence. New prose.',
          incompleteReason: outcome.endsWith('user cancel') ? 'cancelled' : 'continuation_failed' });
      }
    } finally {
      providerGate.resolve();
      await customService.close();
    }
  });

  it('dedupes exact and whitespace-boundary suffix/prefix overlap on continuation', () => {
    const prev = 'Rain hammered against the stone window. She reached for the brass lamp.';
    expect(dedupeContinuationOverlap(prev, 'the brass lamp. Outside, thunder rolled.')).toEqual({
      deduped: ' Outside, thunder rolled.',
      strippedChars: 'the brass lamp.'.length,
    });
    expect(dedupeContinuationOverlap(prev, '\n\nShe reached for the brass lamp.\nThe wick caught.')).toEqual({
      deduped: '\nThe wick caught.',
      strippedChars: '\n\nShe reached for the brass lamp.'.length,
    });
    expect(dedupeContinuationOverlap(prev, 'Completely fresh paragraph.')).toEqual({
      deduped: 'Completely fresh paragraph.',
      strippedChars: 0,
    });
  });

  it('survives >60s high-effort reasoning without premature timeout, passes real maxOutput > 8192, and auto-continues truncated output without duplicating text', async () => {
    vi.useFakeTimers();
    const folder = join(realpathSync(dir), 'novel-long');
    mkdirSync(folder);
    const events = [];
    const seenParams = [];
    let geminiRounds = 0;

    const fakeAdapter = {
      getModelPolicy: ref => ({
        id: ref.split('/').at(-1),
        protocol: 'openai-responses',
        maxOutput: 32_768,
        contextWindow: 200_000,
        effortOptions: ['medium', 'high', 'max'],
      }),
      captureStream: async function* (params) {
        seenParams.push({
          model: params.model,
          effort: params.effort,
          effortSource: params.effortSource,
          maxTokens: params.maxTokens,
          msgCount: params.messages.length,
        });
        if (params.model === 'copilot/deepseek-flash') {
          if (!params.messages[0].content.includes('exhausted its token limit during reasoning')) {
            yield { type: 'thinking_delta', text: 'pondering chapter arc...' };
            await new Promise(resolve => setTimeout(resolve, 90_000));
            params.signal?.throwIfAborted?.();
            yield { type: 'stop', stopReason: 'max_tokens' };
            return;
          }
          yield { type: 'text_delta', text: 'DeepSeek finished cleanly after 90 seconds of reasoning.' };
          yield { type: 'stop', stopReason: 'end_turn' };
          return;
        }
        if (params.model === 'copilot/gpt-6.2-astra') {
          if (params.messages.length === 1) {
            yield { type: 'text_delta', text: 'First half of chapter. The wind howled across the ridge.' };
            yield { type: 'stop', stopReason: 'max_tokens' };
            return;
          }
          yield { type: 'text_delta', text: 'The wind howled across the ridge. Dawn finally broke over the valley.' };
          yield { type: 'stop', stopReason: 'end_turn' };
          return;
        }
        if (params.model === 'copilot/gemini-4-carbon') {
          geminiRounds += 1;
          yield { type: 'text_delta', text: geminiRounds === 1 ? 'Gemini part 1.' : ` Gemini part ${geminiRounds}.` };
          yield { type: 'stop', stopReason: 'max_tokens' };
        }
      },
    };

    const customService = createCreationService({
      yeaftDir: join(dir, 'agent-long'),
      emitEvent: ev => events.push(ev),
      adapterFactory: async () => ({
        adapter: fakeAdapter,
        model: 'copilot/gemini-4-carbon',
        config: {
          availableModels: [
            { id: 'gemini-4-carbon', ref: 'copilot/gemini-4-carbon', provider: 'copilot', label: 'Gemini 4 Carbon', protocol: 'openai-responses', effortOptions: ['medium', 'high'], maxOutput: 32_768, contextWindow: 200_000 },
            { id: 'deepseek-flash', ref: 'copilot/deepseek-flash', provider: 'copilot', label: 'DeepSeek Flash', protocol: 'openai-responses', effortOptions: ['high', 'max'], maxOutput: 32_768, contextWindow: 200_000 },
            { id: 'gpt-6.2-astra', ref: 'copilot/gpt-6.2-astra', provider: 'copilot', label: 'GPT-6.2 Astra', protocol: 'openai-responses', effortOptions: ['high', 'max'], maxOutput: 65_536, contextWindow: 200_000 },
          ],
        },
      }),
    });

    try {
      const { creation } = customService.request({ op: 'create_creation', payload: { id: 'long-novel', title: 'Long Novel', rootDir: folder } });
      const rev = creation.workspaceBindingRevision;
      const ack = await customService.request({
        op: 'generate_doc_versions',
        payload: {
          creationId: 'long-novel',
          expectedBindingRevision: rev,
          filePath: 'ch01.md',
          mode: 'rewrite_doc',
          baseContent: 'Draft chapter one.',
          prompt: 'Write full chapter',
          models: [
            { modelRef: 'copilot/gemini-4-carbon', effort: 'high' },
            { modelRef: 'copilot/deepseek-flash', effort: 'max' },
            { modelRef: 'copilot/gpt-6.2-astra', effort: 'max' },
          ],
        },
        meta: { targetClientId: 'tab-1', ownerId: 'owner-1', isOriginActive: () => true },
      });

      await vi.advanceTimersByTimeAsync(95_000);
      await Promise.all(ack.versions.map(v => customService.aiAssistant.waitForJob(v.id)));

      const verGemini = customService.request({ op: 'get_doc_version', payload: { creationId: 'long-novel', expectedBindingRevision: rev, filePath: 'ch01.md', versionId: ack.versions[0].id } }).version;
      const verDeepSeek = customService.request({ op: 'get_doc_version', payload: { creationId: 'long-novel', expectedBindingRevision: rev, filePath: 'ch01.md', versionId: ack.versions[1].id } }).version;
      const verGpt = customService.request({ op: 'get_doc_version', payload: { creationId: 'long-novel', expectedBindingRevision: rev, filePath: 'ch01.md', versionId: ack.versions[2].id } }).version;

      expect(verDeepSeek.status).toBe('ready');
      expect(verDeepSeek.content).toBe('DeepSeek finished cleanly after 90 seconds of reasoning.');
      expect(verDeepSeek.incomplete).toBeUndefined();
      const deepSeekCall = seenParams.find(p => p.model === 'copilot/deepseek-flash');
      expect(deepSeekCall.maxTokens).toBe(32_768);
      expect(deepSeekCall.effort).toBe('max');
      expect(deepSeekCall.effortSource).toBe('user');
      expect(seenParams.filter(p => p.model === 'copilot/deepseek-flash')).toHaveLength(2);
      expect(verDeepSeek.continuationRounds).toBe(1);

      expect(verGpt.status).toBe('ready');
      expect(verGpt.content).toBe('First half of chapter. The wind howled across the ridge. Dawn finally broke over the valley.');
      expect(verGpt.incomplete).toBeUndefined();
      expect(verGpt.continuationRounds).toBe(1);

      expect(verGemini.status).toBe('ready');
      expect(verGemini.incomplete).toBe(true);
      expect(verGemini.incompleteReason).toBe('max_tokens');
      expect(verGemini.continuationRounds).toBe(3);
      expect(verGemini.content).toContain('Gemini part 1.');
      expect(verGemini.content).toContain('Gemini part 4.');
      expect(events.some(e => e.type === 'doc_version_delta' && e.phase === 'thinking')).toBe(true);
    } finally {
      vi.useRealTimers();
      await customService.close();
    }
  });

  it('injects unified boundary-isolated project reference files + temporary attachments identically across all models, remembers refs, and rejects escapes/symlinks', async () => {
    const folder = join(realpathSync(dir), 'novel-refs');
    mkdirSync(join(folder, 'docs'), { recursive: true });
    mkdirSync(join(folder, 'chapters'), { recursive: true });
    writeFileSync(join(folder, 'docs', 'current-brief.md'), 'Chapter 3 brief: tense rooftop duel.');
    writeFileSync(join(folder, 'chapters', 'STATE.md'), 'Hero injury: sprained left wrist.');
    writeFileSync(join(folder, 'chapters', 'ch03.md'), 'Intro paragraph.\n\nOld combat beat.\n\nEnding beat.');
    const outsideSecret = join(realpathSync(dir), 'secret.txt');
    writeFileSync(outsideSecret, 'TOP SECRET');
    symlinkSync(outsideSecret, join(folder, 'docs', 'escape-link.md'));

    const capturedPrompts = [];
    const fakeAdapter = {
      getModelPolicy: ref => ({ id: ref.split('/').at(-1), protocol: 'openai-responses', maxOutput: 16_384, contextWindow: 128_000, effortOptions: ['high'] }),
      captureStream: async function* (params) {
        capturedPrompts.push({ model: params.model, system: params.system, user: params.messages[0].content });
        yield { type: 'text_delta', text: `Rewritten beat by ${params.model}` };
        yield { type: 'stop', stopReason: 'end_turn' };
      },
    };

    const customService = createCreationService({
      yeaftDir: join(dir, 'agent-refs'),
      adapterFactory: async () => ({
        adapter: fakeAdapter,
        model: 'p/m1',
        config: {
          availableModels: [
            { id: 'm1', ref: 'p/m1', provider: 'p', label: 'M1', protocol: 'openai-responses', effortOptions: ['high'], maxOutput: 16_384 },
            { id: 'm2', ref: 'p/m2', provider: 'p', label: 'M2', protocol: 'openai-responses', effortOptions: ['high'], maxOutput: 16_384 },
          ],
        },
      }),
    });

    try {
      const { creation } = customService.request({ op: 'create_creation', payload: { id: 'ref-novel', title: 'Ref Novel', rootDir: folder } });
      const rev = creation.workspaceBindingRevision;

      await expect(customService.request({
        op: 'generate_doc_versions',
        payload: {
          creationId: 'ref-novel', expectedBindingRevision: rev, filePath: 'chapters/ch03.md',
          mode: 'rewrite_doc', referenceFiles: ['../secret.txt'], models: [{ modelRef: 'p/m1' }],
        },
      })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

      await expect(customService.request({
        op: 'generate_doc_versions',
        payload: {
          creationId: 'ref-novel', expectedBindingRevision: rev, filePath: 'chapters/ch03.md',
          mode: 'rewrite_doc', referenceFiles: ['docs/escape-link.md'], models: [{ modelRef: 'p/m1' }],
        },
      })).rejects.toMatchObject({ code: 'INVALID_PATH' });

      const ack = await customService.request({
        op: 'generate_doc_versions',
        payload: {
          creationId: 'ref-novel',
          expectedBindingRevision: rev,
          filePath: 'chapters/ch03.md',
          mode: 'rewrite_selection',
          selectionText: 'Old combat beat.',
          prompt: 'Raise tension',
          referenceFiles: ['docs/current-brief.md', 'chapters/STATE.md'],
          referenceAttachments: [{ name: 'voice-sample.txt', content: 'Short, punchy sentences.' }],
          models: [{ modelRef: 'p/m1', effort: 'high' }, { modelRef: 'p/m2' }],
        },
        meta: { targetClientId: 'tab-ref', ownerId: 'owner-1', isOriginActive: () => true },
      });
      await Promise.all(ack.versions.map(v => customService.aiAssistant.waitForJob(v.id)));

      expect(capturedPrompts).toHaveLength(2);
      expect(capturedPrompts[0].system).toBe(capturedPrompts[1].system);
      expect(capturedPrompts[0].user).toBe(capturedPrompts[1].user);
      expect(capturedPrompts[0].system).toContain('<<<REFERENCE_CONTEXT_START>>>');
      expect(capturedPrompts[0].system).toContain('Never copy them verbatim');
      expect(capturedPrompts[0].user).toContain('Project file: docs/current-brief.md');
      expect(capturedPrompts[0].user).toContain('Hero injury: sprained left wrist.');
      expect(capturedPrompts[0].user).toContain('Temporary attachment: voice-sample.txt');

      const got = customService.request({
        op: 'get_doc_version',
        payload: { creationId: 'ref-novel', expectedBindingRevision: rev, filePath: 'chapters/ch03.md', versionId: ack.versions[0].id },
      }).version;
      expect(got.candidateFragment).toBe('Rewritten beat by p/m1');
      expect(got.selectionOriginal).toBe('Old combat beat.');
      expect(got.content).toBe('Intro paragraph.\n\nRewritten beat by p/m1\n\nEnding beat.');
      expect(got.referenceMeta).toHaveLength(3);

      const prefs = customService.request({
        op: 'list_doc_version_presets',
        payload: { creationId: 'ref-novel', expectedBindingRevision: rev },
      });
      expect(prefs.rememberedRefFiles).toEqual(['docs/current-brief.md', 'chapters/STATE.md']);
      expect(prefs.lastUsedModels).toEqual([
        { modelRef: 'p/m1', effort: 'high', label: 'M1' },
        { modelRef: 'p/m2', label: 'M2' },
      ]);
    } finally {
      await customService.close();
    }
  });

  it('persists model+effort presets, supports durable jobs across disconnect vs revocation, and drives full CreationDocVersions Session tool flow', async () => {
    const folder = join(realpathSync(dir), 'session-novel');
    mkdirSync(folder);
    writeFileSync(join(folder, 'ch02.md'), 'Chapter 2 opening.\n\nMiddle scene.\n\nChapter 2 closing.');
    writeFileSync(join(folder, 'STATE.md'), 'Timeline: midnight.');

    let releaseJob;
    const jobGate = new Promise(resolve => { releaseJob = resolve; });
    let holdFirstBatch = true;

    const fakeAdapter = {
      getModelPolicy: ref => ({ id: ref.split('/').at(-1), protocol: 'openai-responses', maxOutput: 16_384, contextWindow: 128_000, effortOptions: ['high', 'max'] }),
      captureStream: async function* (params) {
        if (holdFirstBatch) {
          await jobGate;
          params.signal?.throwIfAborted?.();
        }
        yield { type: 'text_delta', text: `Output from ${params.model}` };
        yield { type: 'stop', stopReason: 'end_turn' };
      },
    };

    const customService = createCreationService({
      yeaftDir: join(dir, 'agent-sess'),
      adapterFactory: async () => ({
        adapter: fakeAdapter,
        model: 'copilot/gemini-4-carbon',
        config: {
          availableModels: [
            { id: 'gemini-4-carbon', ref: 'copilot/gemini-4-carbon', provider: 'copilot', label: 'Gemini', protocol: 'openai-responses', effortOptions: ['high'], maxOutput: 16_384 },
            { id: 'deepseek-flash', ref: 'copilot/deepseek-flash', provider: 'copilot', label: 'DeepSeek', protocol: 'openai-responses', effortOptions: ['max'], maxOutput: 16_384 },
            { id: 'gpt-6.2-astra', ref: 'copilot/gpt-6.2-astra', provider: 'copilot', label: 'GPT', protocol: 'openai-responses', effortOptions: ['max'], maxOutput: 16_384 },
          ],
        },
      }),
    });

    try {
      const { creation } = customService.request({
        op: 'create_creation',
        payload: { id: 'sess-novel', title: 'Session Novel', rootDir: folder, sessionId: 'session_novel_1' },
      });
      const rev = creation.workspaceBindingRevision;
      expect(customService.store.findBySessionId('session_novel_1').creation?.id).toBe('sess-novel');

      const durableBatch = await customService.request({
        op: 'generate_doc_versions',
        payload: {
          creationId: 'sess-novel', expectedBindingRevision: rev, filePath: 'ch02.md',
          mode: 'rewrite_doc', models: [{ modelRef: 'copilot/gemini-4-carbon', effort: 'high' }],
        },
        meta: { targetClientId: 'tab-a', ownerId: 'owner-1', isOriginActive: () => true },
      });
      const disconnectRes = customService.request({
        op: 'cancel_client_ai_jobs',
        payload: { targetClientId: 'tab-a', reason: 'disconnect' },
        meta: { targetClientId: 'tab-a' },
      });
      expect(disconnectRes.cancelledCount).toBe(0);
      releaseJob();
      await customService.aiAssistant.waitForJob(durableBatch.versions[0].id);
      const settled = customService.request({
        op: 'get_doc_version',
        payload: { creationId: 'sess-novel', expectedBindingRevision: rev, filePath: 'ch02.md', versionId: durableBatch.versions[0].id },
      }).version;
      expect(settled.status).toBe('ready');

      holdFirstBatch = false;

      expect(resolveActiveToolNames({ toolNames: ['FileRead', 'CreationDocVersions'], prompt: 'fix a bug' }).has('CreationDocVersions')).toBe(false);
      expect(resolveActiveToolNames({ toolNames: ['FileRead', 'CreationDocVersions'], prompt: 'hello', creationDocVersionsActive: true }).has('CreationDocVersions')).toBe(true);

      const handler = createSessionDocVersionsHandler({
        ownerId: 'owner-1',
        targetClientId: 'tab-session',
        sessionId: 'session_novel_1',
        workDir: folder,
        resolveCreation: async () => customService.store.findBySessionId('session_novel_1').creation,
        runOp: async (_owner, _meta, op, payload) => customService.request({
          op, payload, meta: { ownerId: 'owner-1', targetClientId: 'tab-session', triggeredBy: 'session', isOriginActive: () => true },
        }),
        waitJobs: async (_owner, ids) => { await Promise.all(ids.map(id => customService.aiAssistant.waitForJob(id))); },
        getCatalog: async () => (await customService.aiAssistant.getAdapter({})).config.availableModels,
      });

      const toolCtx = { inboundEnvelope: { _creationDocVersions: handler } };
      const savedPreset = JSON.parse(await creationDocVersionsTool.execute({
        action: 'save_preset',
        presetName: '三模型小说组',
        isDefault: true,
        models: [
          { modelRef: 'copilot/gemini-4-carbon', effort: 'high' },
          { modelRef: 'copilot/deepseek-flash', effort: 'max' },
          { modelRef: 'copilot/gpt-6.2-astra', effort: 'max' },
        ],
      }, toolCtx));
      expect(savedPreset.ok).toBe(true);
      expect(savedPreset.preset.isDefault).toBe(true);

      const genRes = JSON.parse(await creationDocVersionsTool.execute({
        action: 'generate',
        filePath: 'ch02.md',
        selectionText: 'Middle scene.',
        prompt: 'Add suspense',
        referenceFiles: ['STATE.md'],
        waitForCompletion: true,
      }, toolCtx));
      expect(genRes.ok).toBe(true);
      expect(genRes.completed).toBe(true);
      expect(genRes.versions).toHaveLength(3);
      expect(genRes.versions.every(v => v.status === 'ready')).toBe(true);
      expect(genRes.uiAction).toMatchObject({ type: 'open_doc_versions', creationId: 'sess-novel', filePath: 'ch02.md', batchId: genRes.batchId });

      const getRes = JSON.parse(await creationDocVersionsTool.execute({
        action: 'get',
        filePath: 'ch02.md',
        versionIds: genRes.versions.map(v => v.id),
      }, toolCtx));
      expect(getRes.ok).toBe(true);
      expect(getRes.versions).toHaveLength(3);
      expect(getRes.versions[0].candidateFragment).toBe('Output from copilot/gemini-4-carbon');

      const fuseRes = JSON.parse(await creationDocVersionsTool.execute({
        action: 'save_version',
        filePath: 'ch02.md',
        label: '三版融合稿',
        content: 'Chapter 2 opening.\n\nFused middle scene.\n\nChapter 2 closing.',
      }, toolCtx));
      expect(fuseRes.ok).toBe(true);
      expect(fuseRes.version.label).toBe('三版融合稿');
    } finally {
      await customService.close();
    }
  });
});
