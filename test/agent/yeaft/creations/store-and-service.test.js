import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, constants, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdir, open, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fixtureDir } from '../../../helpers/fixture-dir.js';
import ctx from '../../../../agent/context.js';
import { resolveCreationWorkspaceBinding, resolveCreationWorkspaceRoot } from '../../../../agent/yeaft/creations/bridge.js';
import { resolveWorkItemPath, supportsCreationWorkbenchFiles } from '../../../../agent/workbench/work-item-path.js';
import { handleCopyFiles, handleCreateFile, handleDeleteFiles, handleListDirectory, handleMoveFiles, handleReadFile, handleUploadToDir, handleVideoChunk, handleVideoMetadata, handleWriteFile }
  from '../../../../agent/workbench/file-ops.js';
import { BUFFERABLE_TYPES } from '../../../../agent/connection/buffer.js';
import { createCreationBridge, createCreationService, createCreationStore } from '../../../../agent/yeaft/creations/index.js';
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
  dir = mkdtempSync(join(fixtureDir(), 'yeaft-creation-'));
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

  it.runIf(process.platform === 'win32')('rejects a Windows junction during preflight without publishing any output', () => {
    const rootDir = join(dir, 'project'), other = join(dir, 'other');
    mkdirSync(rootDir); mkdirSync(other);
    symlinkSync(other, join(rootDir, 'sources'), 'junction');
    expect(() => req('create_creation', { rootDir, initializeFolder: true, textSources: ['source bytes'] })).toThrow(err('INVALID_PATH'));
    expect(readdirSync(rootDir)).toEqual(['sources']);
    expect(readdirSync(other)).toEqual([]);
    expect(store.listCreations()).toEqual([]);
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

});

describe('Creation categories and document review workflow', () => {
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

});

describe('Creation document versions (store, multi-model generation, and safe apply)', () => {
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

});
