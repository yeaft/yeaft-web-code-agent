/**
 * CreationTab — Folder-level Creation Workspace inside Yeaft Workbench.
 *
 * Scans an Agent workspace folder recursively and organizes it into three
 * first-class modalities — Documents, Images, and Videos — reusing
 * `FileCanvasView` for distraction-free reading, editing, and media preview.
 *
 * All Workbench WS file requests (`list_directory`, `read_file`, `write_file`,
 * `create_file`, `video_metadata`, `upload_to_dir`) are route-bound via
 * `createRouteBoundWorkbenchStore` and correlated strictly by unique
 * `requestId` so `CreationTab` never interferes with `FilesTab`.
 */
import { useChatStore } from '../../stores/chat.js';
import { useAuthStore } from '../../stores/auth.js';
import { useCreationsStore, sendInitialCreationPrompt } from '../../stores/creations.js';
import { useCreationDocVersionsStore } from '../../stores/creation-doc-versions.js';
import * as creationStores from '../../stores/creations.js';
import { isSafeSameOriginPreviewUrl } from '../cosmos/creations/sanitize.js';
import { createRouteBoundWorkbenchStore, workbenchRouteKey, workbenchWorkspaceGeneration } from '../../utils/workbench-route.js';
import { creationResumeKey, readCreationResume, writeCreationResume } from '../../utils/creation-resume.js';
import { CREATION_CATEGORIES, resolveCreationCategory } from '../../utils/creation-categories.js';
import FileCanvasView, { binaryDraftWarning } from './FileCanvasView.js';
import { getLocale } from '../../utils/i18n.js';
import { addCanvasContextRef } from '../../utils/canvas-context.js';
import CreationCreateModal from './CreationCreateModal.js';
import CreationPairWorkspace from './CreationPairWorkspace.js';
import { referenceType } from './CreationPairTabs.js';
import FolderPickerDialog from '../FolderPickerDialog.js';
import NavigationIcon from '../NavigationIcon.js';
import PaneResizeHandle from '../PaneResizeHandle.js';
import SvgPreview from '../files/SvgPreview.js';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.yeaft',
  'dist',
  '__pycache__',
  '.DS_Store',
]);

const DOC_EXTS = new Set(['.md', '.markdown', '.mdx', '.txt']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.avif']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogg', '.ogv']);

const CREATION_MODALITIES = new Set(['docs', 'images', 'videos', 'sources']);
const SCAN_MAX_DEPTH = 4;
const SCAN_MAX_ENTRIES = 600;
const THUMB_CONCURRENCY = 4;
const AUTOSAVE_IDLE_MS = 1000;
const fileContentHash = hash => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash) ? hash : null;

// Compatibility for hosts/tests that mock the store without the shared helper.
function normalizeWorkspacePathFallback(raw) {
  const path = String(raw ?? '').trim();
  if (!path) return '';
  const unc = /^\\\\[^\\/]/.test(path) || /^\/\/[^\\/]/.test(path);
  const drive = /^[A-Za-z]:[\\/]/.test(path);
  const normalized = (unc || drive ? path.replace(/\\/g, '/') : path).replace(/\/+/g, '/');
  if (unc) return `/${normalized.replace(/\/+$/, '')}`;
  if (drive) {
    const withLowerDrive = normalized[0].toLowerCase() + normalized.slice(1);
    // Keep a bare drive root absolute (c:/, not c:).
    return withLowerDrive.length === 3 ? withLowerDrive : withLowerDrive.replace(/\/+$/, '');
  }
  return normalized.replace(/\/+$/, '') || '/';
}

export const normalizePath = 'normalizeWorkspacePath' in creationStores
  ? creationStores.normalizeWorkspacePath : normalizeWorkspacePathFallback;

export function joinPath(base, name) {
  const rawBase = String(base || '');
  const windows = /^[A-Za-z]:[\\/]/.test(rawBase) || /^\\\\[^\\/]/.test(rawBase) || /^\/\/[^\\/]/.test(rawBase);
  const cleanBase = rawBase.replace(windows ? /[/\\]+$/ : /\/+$/, '');
  const cleanName = String(name || '').replace(windows ? /^[/\\]+/ : /^\/+/, '');
  if (!rawBase) return cleanName;
  const sep = windows && rawBase.includes('\\') && !rawBase.includes('/') ? '\\' : '/';
  return `${cleanBase}${sep}${cleanName}`;
}

export function shortenPath(fullPath) {
  const norm = normalizePath(fullPath);
  if (!norm) return '';
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 3) return norm;
  return `…/${parts.slice(-3).join('/')}`;
}

/**
 * Validate that a media preview/download URL is safe:
 * - Same-origin `/api/preview/...` or `/api/yeaft/creations/...`, OR
 * - A locally created non-SVG `blob:` URL tracked in `allowedBlobUrls`.
 * Rejects external origins, protocol-relative URLs, `data:`, `javascript:`, etc.
 * @param {string} url
 * @param {Set<string>|null} [allowedBlobUrls]
 * @returns {boolean}
 */
export function isSafeMediaUrl(url, allowedBlobUrls = null) {
  if (!isSafeSameOriginPreviewUrl(url)) return false;
  const trimmed = url.trim();
  return !/^blob:/i.test(trimmed) || Boolean(allowedBlobUrls?.has(trimmed));
}

/**
 * Validate a relative file or folder name before creating/uploading inside a Creation workspace.
 * Rejects empty strings, leading slashes, Windows drive prefixes, `..` or `.` segments,
 * NUL bytes, and ASCII control characters.
 * @param {string} name
 * @returns {boolean}
 */
export function isSafeRelativeChildName(name) {
  if (typeof name !== 'string') return false;
  const raw = name.trim();
  if (!raw) return false;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return false;
  if (/^[/\\]/.test(raw) || /^[a-zA-Z]:/.test(raw)) return false;
  const segments = raw.replace(/\\/g, '/').split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  return true;
}

/**
 * Verify that `candidatePath` stays strictly inside `rootDir` (no traversal or root escape).
 * @param {string} candidatePath
 * @param {string} rootDir
 * @returns {boolean}
 */
export function isPathInsideRoot(candidatePath, rootDir) {
  if (typeof candidatePath !== 'string' || typeof rootDir !== 'string') return false;
  if (/[\u0000-\u001f\u007f]/.test(candidatePath)) return false;
  const normRoot = normalizePath(rootDir);
  const normCandidate = normalizePath(candidatePath);
  if (!normRoot || !normCandidate || normCandidate === normRoot) return false;
  const segments = normCandidate.split('/');
  if (segments.includes('..') || segments.includes('.')) return false;
  const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
  return normCandidate.startsWith(prefix);
}

/**
 * Verify that a relative document path is safe and collision-free for persisted
 * Creation doc state / review metadata. Rejects backslashes (so POSIX filenames
 * containing `\` never collide with `/` paths), absolute paths, drive prefixes,
 * empty segments, `.`, and `..`.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isPersistableDocPath(relPath) {
  return typeof relPath === 'string'
    && relPath.length > 0
    && !relPath.includes('\\')
    && !relPath.startsWith('/')
    && !/^[a-z]:/i.test(relPath)
    && !relPath.split('/').some((s) => !s || s === '.' || s === '..');
}

function getExt(name) {
  const str = String(name || '');
  const dot = str.lastIndexOf('.');
  return dot > 0 ? str.slice(dot).toLowerCase() : '';
}

function relativePath(fullPath, rootDir) {
  const normFull = normalizePath(fullPath);
  const normRoot = normalizePath(rootDir);
  if (!normRoot) return normFull;
  const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
  if (normFull.startsWith(prefix)) return normFull.slice(prefix.length);
  return normFull;
}

/**
 * Build a nested directory tree from flat document file entries.
 * @param {Array<{path:string, name:string, relPath:string, size?:number}>} docFiles
 * @param {string} rootDir
 * @returns {Array<object>}
 */
export function buildDocTree(docFiles, rootDir) {
  const rootChildren = [];
  const folderMap = new Map();

  const ensureFolder = (relDirPath) => {
    if (!relDirPath) return rootChildren;
    if (folderMap.has(relDirPath)) return folderMap.get(relDirPath).children;
    const parts = relDirPath.split('/');
    let currentChildren = rootChildren;
    let accum = '';
    for (const part of parts) {
      accum = accum ? `${accum}/${part}` : part;
      let node = folderMap.get(accum);
      if (!node) {
        node = {
          type: 'folder',
          name: part,
          relPath: accum,
          path: joinPath(rootDir, accum),
          children: [],
        };
        folderMap.set(accum, node);
        currentChildren.push(node);
      }
      currentChildren = node.children;
    }
    return currentChildren;
  };

  for (const file of docFiles) {
    const rel = file.relPath || relativePath(file.path, rootDir);
    const slashIdx = rel.lastIndexOf('/');
    const parentDir = slashIdx > 0 ? rel.slice(0, slashIdx) : '';
    const container = ensureFolder(parentDir);
    container.push({
      type: 'file',
      name: file.name,
      relPath: rel,
      path: file.path,
      size: file.size || 0,
    });
  }

  const sortNodes = (nodes) => {
    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const n of nodes) {
      if (n.type === 'folder') sortNodes(n.children);
    }
  };
  sortNodes(rootChildren);
  return rootChildren;
}

function flattenDocTree(nodes, expandedSet, depth = 0, out = []) {
  for (const node of nodes) {
    out.push({ ...node, depth });
    if (node.type === 'folder' && expandedSet.has(node.relPath)) {
      flattenDocTree(node.children, expandedSet, depth + 1, out);
    }
  }
  return out;
}

/**
 * Build a nested tree of everything under `<rootDir>/sources/`, preserving both
 * uploaded files (any extension) and imported subdirectories (including empty folders).
 * @param {Array<{path:string, name:string, relPath:string, sourceRelPath:string, size?:number, ext?:string}>} sourceFiles
 * @param {Array<{path:string, name:string, relPath:string, sourceRelPath:string}>} sourceDirs
 * @param {string} rootDir
 * @returns {Array<object>}
 */
export function buildSourceTree(sourceFiles, sourceDirs, rootDir) {
  const rootChildren = [];
  const folderMap = new Map();

  const ensureFolder = (sourceRelDir) => {
    if (!sourceRelDir) return rootChildren;
    if (folderMap.has(sourceRelDir)) return folderMap.get(sourceRelDir).children;
    const parts = sourceRelDir.split('/').filter(Boolean);
    let currentChildren = rootChildren;
    let accum = '';
    for (const part of parts) {
      accum = accum ? `${accum}/${part}` : part;
      let node = folderMap.get(accum);
      if (!node) {
        const relPath = `sources/${accum}`;
        node = {
          type: 'folder',
          name: part,
          relPath,
          sourceRelPath: accum,
          path: joinPath(rootDir, relPath),
          children: [],
          fileCount: 0,
          totalSize: 0,
        };
        folderMap.set(accum, node);
        currentChildren.push(node);
      }
      currentChildren = node.children;
    }
    return currentChildren;
  };

  for (const dir of sourceDirs || []) {
    if (dir?.sourceRelPath) ensureFolder(dir.sourceRelPath);
  }

  for (const file of sourceFiles || []) {
    const srcRel = file.sourceRelPath || (file.relPath?.startsWith('sources/') ? file.relPath.slice('sources/'.length) : file.name);
    const slashIdx = srcRel.lastIndexOf('/');
    const parentDir = slashIdx > 0 ? srcRel.slice(0, slashIdx) : '';
    const container = ensureFolder(parentDir);
    container.push({
      type: 'file',
      name: file.name,
      relPath: file.relPath || `sources/${srcRel}`,
      sourceRelPath: srcRel,
      path: file.path,
      size: Number(file.size) || 0,
      ext: file.ext || getExt(file.name),
    });
  }

  const finalizeNodes = (nodes) => {
    let totalFiles = 0;
    let totalSize = 0;
    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const n of nodes) {
      if (n.type === 'folder') {
        const stats = finalizeNodes(n.children);
        n.fileCount = stats.fileCount;
        n.totalSize = stats.totalSize;
        totalFiles += stats.fileCount;
        totalSize += stats.totalSize;
      } else {
        totalFiles += 1;
        totalSize += Number(n.size) || 0;
      }
    }
    return { fileCount: totalFiles, totalSize };
  };
  finalizeNodes(rootChildren);
  return rootChildren;
}

function sourceExtLabel(ext) {
  const clean = String(ext || '').replace(/^\./, '').toUpperCase();
  return clean ? clean.slice(0, 4) : 'FILE';
}

function kindSwatchClass(kind) {
  if (kind === 'deck') return 'is-deck';
  if (kind === 'gallery') return 'is-gallery';
  if (kind === 'video') return 'is-video';
  return 'is-book';
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export default {
  name: 'CreationTab',
  components: { FileCanvasView, CreationPairWorkspace, CreationCreateModal, FolderPickerDialog, NavigationIcon, PaneResizeHandle, SvgPreview },
  props: {
    routeKey: { type: String, required: true },
    runtimeProvider: { type: String, required: true },
    agentId: { type: String, required: true },
    sessionId: { type: String, default: '' },
    workItemId: { type: String, default: '' },
    conversationId: { type: String, required: true },
    workDir: { type: String, default: '' },
    workspaceGeneration: { type: String, required: true },
    workspaceLocked: { type: Boolean, default: false },
    selectionCopyEnabled: { type: Boolean, default: true },
  },
  template: `
    <div class="creation-wb creation-wb-root" ref="rootEl" @keydown="onRootKeydown">
      <div v-if="onboardingError" class="creation-wb-banner creation-wb-target-error is-error" role="alert">
        <span>{{ onboardingError }}</span>
        <button type="button" class="creation-wb-banner-close" :aria-label="tr('common.close', 'Close')" @click="onboardingError = ''">×</button>
      </div>
      <!-- ==================== ONBOARDING / SWITCHER VIEW ==================== -->
      <section v-if="showOnboarding" class="creation-wb-onboarding">
        <div class="creation-wb-onboarding-header">
          <div class="creation-wb-onboarding-copy">
            <h2>{{ tr('creation.workbench.onboardingTitle', 'Creation Workspace') }}</h2>
            <p>{{ tr('creation.workbench.onboardingDesc', 'Organize a workspace folder into Documents, Images, and Videos with live Canvas preview.') }}</p>
          </div>
          <button
            v-if="showingSwitcher && activeRootDir"
            type="button"
            class="btn-ghost creation-wb-back-btn"
            @click="showingSwitcher = false"
          >
            {{ tr('common.back', 'Back') }}
          </button>
        </div>

        <div class="creation-wb-action-grid">
          <button
            type="button"
            class="creation-wb-action-card"
            :disabled="bindingFolder"
            @click="openCreateModal"
          >
            <span class="creation-wb-action-icon is-accent" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="20" height="20">
                <path fill="currentColor" d="M12 2l2.4 6.6L21 11l-6.6 2.4L12 20l-2.4-6.6L3 11l6.6-2.4L12 2z" />
              </svg>
            </span>
            <span class="creation-wb-action-body">
              <span class="creation-wb-action-title">{{ tr('creation.workbench.createNew', 'New Creation') }}</span>
              <span class="creation-wb-action-desc">{{ tr('creation.workbench.createNewDesc', 'Start a new Creation workspace with optional prompt and source files.') }}</span>
            </span>
          </button>

          <button
            v-if="workDir"
            type="button"
            class="creation-wb-action-card"
            :disabled="bindingFolder"
            @click="bindCurrentFolder"
          >
            <span class="creation-wb-action-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="20" height="20">
                <path fill="currentColor" d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2zm0 12H4V8h16v10z" />
              </svg>
            </span>
            <span class="creation-wb-action-body">
              <span class="creation-wb-action-title">
                {{ bindingFolder ? tr('creation.workbench.openingFolder', 'Opening folder…') : tr('creation.workbench.useCurrentFolder', 'Open Current Folder as Creation') }}
              </span>
              <span class="creation-wb-action-desc creation-wb-mono" :title="workDir">{{ shortenPath(workDir) }}</span>
            </span>
          </button>
        </div>

        <div class="creation-wb-existing-section">
          <div class="creation-wb-section-head">
            <h3>{{ tr('creation.workbench.openExisting', 'Existing Creations on this Agent') }}</h3>
            <span class="creation-wb-count-pill">{{ agentCreations.length }}</span>
          </div>

          <div v-if="loadingCreations" class="creation-wb-empty-note">
            {{ tr('common.loading', 'Loading…') }}
          </div>
          <div v-else-if="agentCreations.length === 0" class="creation-wb-empty-note">
            {{ tr('creation.workbench.noExisting', 'No Creations on this Agent yet. Create one above or bind the current folder.') }}
          </div>
          <div v-else class="creation-wb-existing-list">
            <button
              v-for="item in agentCreations"
              :key="item.id"
              type="button"
              class="creation-wb-existing-card"
              :class="{ active: activeCreation && activeCreation.id === item.id }"
              @click="selectExistingCreation(item)"
            >
              <span class="creation-kind-swatch" :class="kindSwatchClass(item.kind)" aria-hidden="true"></span>
              <span class="creation-wb-existing-info">
                <span class="creation-wb-existing-title">{{ item.title || item.id }}</span>
                <span v-if="item.rootDir" class="creation-wb-existing-path creation-wb-mono" :title="item.rootDir">{{ shortenPath(item.rootDir) }}</span>
              </span>
              <span v-if="item.sessionId && item.sessionId === sessionId" class="creation-wb-linked-badge">
                {{ tr('creation.workbench.thisSession', 'Current') }}
              </span>
            </button>
          </div>
        </div>
      </section>

      <!-- ==================== ACTIVE WORKSPACE VIEW ==================== -->
      <div v-else class="creation-wb-workspace" :class="{ 'pair-immersive': pairFocus && activeModality === 'docs' }">
        <!-- Unified 40px Workspace Topbar (Title Switcher + Segmented Tabs + [+]/[···]) -->
        <header class="creation-wb-topbar" :class="{ 'has-media-tabs': showImagesTab || showVideosTab }">
          <button
            type="button"
            class="creation-wb-title-trigger"
            :title="activeRootDir || activeTitle"
            :aria-label="tr('creation.workbench.switchCreation', 'Switch Creation')"
            @click="showCreationSwitcher"
          >
            <span class="creation-kind-swatch" :class="activeSwatchClass" aria-hidden="true"></span>
            <span class="creation-wb-title">{{ activeTitle }}</span>
            <svg class="creation-wb-title-caret" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
              <path fill="currentColor" d="M4.5 6L8 9.5 11.5 6z" />
            </svg>
          </button>

          <!-- Center 3-Modality Segmented Tabs -->
          <div class="creation-wb-tabs" role="tablist" :aria-label="tr('creation.workbench.modalities', 'Workspace views')">
            <button
              type="button"
              role="tab"
              class="creation-wb-tab"
              :class="{ active: activeModality === 'docs' }"
              :aria-selected="activeModality === 'docs'"
              @click="activeModality = 'docs'"
            >
              <span>{{ tr('creation.workbench.docs', 'Documents') }}</span>
              <span v-if="docFiles.length > 0" class="creation-wb-tab-count">{{ docFiles.length }}</span>
            </button>
            <button
              v-if="showImagesTab"
              type="button"
              role="tab"
              class="creation-wb-tab"
              :class="{ active: activeModality === 'images' }"
              :aria-selected="activeModality === 'images'"
              @click="activeModality = 'images'"
            >
              <span>{{ tr('creation.workbench.images', 'Images') }}</span>
              <span v-if="imageFiles.length > 0" class="creation-wb-tab-count">{{ imageFiles.length }}</span>
            </button>
            <button
              v-if="showVideosTab"
              type="button"
              role="tab"
              class="creation-wb-tab"
              :class="{ active: activeModality === 'videos' }"
              :aria-selected="activeModality === 'videos'"
              @click="activeModality = 'videos'"
            >
              <span>{{ tr('creation.workbench.videos', 'Videos') }}</span>
              <span v-if="videoFiles.length > 0" class="creation-wb-tab-count">{{ videoFiles.length }}</span>
            </button>
            <button
              type="button"
              role="tab"
              class="creation-wb-tab"
              :class="{ active: activeModality === 'sources' }"
              :aria-selected="activeModality === 'sources'"
              @click="activeModality = 'sources'"
            >
              <span>{{ tr('creation.workbench.sources', 'Sources') }}</span>
              <span v-if="sourceFiles.length > 0" class="creation-wb-tab-count">{{ sourceFiles.length }}</span>
            </button>
          </div>

          <div class="creation-wb-header-actions">
            <!-- [+] Add Menu -->
            <div class="creation-wb-menu-wrap" ref="addMenuWrap">
              <button
                type="button"
                class="creation-wb-icon-btn"
                :title="tr('creation.workbench.addMenu', 'Create or upload')"
                :aria-label="tr('creation.workbench.addMenu', 'Create or upload')"
                :aria-expanded="addMenuOpen"
                aria-haspopup="menu"
                @click.stop="toggleAddMenu"
              >
                <NavigationIcon name="add" :size="16" />
              </button>
              <div v-if="addMenuOpen" class="ctx-menu creation-wb-add-menu" role="menu">
                <button type="button" class="ctx-menu-item" role="menuitem" @click="openMiniDialog('doc')">
                  {{ tr('creation.workbench.newDoc', 'New Document') }}
                </button>
                <button type="button" class="ctx-menu-item" role="menuitem" @click="openMiniDialog('folder')">
                  {{ tr('creation.workbench.newFolder', 'New Folder') }}
                </button>
                <button type="button" class="ctx-menu-item" role="menuitem" @click="triggerMediaUpload('auto')">
                  {{ tr('creation.workbench.uploadMedia', 'Upload Media') }}
                </button>
                <button type="button" class="ctx-menu-item" role="menuitem" :disabled="uploading" @click="triggerMediaUpload('sources')">
                  {{ tr('creation.workbench.uploadSources', 'Upload files to sources/') }}
                </button>
                <button
                  type="button"
                  class="ctx-menu-item"
                  role="menuitem"
                  :disabled="importingFolder || !canImportSourceFolder"
                  @click="openSourceFolderPicker"
                >
                  {{ importingFolder
                    ? tr('creation.workbench.importingFolder', 'Importing folder…')
                    : tr('creation.workbench.importSourceFolder', 'Import local folder to sources/') }}
                </button>
              </div>
            </div>

            <!-- [···] Overflow Menu -->
            <div class="creation-wb-menu-wrap" ref="moreMenuWrap">
              <button
                type="button"
                class="creation-wb-icon-btn"
                :title="tr('creation.workbench.moreActions', 'More actions')"
                :aria-label="tr('creation.workbench.moreActions', 'More actions')"
                :aria-expanded="moreMenuOpen"
                aria-haspopup="menu"
                @click.stop="toggleMoreMenu"
              >
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                  <path fill="currentColor" d="M6 10a2 2 0 110 4 2 2 0 010-4zm6 0a2 2 0 110 4 2 2 0 010-4zm6 0a2 2 0 110 4 2 2 0 010-4z" />
                </svg>
              </button>
              <div v-if="moreMenuOpen" class="ctx-menu creation-wb-more-menu" role="menu">
                <button
                  type="button"
                  class="ctx-menu-item"
                  role="menuitem"
                  :disabled="scanning"
                  @click="onMoreRefresh"
                >
                  {{ tr('creation.workbench.refresh', 'Refresh') }}
                </button>
                <button
                  type="button"
                  class="ctx-menu-item"
                  role="menuitem"
                  @click="onMoreOpenInFiles"
                >
                  {{ tr('creation.workbench.openInFiles', 'Open in Files') }}
                </button>
                <div v-if="activeCreation?.id" class="creation-wb-more-section">
                  <div class="creation-wb-more-section-label">
                    {{ tr('creation.workbench.categoryLabel', 'Category') }}
                  </div>
                  <div class="creation-wb-category-pills" role="radiogroup" :aria-label="tr('creation.workbench.categoryLabel', 'Category')">
                    <button
                      v-for="cat in categories"
                      :key="cat.id"
                      type="button"
                      role="radio"
                      class="creation-wb-category-pill"
                      :class="{ active: activeCategory === cat.id }"
                      :aria-checked="activeCategory === cat.id"
                      @click="onChangeCategory(cat.id)"
                    >
                      <span class="creation-kind-swatch" :class="cat.swatchClass" aria-hidden="true"></span>
                      <span>{{ tr(cat.labelKey, cat.id) }}</span>
                    </button>
                  </div>
                </div>
                <button
                  type="button"
                  class="ctx-menu-item"
                  role="menuitem"
                  @click="onMoreSwitchCreation"
                >
                  {{ tr('creation.workbench.switchCreation', 'Switch Creation') }}
                </button>
              </div>
            </div>
          </div>
        </header>

        <!-- Hidden Upload Input -->
        <input
          ref="uploadInputRef"
          type="file"
          multiple
          :accept="uploadAccept"
          class="creation-hidden-file-input"
          @change="onUploadInputChange"
        />

        <!-- Inline Mini-Dialog for New Document / New Folder -->
        <div v-if="miniDialog.visible" class="creation-wb-mini-dialog">
          <span class="creation-wb-mini-label">
            {{ miniDialog.mode === 'folder' ? tr('creation.workbench.newFolder', 'New Folder') : tr('creation.workbench.newDoc', 'New Document') }}
          </span>
          <input
            ref="miniDialogInputRef"
            v-model.trim="miniDialog.name"
            type="text"
            class="creation-wb-mini-input"
            :placeholder="miniDialog.mode === 'folder' ? tr('creation.workbench.folderNamePlaceholder', 'chapters/part-2') : tr('creation.workbench.docNamePlaceholder', 'notes.md')"
            :disabled="miniDialog.submitting"
            @keydown.enter.prevent="confirmMiniDialog"
            @keydown.escape.prevent="miniDialog.visible = false"
          />
          <button
            type="button"
            class="btn-primary creation-wb-mini-btn"
            :disabled="miniDialog.submitting || !miniDialog.name"
            @click="confirmMiniDialog"
          >
            {{ tr('common.create', 'Create') }}
          </button>
          <button
            type="button"
            class="btn-ghost creation-wb-mini-btn"
            :disabled="miniDialog.submitting"
            @click="miniDialog.visible = false"
          >
            {{ tr('common.cancel', 'Cancel') }}
          </button>
        </div>

        <!-- Feedback Banner -->
        <div v-if="feedback" class="creation-wb-banner" :class="feedback.ok ? 'is-success' : 'is-error'" role="status">
          <span>{{ feedback.message }}</span>
          <button type="button" class="creation-wb-banner-close" :aria-label="tr('common.close', 'Close')" @click="feedback = null">×</button>
        </div>

        <!-- Session-Triggered Multi-Model Batch Banner (non-intrusive when editing another dirty doc) -->
        <div v-if="sessionGenBanner" class="creation-wb-banner creation-wb-session-batch-banner" role="status">
          <span>{{ tr('creation.versions.sessionBatchBanner', 'Session started {count} models on “{file}”', { count: sessionGenBanner.versionCount || 1, file: sessionGenBanner.fileName }) }}</span>
          <div class="creation-wb-banner-actions">
            <button type="button" class="btn-primary canvas-tool-compact" @click="openSessionGenBannerTarget">
              {{ tr('creation.versions.sessionBatchOpenBtn', 'View comparison') }}
            </button>
            <button type="button" class="creation-wb-banner-close" :aria-label="tr('common.close', 'Close')" @click="sessionGenBanner = null">×</button>
          </div>
        </div>

        <!-- ==================== DOCUMENTS PANE ==================== -->
        <div
          v-show="activeModality === 'docs'"
          class="creation-wb-docs-pane"
          :class="{ 'is-tree-open': docTreeOpen, 'is-narrow': isNarrowContainer }"
          role="tabpanel"
        >
          <!-- Backdrop when overlay drawer is open in compact/split container -->
          <div
            v-if="docTreeOpen && isNarrowContainer"
            class="creation-wb-doc-tree-backdrop"
            @click="docTreeOpen = false"
          ></div>

          <!-- Collapsible Documents Directory Tree -->
          <aside v-if="docTreeOpen" :id="docTreeId" class="creation-wb-doc-tree"
                 :style="{ '--doc-tree-width': docTreeWidth + 'px' }" @click.stop>
            <div class="creation-wb-doc-tree-head">
              <span class="creation-wb-doc-tree-label">{{ tr('creation.workbench.docs', 'Documents') }}</span>
              <div class="creation-wb-doc-tree-actions">
                <button
                  type="button"
                  class="creation-wb-icon-btn is-sm"
                  :title="tr('files.hideTree', 'Hide tree')"
                  :aria-label="tr('files.hideTree', 'Hide tree')"
                  @click="docTreeOpen = false"
                >
                  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                    <path fill="currentColor" d="M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z" />
                  </svg>
                </button>
              </div>
            </div>

            <div class="creation-wb-doc-tree-list">
              <div v-if="scanning && docFiles.length === 0" class="creation-wb-tree-empty">
                {{ tr('common.loading', 'Scanning…') }}
              </div>
              <div v-else-if="flattenedDocTree.length === 0" class="creation-wb-tree-empty">
                <p>{{ tr('creation.workbench.noDocs', 'No documents yet') }}</p>
                <button type="button" class="btn-secondary creation-wb-empty-cta" @click="openMiniDialog('doc')">
                  + {{ tr('creation.workbench.newDoc', 'New Document') }}
                </button>
              </div>
              <button
                v-for="node in flattenedDocTree"
                :key="node.type + ':' + node.relPath"
                type="button"
                class="creation-wb-tree-row"
                :class="{
                  'is-folder': node.type === 'folder',
                  'is-active': node.type === 'file' && activeDocPath === node.path,
                  'is-pair': node.type === 'file' && pairPath === node.path,
                  'is-dirty': node.type === 'file' && isDocDirty(node.path),
                  'is-status-review': node.type === 'file' && docStatusForRelPath(node.relPath) === 'review',
                  'is-status-final': node.type === 'file' && docStatusForRelPath(node.relPath) === 'final',
                }"
                :style="{ paddingLeft: (8 + node.depth * 14) + 'px' }"
                :title="node.relPath"
                :draggable="node.type === 'file'" @dragstart="dragReference($event, node)"
                @click="onDocTreeClick(node)" @contextmenu="pairWorkspace?.menuFor($event, node)"
              >
                <span v-if="node.type === 'folder'" class="creation-wb-tree-caret" aria-hidden="true">
                  <svg v-if="expandedDocFolders.has(node.relPath)" viewBox="0 0 16 16" width="11" height="11"><path fill="currentColor" d="M3.5 5.5L8 10l4.5-4.5z" /></svg>
                  <svg v-else viewBox="0 0 16 16" width="11" height="11"><path fill="currentColor" d="M5.5 3.5L10 8l-4.5 4.5z" /></svg>
                </span>
                <span v-else class="creation-wb-tree-caret is-spacer" aria-hidden="true"></span>
                <span class="creation-wb-tree-name">{{ node.name }}</span>
                <span
                  v-if="node.type === 'file' && docStatusForRelPath(node.relPath) === 'review'"
                  class="creation-wb-status-dot is-review"
                  :title="tr('creation.docStatus.review', 'In review')"
                  aria-hidden="true"
                ></span>
                <span
                  v-else-if="node.type === 'file' && docStatusForRelPath(node.relPath) === 'final'"
                  class="creation-wb-status-dot is-final"
                  :title="tr('creation.docStatus.final', 'Final')"
                  aria-hidden="true"
                >✓</span>
                <span
                  v-if="node.type === 'file' && isDocDirty(node.path)"
                  class="creation-wb-dirty-dot"
                  aria-hidden="true"
                >●</span>
              </button>
            </div>
          </aside>
          <PaneResizeHandle v-if="docTreeOpen && !isNarrowContainer" pane="previous"
            :controls="docTreeId" :label="tr('creation.workbench.resizeTree', 'Resize document tree')"
            :min-size="170" :max-limit="460" :min-remaining="560" :default-size="220"
            :model-value="docTreeWidth" @update:model-value="resizeDocTree" />

          <!-- Document Canvas -->
          <CreationPairWorkspace ref="pairWorkspace" :key="workspaceResumeKey" :scope="workspaceResumeKey"
            :files="docFiles" :writer="activeDocFile" :canvas="writingCanvas" :visible="activeModality === 'docs' && selectionCopyEnabled"
            :generation="workspaceResumeKey" :is-dirty="isDocDirty" :get-draft="pairDraft"
            @load="loadPair" @write="openWriter" @read-path="pairPath = $event" @focus="pairFocus = $event"
            @pin="writingCanvas?.desk?.ready && writingCanvas.desk.refs.pin($event)">
            <FileCanvasView
              v-if="activeDocFile"
              :file="activeDocFile"
              :markdown-paths="libraryMarkdownPaths"
              :selection-scope="activeModality === 'docs' ? workspaceGeneration : ''"
              :selection-copy-enabled="selectionCopyEnabled"
              :model-session-id="runtimeProvider === 'yeaft' ? sessionId : ''"
              :route-key="routeKey"
              :agent-id="agentId"
              :creation-id="activeCreation?.id || ''"
              :binding-revision="activeBindingRevision"
              :category="activeCategory"
              :doc-status="activeDocStatus"
              :persisted-doc-path="activePersistableDocPath"
              :saving="Boolean(activeDocFile.saving)"
              :auto-save-state="activeDocSaveState"
              :version-apply-in-flight="applyingVersion"
              :show-header="true"
              :show-open-in-files="false"
              :show-promote-folder="false"
              :show-doc-tree-toggle="true"
              :doc-tree-open="docTreeOpen"
              ref="writingCanvas" :workspace-files="workspaceTextFiles" :source-busy="sourceBusy"
              :read-workspace-file="readWorkspaceFileForRefs"
              :current-content-hash="activeDocCurrentHash"
              :external-focus-batch="canvasFocusBatch"
              :resume-view-key="workspaceResumeKey ? workspaceResumeKey + ':canvas' : ''"
              default-doc-mode="edit"
              :resolve-media-url="resolveCreationRelativeMediaUrl"
              :media-url-version="mediaPreviewVersion"
              @toggle-doc-tree="docTreeOpen = !docTreeOpen"
              @retry-read="retryActiveDocRead"
              @update:content="onDocContentUpdate"
              @composition-change="onDocCompositionChange"
              @update:doc-status="onDocStatusChange"
              @save="done => saveDoc({ commentEdit: !!done }).finally(done)"
              @reload-from-disk="reloadActiveDocFromDisk"
              @overwrite-disk="overwriteActiveDocOnDisk"
              @verify-unconfirmed-apply="verifyUnconfirmedApplyOnActiveDoc"
              @apply-doc-version="applyVersionToActiveDoc"
              @snapshot-disk-version="snapshotActiveDocFromDisk"
              @download="downloadFile(activeDocFile)"
              @open-in-files="openFileInFiles(activeDocFile)"
              @open-relative-link="onCanvasRelativeLink"
            />
            <div v-else class="creation-wb-canvas-empty">
              <p>{{ tr('creation.workbench.selectOrCreateDoc', 'Select a document from the tree or create a new one.') }}</p>
              <div class="creation-wb-empty-actions">
                <button
                  v-if="!docTreeOpen && docFiles.length > 0"
                  type="button"
                  class="btn-secondary"
                  @click="docTreeOpen = true"
                >
                  {{ tr('files.showTree', 'Show tree') }}
                </button>
                <button type="button" class="btn-secondary" @click="openMiniDialog('doc')">
                  + {{ tr('creation.workbench.newDoc', 'New Document') }}
                </button>
              </div>
            </div>
          </CreationPairWorkspace>
        </div>

        <!-- ==================== IMAGES PANE ==================== -->
        <div v-show="activeModality === 'images'" class="creation-wb-media-pane" role="tabpanel">
          <!-- Image Canvas Detail View (navigation merged into FileCanvasView toolbar) -->
          <div v-if="activeImageFile" class="creation-wb-media-detail">
            <div class="creation-wb-media-canvas-host">
              <FileCanvasView
                :file="activeImageFile"
                :route-key="routeKey"
                :agent-id="agentId"
                :creation-id="activeCreation?.id || ''"
                :category="activeCategory"
                :saving="false"
                :show-header="true"
                :show-open-in-files="false"
                :show-promote-folder="false"
                :media-nav="{ index: activeImageIndex, total: imageFiles.length, title: activeImageFile.name }"
                @media-back="selectedImagePath = ''"
                @media-prev="selectImageAt(activeImageIndex - 1)"
                @media-next="selectImageAt(activeImageIndex + 1)"
                @download="downloadFile(activeImageFile)"
                @open-in-files="openFileInFiles(activeImageFile)"
                @media-load="onMediaLoad"
                @media-error="onMediaError"
              />
            </div>
          </div>

          <!-- Image Grid View -->
          <div v-else class="creation-wb-media-grid-wrap">
            <div class="creation-wb-media-toolbar">
              <span class="creation-wb-media-summary">
                {{ imageFiles.length }} {{ tr('creation.workbench.images', 'Images') }}
              </span>
              <button
                type="button"
                class="btn-secondary creation-wb-upload-btn"
                :disabled="uploading"
                @click="triggerMediaUpload('images')"
              >
                {{ uploading ? tr('creation.workbench.uploading', 'Uploading…') : tr('creation.workbench.uploadImages', 'Upload Images') }}
              </button>
            </div>

            <div v-if="imageFiles.length === 0" class="creation-wb-canvas-empty">
              <p>{{ tr('creation.workbench.noImages', 'No images in this workspace yet.') }}</p>
              <button type="button" class="btn-secondary" @click="triggerMediaUpload('images')">
                {{ tr('creation.workbench.uploadImages', 'Upload Images') }}
              </button>
            </div>

            <div v-else class="creation-wb-media-grid">
              <button
                v-for="(img, idx) in imageFiles"
                :key="img.path"
                type="button"
                class="creation-wb-image-card"
                :title="img.relPath"
                @click="selectImageAt(idx)"
              >
                <div class="creation-wb-image-thumb">
                  <div v-if="img.isSvg && img.svgText !== null" class="creation-wb-thumb-svg">
                    <SvgPreview :content="img.svgText" :name="img.name" :interactive="false" />
                  </div>
                  <img
                    v-else-if="img.previewUrl"
                    :src="img.previewUrl"
                    :alt="img.name"
                    loading="lazy"
                  />
                  <span v-else-if="img.thumbError" class="creation-wb-thumb-fallback">{{ tr('creation.workbench.previewUnavailable', 'No preview') }}</span>
                  <span v-else class="creation-wb-thumb-loading">{{ tr('common.loading', 'Loading…') }}</span>
                </div>
                <div class="creation-wb-media-meta">
                  <span class="creation-wb-media-name">{{ img.name }}</span>
                  <span v-if="img.size" class="creation-wb-media-size">{{ formatSize(img.size) }}</span>
                </div>
              </button>
            </div>
          </div>
        </div>

        <!-- ==================== VIDEOS PANE ==================== -->
        <div v-show="activeModality === 'videos'" class="creation-wb-media-pane" role="tabpanel">
          <!-- Video Canvas Detail View (navigation merged into FileCanvasView toolbar) -->
          <div v-if="activeVideoFile" class="creation-wb-media-detail">
            <div class="creation-wb-media-canvas-host">
              <FileCanvasView
                :file="activeVideoFile"
                :route-key="routeKey"
                :agent-id="agentId"
                :creation-id="activeCreation?.id || ''"
                :category="activeCategory"
                :saving="false"
                :show-header="true"
                :show-open-in-files="false"
                :show-promote-folder="false"
                :media-nav="{ index: activeVideoIndex, total: videoFiles.length, title: activeVideoFile.name }"
                @media-back="selectedVideoPath = ''"
                @media-prev="selectVideoAt(activeVideoIndex - 1)"
                @media-next="selectVideoAt(activeVideoIndex + 1)"
                @download="downloadFile(activeVideoFile)"
                @open-in-files="openFileInFiles(activeVideoFile)"
                @media-load="onMediaLoad"
                @media-error="onMediaError"
              />
            </div>
          </div>

          <!-- Video Grid View -->
          <div v-else class="creation-wb-media-grid-wrap">
            <div class="creation-wb-media-toolbar">
              <span class="creation-wb-media-summary">
                {{ videoFiles.length }} {{ tr('creation.workbench.videos', 'Videos') }}
              </span>
              <button
                type="button"
                class="btn-secondary creation-wb-upload-btn"
                :disabled="uploading"
                @click="triggerMediaUpload('videos')"
              >
                {{ uploading ? tr('creation.workbench.uploading', 'Uploading…') : tr('creation.workbench.uploadVideos', 'Upload Videos') }}
              </button>
            </div>

            <div v-if="videoFiles.length === 0" class="creation-wb-canvas-empty">
              <p>{{ tr('creation.workbench.noVideos', 'No videos in this workspace yet.') }}</p>
              <button type="button" class="btn-secondary" @click="triggerMediaUpload('videos')">
                {{ tr('creation.workbench.uploadVideos', 'Upload Videos') }}
              </button>
            </div>

            <div v-else class="creation-wb-video-grid">
              <button
                v-for="(vid, idx) in videoFiles"
                :key="vid.path"
                type="button"
                class="creation-wb-video-card"
                :title="vid.relPath"
                @click="selectVideoAt(idx)"
              >
                <div class="creation-wb-video-poster" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="28" height="28">
                    <path fill="currentColor" d="M8 5v14l11-7z" />
                  </svg>
                </div>
                <div class="creation-wb-media-meta">
                  <span class="creation-wb-media-name">{{ vid.name }}</span>
                  <span class="creation-wb-media-sub">{{ vid.relPath }}</span>
                  <span v-if="vid.size" class="creation-wb-media-size">{{ formatSize(vid.size) }}</span>
                </div>
              </button>
            </div>
          </div>
        </div>

        <!-- ==================== SOURCES PANE ==================== -->
        <div v-show="activeModality === 'sources'" class="creation-wb-media-pane" role="tabpanel">
          <div class="creation-wb-media-grid-wrap">
            <div class="creation-wb-media-toolbar">
              <span class="creation-wb-media-summary">
                {{ tr('creation.workbench.sourcesSummary', 'sources/ · {count} files', { count: sourceFiles.length }) }}
              </span>
              <div class="creation-wb-sources-actions">
                <button
                  type="button"
                  class="btn-secondary creation-wb-upload-btn"
                  :disabled="uploading"
                  @click="triggerMediaUpload('sources')"
                >
                  {{ uploading ? tr('creation.workbench.uploading', 'Uploading…') : tr('creation.workbench.uploadSourceFiles', 'Upload files') }}
                </button>
                <button
                  type="button"
                  class="btn-secondary creation-wb-upload-btn"
                  :disabled="importingFolder || !canImportSourceFolder"
                  @click="openSourceFolderPicker"
                >
                  {{ importingFolder
                    ? tr('creation.workbench.importingFolder', 'Importing folder…')
                    : tr('creation.workbench.importSourceFolder', 'Import local folder to sources/') }}
                </button>
              </div>
            </div>

            <p v-if="flattenedSourceTree.length && runtimeProvider === 'yeaft'" class="creation-wb-source-context-hint">
              {{ tr('creation.workbench.sourcesContextHint', 'Session chat does not load every source automatically. Reference a file to send its location with your message.') }}
            </p>
            <div v-if="flattenedSourceTree.length === 0" class="creation-wb-canvas-empty">
              <p>{{ tr('creation.workbench.noSources', 'No reference files in sources/ yet. Upload files or import a local folder for AI to reference.') }}</p>
              <div class="creation-wb-empty-actions">
                <button
                  type="button"
                  class="btn-secondary"
                  :disabled="uploading"
                  @click="triggerMediaUpload('sources')"
                >
                  {{ tr('creation.workbench.uploadSourceFiles', 'Upload files') }}
                </button>
                <button
                  type="button"
                  class="btn-secondary"
                  :disabled="importingFolder || !canImportSourceFolder"
                  @click="openSourceFolderPicker"
                >
                  {{ tr('creation.workbench.importSourceFolder', 'Import local folder to sources/') }}
                </button>
              </div>
            </div>

            <div v-else class="creation-wb-sources-list">
              <div
                v-for="node in flattenedSourceTree"
                :key="node.type + ':' + node.relPath"
                class="creation-wb-source-row"
                :class="{ 'is-folder': node.type === 'folder', 'is-confirming': pendingDeleteSourcePath === node.path }"
                :style="{ paddingLeft: (10 + node.depth * 18) + 'px' }"
              >
                <button
                  type="button"
                  class="creation-wb-source-main"
                  :title="node.relPath"
                  @click="onSourceRowClick(node)"
                >
                  <span v-if="node.type === 'folder'" class="creation-wb-source-caret" aria-hidden="true">
                    <svg v-if="expandedSourceFolders.has(node.relPath)" viewBox="0 0 16 16" width="11" height="11"><path fill="currentColor" d="M3.5 5.5L8 10l4.5-4.5z" /></svg>
                    <svg v-else viewBox="0 0 16 16" width="11" height="11"><path fill="currentColor" d="M5.5 3.5L10 8l-4.5 4.5z" /></svg>
                  </span>
                  <span v-else class="creation-wb-source-caret" aria-hidden="true"></span>

                  <span v-if="node.type === 'folder'" class="creation-wb-source-icon is-folder" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="14" height="14">
                      <path fill="currentColor" d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z" />
                    </svg>
                  </span>
                  <span v-else class="creation-wb-source-icon" aria-hidden="true">{{ sourceExtLabel(node.ext) }}</span>

                  <span class="creation-wb-source-info">
                    <span class="creation-wb-source-name">{{ node.name }}</span>
                    <span class="creation-wb-source-meta">
                      <template v-if="node.type === 'folder'">
                        {{ tr('creation.workbench.sourceFolderFiles', '{count} files', { count: node.fileCount }) }}<template v-if="node.totalSize"> · {{ formatSize(node.totalSize) }}</template>
                      </template>
                      <template v-else>
                        {{ node.sourceRelPath }}<template v-if="node.size"> · {{ formatSize(node.size) }}</template>
                      </template>
                    </span>
                  </span>
                </button>

                <div class="creation-wb-source-row-actions">
                  <template v-if="pendingDeleteSourcePath === node.path">
                    <button
                      type="button"
                      class="creation-wb-source-confirm-btn"
                      :disabled="deletingSourcePath === node.path"
                      @click.stop="confirmDeleteSource(node)"
                    >
                      {{ deletingSourcePath === node.path
                        ? tr('creation.workbench.deleting', 'Deleting…')
                        : tr('creation.workbench.confirmDelete', 'Confirm delete') }}
                    </button>
                    <button
                      type="button"
                      class="creation-wb-source-cancel-btn"
                      :disabled="deletingSourcePath === node.path"
                      @click.stop="cancelDeleteSource"
                    >
                      {{ tr('common.cancel', 'Cancel') }}
                    </button>
                  </template>
                  <template v-else>
                    <button
                      v-if="node.type === 'file' && runtimeProvider === 'yeaft' && sessionId"
                      type="button"
                      class="btn-ghost creation-wb-source-reference"
                      @click.stop="referenceSource(node)"
                    >{{ tr('creation.canvas.quoteToSession', 'Quote to session') }}</button>
                    <button
                      v-if="node.type === 'file'"
                      type="button"
                      class="creation-wb-icon-btn is-sm"
                      :title="tr('creation.workbench.downloadSource', 'Download')"
                      :aria-label="tr('creation.workbench.downloadSource', 'Download')"
                      @click.stop="downloadFile(node)"
                    >
                      <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                        <path fill="currentColor" d="M5 20h14v-2H5v2zm7-18v12.17l3.59-3.58L17 12l-5 5-5-5 1.41-1.41L11 14.17V2h1z" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class="creation-wb-icon-btn is-sm creation-wb-source-delete-btn"
                      :title="tr('creation.workbench.deleteSource', 'Delete source')"
                      :aria-label="tr('creation.workbench.deleteSource', 'Delete source')"
                      :disabled="Boolean(deletingSourcePath)"
                      @click.stop="requestDeleteSource(node)"
                    >
                      <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                        <path fill="currentColor" d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z" />
                      </svg>
                    </button>
                  </template>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Shared CreationCreateModal -->
      <CreationCreateModal
        :visible="createModalOpen"
        :initial-agent-id="agentId"
        :initial-session-mode="sessionId ? 'existing' : 'new'"
        :initial-session-id="sessionId"
        @close="createModalOpen = false"
        @created="onCreationCreated"
      />

      <!-- Import Local Folder into sources/ Dialog -->
      <FolderPickerDialog
        v-if="sourceFolderPickerOpen"
        :state="sourceFolderPickerState"
        @navigate="loadSourceFolderPickerDir"
        @edit-path="sourceFolderPickerEditPath"
        @confirm="confirmSourceFolderPicker"
        @close="closeSourceFolderPicker"
      />
    </div>
  `,
  setup(props) {
    const chatStore = useChatStore();
    const auth = useAuthStore();
    const browserOwnerId = Vue.computed(() => auth.isAuthenticated ? auth.userId : null);
    const routeResumeKey = Vue.computed(() => creationResumeKey(browserOwnerId.value, 'route', props.workspaceGeneration || props.routeKey));
    const workspaceResumeKey = Vue.ref('');
    const canvasFocusBatch = Vue.ref(null);
    let canvasFocusSeq = 0;
    const sessionGenBanner = Vue.ref(null);
    let pendingResume = null;
    const liveStore = Vue.inject('workbench-store', null) || chatStore;
    const creationsStore = useCreationsStore();
    const docVersionsStore = (() => { try { return useCreationDocVersionsStore(); } catch { return null; } })();
    const instance = Vue.getCurrentInstance();

    const tr = (key, fallback, params) => {
      const translated = instance?.proxy?.$t?.(key, params);
      let text = (translated && translated !== key) ? translated : (fallback || key);
      if (params && typeof params === 'object') {
        for (const [k, v] of Object.entries(params)) {
          text = text.replaceAll(`{${k}}`, String(v ?? ''));
        }
      }
      return text;
    };

    const rootEl = Vue.ref(null);
    const addMenuWrap = Vue.ref(null);
    const moreMenuWrap = Vue.ref(null);
    const uploadInputRef = Vue.ref(null);
    const miniDialogInputRef = Vue.ref(null);

    const activeCreation = Vue.ref(null);
    const activeRootDir = Vue.ref('');
    const showingSwitcher = Vue.ref(false);
    const loadingCreations = Vue.ref(false);
    const bindingFolder = Vue.ref(false);
    const onboardingError = Vue.ref('');
    const createModalOpen = Vue.ref(false);

    const activeModality = Vue.ref('docs');
    const docTreeOpen = Vue.ref(true);
    const docTreeId = `creation-doc-tree-${instance?.uid}`;
    const docTreeKey = Vue.computed(() => creationResumeKey(browserOwnerId.value, 'doc-tree'));
    const docTreeWidth = Vue.ref(220);
    Vue.watch(docTreeKey, key => {
      const width = readCreationResume(key)?.width;
      docTreeWidth.value = Number.isInteger(width) && width >= 170 && width <= 460 ? width : 220;
    }, { immediate: true });
    function resizeDocTree(width) {
      docTreeWidth.value = width;
      writeCreationResume(docTreeKey.value, { width });
    }
    const isNarrowContainer = Vue.ref(false);
    const addMenuOpen = Vue.ref(false);
    const moreMenuOpen = Vue.ref(false);
    const scanning = Vue.ref(false);
    const uploading = Vue.ref(false);
    const importingFolder = Vue.ref(false);
    const uploadTargetSubdir = Vue.ref('images');

    const canImportSourceFolder = Vue.computed(() => {
      if (!activeCreation.value?.id || !props.agentId) return false;
      const agent = (Array.isArray(chatStore.agents) ? chatStore.agents : []).find((a) => a && a.id === props.agentId);
      return Boolean(agent?.online && Array.isArray(agent.capabilities) && agent.capabilities.includes('creation_import_source_folder'));
    });

    // Import local folder to <rootDir>/sources/ picker state
    const sourceFolderPickerOpen = Vue.ref(false);
    const sourceFolderPickerPath = Vue.ref('');
    const sourceFolderPickerDraft = Vue.ref('');
    const sourceFolderPickerEntries = Vue.ref([]);
    const sourceFolderPickerLoading = Vue.ref(false);
    const sourceFolderPickerLoaded = Vue.ref(false);
    const sourceFolderPickerError = Vue.ref('');
    const sourceFolderPickerErrorDetail = Vue.ref('');
    let sourceFolderPickerTimer = null;
    let sourceFolderPickerRequestId = null;
    let sourceFolderPickerRequestSeq = 0;
    let sourceFolderPickerCtx = null;

    const canConfirmSourceFolderPicker = () => Boolean(
      sourceFolderPickerOpen.value
      && sourceFolderPickerCtx
      && sourceFolderPickerPath.value
      && sourceFolderPickerLoaded.value
      && !sourceFolderPickerLoading.value
      && !sourceFolderPickerError.value
      && sourceFolderPickerDraft.value === sourceFolderPickerPath.value
    );

    const sourceFolderPickerState = Vue.computed(() => ({
      path: sourceFolderPickerPath.value,
      draft: sourceFolderPickerDraft.value,
      entries: sourceFolderPickerEntries.value,
      loading: sourceFolderPickerLoading.value,
      error: sourceFolderPickerError.value,
      errorDetail: sourceFolderPickerErrorDetail.value,
      canConfirm: canConfirmSourceFolderPicker(),
    }));

    const invalidateSourceFolderPickerRequest = () => {
      sourceFolderPickerRequestId = null;
      if (sourceFolderPickerTimer) clearTimeout(sourceFolderPickerTimer);
      sourceFolderPickerTimer = null;
    };

    const closeSourceFolderPicker = () => {
      sourceFolderPickerOpen.value = false;
      sourceFolderPickerCtx = null;
      invalidateSourceFolderPickerRequest();
    };

    const failSourceFolderPicker = (error, detail = '') => {
      invalidateSourceFolderPickerRequest();
      sourceFolderPickerLoading.value = false;
      sourceFolderPickerLoaded.value = false;
      sourceFolderPickerError.value = error;
      sourceFolderPickerErrorDetail.value = detail;
    };

    const requestSourceFolderPickerDir = (dirPath, retry = false) => {
      const agentId = sourceFolderPickerCtx?.agentId || props.agentId;
      invalidateSourceFolderPickerRequest();
      if (!agentId || typeof liveStore?.sendWsMessage !== 'function') {
        failSourceFolderPicker('unavailable');
        return;
      }
      const reqId = `creation-tab-source-picker-${Date.now()}-${++sourceFolderPickerRequestSeq}`;
      sourceFolderPickerRequestId = reqId;
      try {
        const sent = liveStore.sendWsMessage({
          type: 'list_directory',
          conversationId: '_workdir_picker',
          directoryPickerScope: 'agent',
          requestId: reqId,
          agentId,
          dirPath,
        });
        if (sent === false) {
          failSourceFolderPicker('unavailable');
          return;
        }
      } catch {
        failSourceFolderPicker('unavailable');
        return;
      }
      sourceFolderPickerTimer = setTimeout(() => {
        if (!sourceFolderPickerOpen.value || sourceFolderPickerRequestId !== reqId) return;
        if (retry) {
          failSourceFolderPicker('timeout');
        } else {
          requestSourceFolderPickerDir(dirPath, true);
        }
      }, 5000);
    };

    const loadSourceFolderPickerDir = (dirPath) => {
      const normalized = /^[a-z]:$/i.test(String(dirPath || '')) ? `${dirPath}\\` : String(dirPath || '');
      sourceFolderPickerPath.value = normalized;
      sourceFolderPickerDraft.value = normalized;
      sourceFolderPickerLoading.value = true;
      sourceFolderPickerLoaded.value = false;
      sourceFolderPickerError.value = '';
      sourceFolderPickerErrorDetail.value = '';
      sourceFolderPickerEntries.value = [];
      requestSourceFolderPickerDir(normalized);
    };

    const openSourceFolderPicker = () => {
      addMenuOpen.value = false;
      if (importingFolder.value || !canImportSourceFolder.value || !activeCreation.value?.id) return;
      sourceFolderPickerCtx = {
        opCtx: captureOp(activeRootDir.value),
        agentId: props.agentId,
        creationId: activeCreation.value.id,
      };
      sourceFolderPickerOpen.value = true;
      const agentRecord = (Array.isArray(chatStore.agents) ? chatStore.agents : []).find((a) => a.id === props.agentId);
      const initialDir = agentRecord?.workDir || props.workDir || '';
      loadSourceFolderPickerDir(initialDir);
    };

    const sourceFolderPickerEditPath = (path) => {
      sourceFolderPickerDraft.value = path;
    };

    const handleSourceFolderPickerMessage = (event) => {
      const msg = event?.detail;
      if (!msg || msg.type !== 'directory_listing' || msg.conversationId !== '_workdir_picker') return;
      const expectedAgentId = sourceFolderPickerCtx?.agentId || props.agentId;
      if (
        !sourceFolderPickerOpen.value
        || !sourceFolderPickerRequestId
        || msg.requestId !== sourceFolderPickerRequestId
        || (msg.agentId != null && msg.agentId !== expectedAgentId)
      ) return;
      if (msg.error || !Array.isArray(msg.entries) || typeof msg.dirPath !== 'string') {
        failSourceFolderPicker('loadFailed', typeof msg.error === 'string' ? msg.error : '');
        return;
      }
      invalidateSourceFolderPickerRequest();
      sourceFolderPickerLoading.value = false;
      sourceFolderPickerLoaded.value = true;
      sourceFolderPickerEntries.value = msg.entries
        .filter((e) => e?.type === 'directory' && typeof e.name === 'string')
        .sort((a, b) => a.name.localeCompare(b.name));
      if (sourceFolderPickerDraft.value === sourceFolderPickerPath.value) {
        sourceFolderPickerDraft.value = msg.dirPath;
      }
      sourceFolderPickerPath.value = msg.dirPath;
    };

    const confirmSourceFolderPicker = async () => {
      const ctx = sourceFolderPickerCtx;
      if (!canConfirmSourceFolderPicker() || !ctx || importingFolder.value) return;
      if (disposed || isDeactivated || !isOpCurrent(ctx.opCtx) || activeCreation.value?.id !== ctx.creationId) {
        closeSourceFolderPicker();
        return;
      }
      const picked = sourceFolderPickerPath.value;
      closeSourceFolderPicker();
      importingFolder.value = true;
      try {
        const res = await creationsStore.importSourceFolder(ctx.agentId, ctx.creationId, picked);
        if (disposed || isDeactivated || !isOpCurrent(ctx.opCtx) || activeCreation.value?.id !== ctx.creationId) return;
        const dest = res?.imported?.destRelPath || 'sources/';
        const count = res?.imported?.copiedFiles ?? 0;
        showFeedback(true, tr('creation.workbench.importedFolder', 'Imported to {dest} ({count} files)', { dest, count }));
        await refreshWorkspace();
      } catch (err) {
        if (disposed || isDeactivated || !isOpCurrent(ctx.opCtx) || activeCreation.value?.id !== ctx.creationId) return;
        showFeedback(false, err?.message || tr('creation.workbench.importFolderFailed', 'Failed to import folder'));
      } finally {
        importingFolder.value = false;
      }
    };
    const feedback = Vue.ref(null);
    let feedbackTimer = null;

    const miniDialog = Vue.reactive({
      visible: false,
      mode: 'doc',
      name: '',
      submitting: false,
    });

    const docFiles = Vue.ref([]);
    const imageFiles = Vue.ref([]);
    const videoFiles = Vue.ref([]);
    const sourceFiles = Vue.ref([]);
    const sourceDirs = Vue.ref([]);
    const expandedDocFolders = Vue.reactive(new Set());
    const expandedSourceFolders = Vue.reactive(new Set());
    const pendingDeleteSourcePath = Vue.ref('');
    const deletingSourcePath = Vue.ref('');
    const probedPathsThisVisit = new Set();
    const pendingLocalReprobes = new Set();
    let visitEpoch = 0;
    const resetDocProbes = () => {
      visitEpoch += 1;
      probedPathsThisVisit.clear();
      pendingLocalReprobes.clear();
    };

    // Only older hosts without a store draft API need component-owned buffers.
    const fallbackDrafts = Vue.reactive(new Map());
    const hasStoreDrafts = typeof creationsStore.getOrCreateDocDraft === 'function'
      || typeof creationsStore.getDocDraft === 'function';
    const activeDocPath = Vue.ref('');
    const selectedImagePath = Vue.ref('');
    const selectedVideoPath = Vue.ref('');
    const mediaPreviewVersion = Vue.ref(0);

    const makeDraftKey = (rootDir, docPath) => (
      `${normalizePath(rootDir)}::${normalizePath(docPath)}`
    );
    const fallbackKey = (agentId, rootDir, docPath) => JSON.stringify([agentId, makeDraftKey(rootDir, docPath)]);

    const getDraft = (rootDir, docPath, agentId = props.agentId) => {
      if (typeof creationsStore.getDocDraft === 'function') {
        return creationsStore.getDocDraft(agentId, rootDir, docPath);
      }
      if (hasStoreDrafts) return creationsStore.getOrCreateDocDraft?.(agentId, rootDir, docPath);
      return fallbackDrafts.get(fallbackKey(agentId, rootDir, docPath));
    };

    const getOrCreateDraft = (agentId, rootDir, docPath, initial) => {
      if (typeof creationsStore.getOrCreateDocDraft === 'function') {
        return creationsStore.getOrCreateDocDraft?.(agentId, rootDir, docPath, initial);
      }
      const existing = getDraft(rootDir, docPath, agentId);
      if (existing) return existing;
      if (hasStoreDrafts) {
        // Legacy stores can publish the initial buffer once; never mirror edits.
        creationsStore.setDocDraft?.(agentId, rootDir, docPath, initial);
      } else {
        fallbackDrafts.set(fallbackKey(agentId, rootDir, docPath), initial);
      }
      return getDraft(rootDir, docPath, agentId);
    };

    const dirtyDrafts = (rootDir = null) => {
      const agentId = props.agentId;
      if (!hasStoreDrafts) {
        return Array.from(fallbackDrafts.values()).filter(draft => draft.agentId === agentId
          && draft.isDirty && (!rootDir || normalizePath(draft.rootDir) === normalizePath(rootDir)));
      }
      return (creationsStore.listDirtyDocDrafts?.(agentId, rootDir) || []).map(item => {
        const draft = item.draft || item;
        return { path: item.filePath || draft.path, name: draft.name, relPath: draft.relPath };
      });
    };

    const isDocDirty = (docPath, rootDir = activeRootDir.value) => (
      Boolean(rootDir && docPath && getDraft(rootDir, docPath)?.isDirty)
    );

    // Dynamic getter-backed route object so `workDir` always reflects `activeRootDir || props.workDir`
    const dynamicRoute = {
      get routeKey() { return props.routeKey; },
      get runtimeProvider() { return props.runtimeProvider; },
      get agentId() { return props.agentId; },
      get sessionId() { return props.sessionId; },
      get workItemId() { return props.workItemId; },
      get conversationId() { return props.conversationId; },
      get workDir() { return activeRootDir.value || props.workDir; },
      get workspaceGeneration() { return props.workspaceGeneration; },
      get workspaceLocked() { return false; },
    };
    const wbStore = createRouteBoundWorkbenchStore(liveStore, dynamicRoute);

    // Request correlation map (strictly scoped to CreationTab's own unique requestIds)
    const pendingRequests = new Map();
    let reqSeq = 0;
    let scanGeneration = 0;
    let activationEpoch = 0;
    let workspaceEpoch = 0;
    let modalContext = null;
    let uploadPickerContext = null;
    let disposed = false;
    let isDeactivated = false;
    let registeredRouteKey = '';
    let pendingActivation = null;
    let refreshTimer = null;
    let lastHandledTargetSeq = 0;
    let lastConsumedTargetSeq = 0;
    let containerResizeObserver = null;
    const localBlobUrls = new Set();

    const currentAgentId = Vue.computed(() => props.agentId);
    const unregisterTabRoute = () => {
      if (!registeredRouteKey) return;
      creationsStore.unregisterCreationTabRoute?.(registeredRouteKey);
      registeredRouteKey = '';
    };
    const registerTabRoute = () => {
      unregisterTabRoute();
      if (disposed || !props.routeKey) return;
      registeredRouteKey = props.routeKey;
      creationsStore.registerCreationTabRoute?.(registeredRouteKey, {
        agentId: currentAgentId.value,
        sessionId: props.sessionId,
        workspaceGeneration: props.workspaceGeneration,
      });
    };

    const captureRoute = () => ({
      ownerId: browserOwnerId.value,
      agentId: props.agentId,
      sessionId: props.sessionId,
      routeKey: props.routeKey,
      gen: props.workspaceGeneration,
      liveRouteKey: workbenchRouteKey(liveStore.activeSessionRoute),
    });

    const isRouteCurrent = ctx => !disposed && ctx.ownerId === browserOwnerId.value
      && ctx.agentId === props.agentId && ctx.sessionId === props.sessionId
      && ctx.routeKey === props.routeKey && ctx.gen === props.workspaceGeneration
      && ctx.liveRouteKey === workbenchRouteKey(liveStore.activeSessionRoute);

    const captureOp = (dirPath = activeRootDir.value) => Object.freeze({
      ...captureRoute(),
      epoch: workspaceEpoch,
      creationId: activeCreation.value?.id || '',
      bindingRevision: activeBindingRevision.value || '',
      rootDir: activeRootDir.value,
      dirPath,
    });

    const isOpCurrent = ctx => isRouteCurrent(ctx)
      && ctx.epoch === workspaceEpoch && ctx.rootDir === activeRootDir.value
      && ctx.creationId === (activeCreation.value?.id || '')
      && (!ctx.bindingRevision || ctx.bindingRevision === (activeBindingRevision.value || ''));

    const revokeLocalBlobUrl = (url) => {
      if (typeof url === 'string' && localBlobUrls.has(url)) {
        localBlobUrls.delete(url);
        try { URL.revokeObjectURL(url); } catch {}
      }
    };

    const revokeAllLocalBlobUrls = () => {
      for (const url of localBlobUrls) {
        try { URL.revokeObjectURL(url); } catch {}
      }
      localBlobUrls.clear();
    };

    const nextReqId = (prefix) => (
      `creation-wb-${prefix}-${Date.now()}-${++reqSeq}-${Math.random().toString(36).slice(2, 7)}`
    );

    const showFeedback = (ok, message) => {
      if (feedbackTimer) clearTimeout(feedbackTimer);
      feedback.value = { ok, message };
      feedbackTimer = setTimeout(() => { feedback.value = null; }, 4500);
    };

    const sendCorrelatedRequest = (payload, { timeoutMs = 20000, opCtx = captureOp() } = {}) => {
      if (!isOpCurrent(opCtx) || !opCtx.creationId) return Promise.reject(new Error('Creation workspace is no longer current'));
      const requestId = nextReqId(payload.type || 'req');
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRequests.delete(requestId);
          reject(new Error(`Request ${payload.type} timed out`));
        }, timeoutMs);

        const entry = { requestId, type: payload.type, resolve, reject, timer };
        pendingRequests.set(requestId, entry);

        const sent = wbStore.sendWsMessage({
          ...payload,
          creationId: opCtx.creationId,
          requestId,
          conversationId: props.conversationId || '_explorer',
          agentId: opCtx.agentId,
          workDir: opCtx.rootDir,
          _clientId: liveStore.clientId,
        });

        if (sent === false) {
          clearTimeout(timer);
          pendingRequests.delete(requestId);
          reject(new Error('WebSocket unavailable'));
        }
      });
    };

    const handleWorkbenchMessage = (event) => {
      const msg = event?.detail;
      if (!msg || disposed) return;
      if (!msg.requestId || !pendingRequests.has(msg.requestId)) return;

      const pending = pendingRequests.get(msg.requestId);
      pendingRequests.delete(msg.requestId);
      clearTimeout(pending.timer);
      pending.resolve(msg);
    };

    // ==================== Computed Views ====================
    const agentCreations = Vue.computed(() => (
      creationsStore.creationsForAgent(props.agentId) || []
    ));

    const showOnboarding = Vue.computed(() => (
      !activeRootDir.value || showingSwitcher.value
    ));

    const activeTitle = Vue.computed(() => {
      if (activeCreation.value?.title) return activeCreation.value.title;
      const norm = normalizePath(activeRootDir.value);
      return norm.split('/').filter(Boolean).pop() || tr('creation.workbench.onboardingTitle', 'Creation Workspace');
    });

    const activeCategory = Vue.computed(() => resolveCreationCategory(activeCreation.value));
    // Empty media views stay out of the topbar unless they are the point of the
    // Creation or currently open; "+" still uploads media, which reveals them.
    const showImagesTab = Vue.computed(() => imageFiles.value.length > 0
      || activeModality.value === 'images' || activeCategory.value === 'media');
    const showVideosTab = Vue.computed(() => videoFiles.value.length > 0
      || activeModality.value === 'videos' || activeCategory.value === 'media');
    const activeBindingRevision = Vue.computed(() => (
      activeCreation.value?.workspaceBindingRevision
      || activeCreation.value?.incarnation
      || activeCreation.value?.createdAt
      || ''
    ));
    const applyingVersion = Vue.ref(false);

    const activeSwatchClass = Vue.computed(() => {
      const cat = CREATION_CATEGORIES.find((c) => c.id === activeCategory.value);
      return cat ? cat.swatchClass : kindSwatchClass(activeCreation.value?.kind);
    });

    const docStatusForRelPath = (relPath) => {
      const cid = activeCreation.value?.id;
      if (!cid || !isPersistableDocPath(relPath) || typeof creationsStore.getDocState !== 'function') return 'draft';
      return creationsStore.getDocState(props.agentId, cid, relPath)?.status || 'draft';
    };

    const activePersistableDocPath = Vue.computed(() => {
      const rel = activeDocFile.value?.relPath || '';
      return isPersistableDocPath(rel) ? rel : '';
    });

    const activeDocStatus = Vue.computed(() => {
      const rel = activePersistableDocPath.value;
      return rel ? docStatusForRelPath(rel) : 'draft';
    });

    const onDocStatusChange = async (nextStatus) => {
      const cid = activeCreation.value?.id;
      const rel = activePersistableDocPath.value;
      if (!cid || !rel || typeof creationsStore.setDocState !== 'function') return;
      try {
        await creationsStore.setDocState(props.agentId, cid, rel, nextStatus);
      } catch (err) {
        showFeedback(false, err?.message || tr('creation.workbench.saveFailed', 'Failed to update status'));
      }
    };

    const toggleAddMenu = () => {
      moreMenuOpen.value = false;
      addMenuOpen.value = !addMenuOpen.value;
    };

    const toggleMoreMenu = () => {
      addMenuOpen.value = false;
      moreMenuOpen.value = !moreMenuOpen.value;
    };

    const onMoreRefresh = () => {
      moreMenuOpen.value = false;
      refreshWorkspace();
    };

    const onMoreOpenInFiles = () => {
      moreMenuOpen.value = false;
      openWorkspaceInFiles();
    };

    const onMoreSwitchCreation = () => {
      moreMenuOpen.value = false;
      showCreationSwitcher();
    };

    const onChangeCategory = async (categoryId) => {
      const cid = activeCreation.value?.id;
      if (!cid || !categoryId || categoryId === activeCategory.value) {
        moreMenuOpen.value = false;
        return;
      }
      moreMenuOpen.value = false;
      try {
        const updated = await creationsStore.updateCreation(props.agentId, cid, { category: categoryId });
        if (activeCreation.value && activeCreation.value.id === cid) {
          activeCreation.value = { ...activeCreation.value, ...(updated || {}), category: categoryId };
        }
      } catch (err) {
        showFeedback(false, err?.message || tr('creation.workbench.saveFailed', 'Failed to update category'));
      }
    };

    const docTree = Vue.computed(() => buildDocTree(docFiles.value, activeRootDir.value));
    const libraryMarkdownPaths = Vue.computed(() => [...docFiles.value, ...sourceFiles.value]
      .map(file => file.relPath).filter(path => /\.(md|markdown|mdx)$/i.test(path)));
    const flattenedDocTree = Vue.computed(() => flattenDocTree(docTree.value, expandedDocFolders));
    const sourceTree = Vue.computed(() => buildSourceTree(sourceFiles.value, sourceDirs.value, activeRootDir.value));
    const flattenedSourceTree = Vue.computed(() => flattenDocTree(sourceTree.value, expandedSourceFolders));

    const activeDocDraft = Vue.computed(() => {
      if (!activeRootDir.value || !activeDocPath.value) return null;
      return getDraft(activeRootDir.value, activeDocPath.value) || null;
    });
    // Expose the workspace's loaded documents as a view, not a second buffer cache.
    const docDrafts = Vue.computed(() => {
      const rootDir = activeRootDir.value;
      const drafts = new Map();
      if (rootDir) {
        for (const file of docFiles.value) {
          const draft = getDraft(rootDir, file.path);
          if (draft) drafts.set(makeDraftKey(rootDir, file.path), draft);
        }
      }
      return drafts;
    });
    const activeDocFile = activeDocDraft;
    const activeDocSaveState = Vue.computed(() => {
      const draft = activeDocDraft.value;
      if (!draft?.loaded || draft.isBinary || draft.loading) return '';
      if (draft.diskChangedToBinary || draft.diskChangedOnDisk || draft.unconfirmedApply || draft.bindingMismatch) return 'conflict';
      if (draft.saving || (draft.unconfirmedSave && draft.probingDisk)) return 'saving';
      if (!draft.isDirty && !draft.composingCount) return 'saved';
      if (liveStore.connectionState !== 'connected') return 'offline';
      return draft.saveError ? 'failed' : 'pending';
    });

    const activeImageIndex = Vue.computed(() => (
      selectedImagePath.value
        ? imageFiles.value.findIndex(item => item.path === selectedImagePath.value)
        : -1
    ));

    const activeImageFile = Vue.computed(() => {
      const idx = activeImageIndex.value;
      if (idx < 0 || idx >= imageFiles.value.length) return null;
      const item = imageFiles.value[idx];
      if (!item) return null;
      if (item.isSvg) {
        return {
          ...item,
          fileType: 'text',
          content: item.svgText ?? item.content ?? '',
          blobUrl: '',
        };
      }
      return item;
    });

    const activeVideoIndex = Vue.computed(() => (
      selectedVideoPath.value
        ? videoFiles.value.findIndex(item => item.path === selectedVideoPath.value)
        : -1
    ));

    const activeVideoFile = Vue.computed(() => (
      activeVideoIndex.value >= 0 && activeVideoIndex.value < videoFiles.value.length
        ? videoFiles.value[activeVideoIndex.value]
        : null
    ));

    const uploadAccept = Vue.computed(() => {
      if (uploadTargetSubdir.value === 'images') return 'image/*';
      if (uploadTargetSubdir.value === 'videos') return 'video/*';
      if (uploadTargetSubdir.value === 'sources') return '';
      return 'image/*,video/*';
    });

    // ==================== Recursive Folder Scanner ====================
    const buildPreviewUrl = (msg) => {
      const origin = `${location.protocol}//${location.host}`;
      let candidate = '';
      if (msg.previewUrl) {
        if (!isSafeMediaUrl(msg.previewUrl, localBlobUrls)) return '';
        try {
          candidate = new URL(msg.previewUrl, origin).href;
        } catch {
          return '';
        }
      } else if (msg.fileId && msg.previewToken) {
        candidate = `${origin}/api/preview/${encodeURIComponent(String(msg.fileId))}?token=${encodeURIComponent(String(msg.previewToken))}`;
      }
      return isSafeMediaUrl(candidate, localBlobUrls) ? candidate : '';
    };

    const loadImageThumbnail = async (item, expectedGen = scanGeneration) => {
      const opCtx = captureOp();
      if (!item || item.loadingThumb || !isOpCurrent(opCtx)) return;
      if (item.isSvg ? item.svgText !== null : Boolean(item.previewUrl)) return;
      item.loadingThumb = true;
      item.thumbError = null;
      try {
        const msg = await sendCorrelatedRequest({
          type: 'read_file',
          filePath: item.path,
        }, { timeoutMs: 20000, opCtx });
        if (!isOpCurrent(opCtx) || expectedGen !== scanGeneration) return;
        if (msg.error) {
          item.thumbError = msg.error;
          item.previewError = msg.error;
          item.loadError = msg.error;
          item.previewLoading = false;
          item.loading = false;
          return;
        }
        if (item.isSvg) {
          if (typeof msg.content === 'string') {
            item.fileType = 'text';
            item.content = msg.content;
            item.svgText = msg.content;
            item.previewUrl = '';
            item.blobUrl = '';
            item.previewLoading = false;
            item.loading = false;
          } else {
            const errText = tr('creation.workbench.previewUnavailable', 'Preview unavailable');
            item.thumbError = errText;
            item.previewError = errText;
            item.previewLoading = false;
            item.loading = false;
          }
          return;
        }
        if (msg.binary) {
          const url = buildPreviewUrl(msg);
          if (!url) {
            const errText = tr('creation.workbench.previewUnavailable', 'Preview unavailable');
            item.thumbError = errText;
            item.previewError = errText;
            item.previewLoading = false;
            item.loading = false;
            return;
          }
          revokeLocalBlobUrl(item.blobUrl);
          item.previewUrl = url;
          item.blobUrl = url;
          item.previewLoading = false;
          item.loading = false;
        }
      } catch (err) {
        if (isOpCurrent(opCtx) && expectedGen === scanGeneration) {
          item.thumbError = err?.message || 'Failed to load thumbnail';
          item.previewError = item.thumbError;
          item.previewLoading = false;
          item.loading = false;
        }
      } finally {
        item.loadingThumb = false;
        if (isOpCurrent(opCtx) && expectedGen === scanGeneration) {
          item.loading = false;
          item.previewLoading = false;
          mediaPreviewVersion.value += 1;
        }
      }
    };

    const pumpImageThumbnails = async (items, expectedGen) => {
      const opCtx = captureOp();
      let cursor = 0;
      const worker = async () => {
        while (isOpCurrent(opCtx) && expectedGen === scanGeneration && cursor < items.length) {
          const item = items[cursor++];
          const alreadyLoaded = item.isSvg ? item.svgText !== null : Boolean(item.previewUrl);
          if (!alreadyLoaded) {
            await loadImageThumbnail(item, expectedGen);
          }
        }
      };
      const workers = Array.from({ length: Math.min(THUMB_CONCURRENCY, items.length) }, () => worker());
      await Promise.all(workers);
    };

    const acceptSavedDocumentVersion = (draft, content, msg) => {
      draft.baseMtimeMs = msg.mtimeMs ?? draft.baseMtimeMs ?? null;
      draft.baseSize = msg.size ?? draft.baseSize ?? null;
      draft.baseContentHash = fileContentHash(msg.contentHash);
      draft.diskMtimeMs = draft.baseMtimeMs;
      draft.diskSize = draft.baseSize;
      draft.observedDiskMtimeMs = null;
      draft.observedDiskSize = null;
      draft.diskChangedOnDisk = false;
      draft.diskConflictError = false;
      draft.diskChangedToBinary = false;
      draft.bindingMismatch = false;
      draft.unconfirmedApply = null;
      draft.savedContent = content;
      draft.originalContent = content;
      draft.isDirty = draft.content !== content;
      draft.unconfirmedSave = null;
      draft.saveError = '';
    };

    const isDraftPinnedToBinding = (draft, opCtx) => {
      const expectedRev = opCtx?.bindingRevision || activeBindingRevision.value || '';
      if (!expectedRev) return true;
      if (draft?.creationId && opCtx?.creationId && draft.creationId !== opCtx.creationId) return false;
      if (draft?.bindingRevision && draft.bindingRevision !== expectedRev) return false;
      return true;
    };

    // Reconcile an unconfirmed whole-version apply (lost ACK) without offering
    // destructive disk reload before checking what actually landed on disk.
    const reconcileUnconfirmedApply = async (draft, opCtx) => {
      const pending = draft?.unconfirmedApply;
      if (!pending) return true;
      if (draft.probingDisk || !isOpCurrent(opCtx)) return false;
      draft.probingDisk = true;
      try {
        const [msg, versionsRes] = await Promise.all([
          sendCorrelatedRequest({
            type: 'read_file',
            filePath: draft.path,
            ...(pending.bindingRevision ? { expectedBindingRevision: pending.bindingRevision } : {}),
          }, { opCtx }),
          pending.creationId && pending.bindingRevision && pending.relPath && docVersionsStore?.loadVersions
            ? docVersionsStore.loadVersions(
                opCtx.agentId, pending.creationId, pending.bindingRevision, pending.relPath,
                { checkApplyId: pending.applyId || '' },
              ).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (getDraft(opCtx.rootDir, draft.path, opCtx.agentId) !== draft) return false;
        if (msg?.errorCode === 'FILE_CONFLICT') {
          draft.bindingMismatch = true;
          draft.unconfirmedApply = null;
          draft.saveError = tr('creation.versions.bindingChangedDraftPreserved',
            'Workspace binding changed; your draft is preserved for manual review.');
          return false;
        }
        if (msg.error) throw new Error(msg.error);
        if (msg.isBinary || msg.binary || typeof msg.content !== 'string') {
          draft.diskChangedToBinary = true;
          draft.unconfirmedApply = null;
          return false;
        }
        const diskHash = fileContentHash(msg.contentHash);
        const receiptConfirmed = Boolean(
          pending.applyId
          && (versionsRes?.applyReceiptFound === true
            || (Array.isArray(versionsRes?.recentApplyIds) && versionsRes.recentApplyIds.includes(pending.applyId))),
        );
        const draftWasDifferentFromDisk = Boolean(pending.hadUnsavedDraftDifferentFromDisk);
        const hashProvesCommit = Boolean(
          pending.candidateHash
          && diskHash
          && diskHash === pending.candidateHash
          // A candidate hash match alone is ambiguous when original disk already
          // equaled the candidate (e.g. applying a version identical to disk):
          // require the Agent's explicit applyId receipt before replacing a dirty draft.
          && (receiptConfirmed || (pending.originalHash && pending.originalHash !== pending.candidateHash && !draftWasDifferentFromDisk)),
        );
        const diskMatchesCandidate = Boolean(pending.candidateHash && diskHash && diskHash === pending.candidateHash);
        if (receiptConfirmed) {
          // The apply is verified committed on the Agent (backups recorded first).
          if (diskMatchesCandidate) {
            if (draft.bufferVersion === pending.capturedBufferVersion) {
              draft.content = msg.content;
              draft.bufferVersion = (draft.bufferVersion || 0) + 1;
            }
            acceptSavedDocumentVersion(draft, msg.content, msg);
            if (isOpCurrent(opCtx)) {
              showFeedback(true, tr('creation.versions.appliedNotice', 'Applied “{label}”. Previous version backed up.', { label: pending.versionLabel }));
            }
            return true;
          }
          // Apply committed earlier, but disk has moved on since then. Backups exist;
          // surface a normal disk conflict without silently overwriting the newer disk state.
          draft.unconfirmedApply = null;
          draft.diskChangedOnDisk = true;
          draft.diskConflictError = true;
          return false;
        }
        if (hashProvesCommit) {
          // Clean buffer and disk moved cleanly from originalHash -> candidateHash.
          if (draft.bufferVersion === pending.capturedBufferVersion) {
            draft.content = msg.content;
            draft.bufferVersion = (draft.bufferVersion || 0) + 1;
          }
          acceptSavedDocumentVersion(draft, msg.content, msg);
          if (isOpCurrent(opCtx)) {
            showFeedback(true, tr('creation.versions.appliedNotice', 'Applied “{label}”. Previous version backed up.', { label: pending.versionLabel }));
          }
          return true;
        }
        if (pending.originalHash && diskHash && diskHash === pending.originalHash) {
          // If the Agent never recorded this applyId (and disk still has the original
          // hash), the apply did not commit. When `versionsRes` could not be fetched
          // and originalHash === candidateHash while a different dirty draft exists,
          // do NOT drop unconfirmedApply yet—keep the retryable check banner.
          // Also if disk mtime changed on a same-hash apply, keep it unresolved
          // rather than falsely claiming the apply never ran.
          const mtimeChanged = pending.originalMtimeMs != null && msg.mtimeMs != null
            && Math.abs(msg.mtimeMs - pending.originalMtimeMs) > 2;
          if (draftWasDifferentFromDisk && pending.candidateHash === pending.originalHash && (!versionsRes || mtimeChanged)) {
            draft.saveError = tr('creation.versions.applyOutcomeUnknown', 'Apply could not be confirmed. Check disk status before continuing.');
            return false;
          }
          // The apply never replaced disk: preserve the user's draft intact and clear the ambiguous block.
          draft.unconfirmedApply = null;
          draft.saveError = '';
          draft.baseMtimeMs = msg.mtimeMs ?? draft.baseMtimeMs;
          draft.baseSize = msg.size ?? draft.baseSize;
          draft.baseContentHash = diskHash;
          if (isOpCurrent(opCtx)) {
            showFeedback(true, tr('creation.versions.applyNotCommittedNotice', 'Apply did not change the file on disk. Your draft was preserved.'));
          }
          if (draft.isDirty && isOpCurrent(opCtx)) queueAutoSave(draft, opCtx);
          return true;
        }
        // Disk now has a third, unrelated state — surface a genuine disk conflict.
        draft.unconfirmedApply = null;
        draft.diskChangedOnDisk = true;
        draft.diskConflictError = true;
        return false;
      } catch (error) {
        draft.saveError = error?.message || tr('creation.versions.applyOutcomeUnknown', 'Apply could not be confirmed. Refresh from disk before retrying.');
        return false;
      } finally {
        draft.probingDisk = false;
      }
    };

    // After transport failure the write may already have committed. Compare a fresh
    // disk snapshot with both known versions; never rebase onto unrelated text.
    const recoverUnconfirmedSave = async (draft, opCtx) => {
      if (!draft.unconfirmedSave) return true;
      if (draft.probingDisk || !isOpCurrent(opCtx)) return false;
      if (!isDraftPinnedToBinding(draft, opCtx)) {
        draft.bindingMismatch = true;
        return false;
      }
      draft.probingDisk = true;
      try {
        const readBindingRevision = draft.bindingRevision || opCtx.bindingRevision;
        const msg = await sendCorrelatedRequest({
          type: 'read_file',
          filePath: draft.path,
          ...(readBindingRevision ? { expectedBindingRevision: readBindingRevision } : {}),
        }, { opCtx });
        if (getDraft(opCtx.rootDir, draft.path, opCtx.agentId) !== draft) return false;
        if (msg?.errorCode === 'FILE_CONFLICT') {
          draft.bindingMismatch = true;
          return false;
        }
        if (msg.error) throw new Error(msg.error);
        if (msg.isBinary || msg.binary || typeof msg.content !== 'string') {
          draft.diskChangedToBinary = true;
        } else if (msg.content === draft.unconfirmedSave.content || msg.content === draft.savedContent) {
          acceptSavedDocumentVersion(draft, msg.content, msg);
          return true;
        } else {
          draft.diskChangedOnDisk = true;
          draft.diskConflictError = true;
        }
        draft.unconfirmedSave = null;
        return false;
      } catch (error) {
        draft.saveError = error?.message || tr('creation.workbench.saveFailed', 'Failed to save');
        return false;
      } finally {
        draft.probingDisk = false;
      }
    };

    const openDocFile = async (entry, { forceReload = false, skipProbe = false, select = true } = {}) => {
      const opCtx = captureOp();
      const { agentId, rootDir } = opCtx;
      if (!entry?.path || !rootDir || !isOpCurrent(opCtx)) return;
      const draft = getOrCreateDraft(agentId, rootDir, entry.path, {
        agentId, rootDir, path: entry.path,
        creationId: opCtx.creationId || '',
        bindingRevision: opCtx.bindingRevision || '',
        fileType: 'text', loaded: false, loadError: null, loading: false, saving: false,
        isDirty: false, bufferVersion: 0, isBinary: false, diskChangedToBinary: false,
        baseMtimeMs: null, baseSize: null, baseContentHash: null, diskMtimeMs: null, diskSize: null,
        observedDiskMtimeMs: null, observedDiskSize: null,
        diskChangedOnDisk: false, diskConflictError: false, bindingMismatch: false, unconfirmedApply: null,
      });
      if (!draft) return;
      draft.name = entry.name || draft.name;
      draft.relPath = entry.relPath || draft.relPath || relativePath(entry.path, rootDir);
      if (select) activeDocPath.value = entry.path;

      // Never silently reattach or auto-save a dirty draft captured under a previous
      // workspace binding revision (e.g. after A -> B -> A rebind). Preserve the draft
      // for explicit user review/overwrite/reload instead.
      if (draft.loaded && !isDraftPinnedToBinding(draft, opCtx)) {
        if (draft.isDirty) {
          draft.bindingMismatch = true;
          draft.diskChangedOnDisk = true;
          draft.diskConflictError = true;
          return;
        }
        // Clean buffer from an old binding can safely adopt the current binding on reload.
        draft.creationId = opCtx.creationId || '';
        draft.bindingRevision = opCtx.bindingRevision || '';
        draft.bindingMismatch = false;
        forceReload = true;
      } else if (!draft.bindingRevision && opCtx.bindingRevision) {
        draft.bindingRevision = opCtx.bindingRevision;
        if (!draft.creationId && opCtx.creationId) draft.creationId = opCtx.creationId;
      }

      if (draft.unconfirmedApply) {
        await reconcileUnconfirmedApply(draft, opCtx);
        return;
      }

      const probeOnly = Boolean(draft.isDirty);
      if (probeOnly && (draft.unconfirmedSave || draft.saving)) {
        // A new panel can mount before the old panel's rejected write settles.
        if (draft.unconfirmedSave) draft.saveError = '';
        if (!autoSaves.has(draft)) queueAutoSave(draft, opCtx);
        return;
      }
      const shouldProbe = !skipProbe && (forceReload || !probedPathsThisVisit.has(entry.path));
      if (probeOnly && draft.probingDisk) {
        if (!skipProbe) pendingLocalReprobes.add(entry.path);
        return;
      }
      if (draft.loading || draft.probingDisk || draft.saving
        || (probeOnly ? !shouldProbe : draft.loaded && !forceReload && !draft.loadError)) return;

      const versionAtRead = draft.bufferVersion;
      const probeVisitEpoch = visitEpoch;
      const markProbed = () => {
        if (probeVisitEpoch === visitEpoch && isOpCurrent(opCtx)) probedPathsThisVisit.add(entry.path);
      };
      if (probeOnly) {
        pendingLocalReprobes.delete(entry.path);
        probedPathsThisVisit.delete(entry.path);
        draft.probingDisk = true;
      } else draft.loading = true;
      draft.loadError = null;
      try {
        const readBindingRevision = draft.bindingRevision || opCtx.bindingRevision;
        const msg = await sendCorrelatedRequest({
          type: 'read_file',
          filePath: entry.path,
          ...(readBindingRevision ? { expectedBindingRevision: readBindingRevision } : {}),
        }, { opCtx });
        if (getDraft(rootDir, entry.path, agentId) !== draft) return;
        if (msg?.errorCode === 'FILE_CONFLICT') {
          if (draft.isDirty) {
            draft.bindingMismatch = true;
            draft.diskChangedOnDisk = true;
            draft.diskConflictError = true;
          } else {
            draft.loadError = msg.error || tr('creation.versions.bindingChangedDraftPreserved', 'Workspace binding changed; refresh before retrying.');
          }
          return;
        }
        const preserveDraft = probeOnly || draft.isDirty || draft.bufferVersion !== versionAtRead;
        const binary = msg.isBinary === true || Boolean(msg.binary)
          || (!msg.error && typeof msg.content !== 'string');
        if (preserveDraft) {
          if (msg.error) return;
          if (binary) {
            draft.diskChangedToBinary = true;
            markProbed();
          } else if (typeof msg.content === 'string') {
            draft.diskChangedToBinary = false;
            // Probe results describe the disk, not the version this draft was based on.
            draft.observedDiskMtimeMs = msg.mtimeMs ?? null;
            draft.observedDiskSize = msg.size ?? null;
            if (draft.observedDiskMtimeMs !== (draft.baseMtimeMs ?? null)
              || draft.observedDiskSize !== (draft.baseSize ?? null)
              || msg.content !== draft.savedContent) {
              draft.diskChangedOnDisk = true;
            } else if (!draft.baseContentHash) {
              draft.baseContentHash = fileContentHash(msg.contentHash);
              if (draft.baseContentHash) draft.saveError = '';
            }
            markProbed();
          }
          return;
        }
        if (msg.error) {
          draft.loadError = msg.error;
          return;
        }
        draft.loaded = true;
        draft.creationId = opCtx.creationId || draft.creationId || '';
        draft.bindingRevision = opCtx.bindingRevision || draft.bindingRevision || '';
        draft.bindingMismatch = false;
        draft.unconfirmedApply = null;
        draft.isBinary = binary;
        draft.diskChangedToBinary = false;
        draft.diskChangedOnDisk = false;
        draft.diskConflictError = false;
        draft.saveError = '';
        draft.unconfirmedSave = null;
        draft.observedDiskMtimeMs = null;
        draft.observedDiskSize = null;
        if (!binary) {
          draft.baseMtimeMs = msg.mtimeMs ?? null;
          draft.baseSize = msg.size ?? null;
          draft.baseContentHash = fileContentHash(msg.contentHash);
          draft.diskMtimeMs = draft.baseMtimeMs;
          draft.diskSize = draft.baseSize;
          markProbed();
        }
        draft.blobUrl = binary ? buildPreviewUrl(msg) : null;
        const text = binary ? undefined : msg.content;
        draft.content = text;
        draft.savedContent = text;
        draft.originalContent = text;
        return true;
      } catch (err) {
        if (isOpCurrent(opCtx) && !probeOnly && !draft.isDirty && draft.bufferVersion === versionAtRead) {
          draft.loadError = err?.message || tr('files.readSendFailed', 'Failed to read file');
        }
      } finally {
        if (probeOnly) {
          draft.probingDisk = false;
          draft.probeSeq = (draft.probeSeq || 0) + 1;
          if (isOpCurrent(opCtx) && !isDeactivated && !autoSaves.has(draft)) queueAutoSave(draft, opCtx);
        } else draft.loading = false;
      }
    };

    // The pending intent belongs to this tab, not to the shared buffer or
    // whichever (possibly deactivated) tab finishes the preceding probe.
    Vue.watch(() => [activeDocFile.value?.probingDisk, activeDocFile.value?.probeSeq], ([probing]) => {
      const path = activeDocPath.value;
      if (probing || disposed || isDeactivated || !path || !pendingLocalReprobes.delete(path)) return;
      const activeEntry = docFiles.value.find(entry => entry.path === path);
      if (activeEntry && activeDocFile.value?.isDirty) void openDocFile(activeEntry, { forceReload: true });
    });

    const scanWorkspace = async ({
      reloadActiveDoc = false,
      selectPath = '',
      opCtx = captureOp(),
    } = {}) => {
      const { rootDir } = opCtx;
      if (!rootDir || !opCtx.creationId || !isOpCurrent(opCtx)) return;

      const myGen = ++scanGeneration;
      scanning.value = true;

      const isScanCurrent = () => myGen === scanGeneration && isOpCurrent(opCtx);

      const foundDocs = [];
      const foundImages = [];
      const foundVideos = [];
      const foundSourceFiles = [];
      const foundSourceDirs = [];
      const prevImageByPath = new Map(imageFiles.value.map(item => [item.path, item]));
      const prevVideoByPath = new Map(videoFiles.value.map(item => [item.path, item]));
      let invalidatedSelectedImage = null;
      let invalidatedSelectedVideo = null;
      let totalEntries = 0;
      let scanHadErrors = false;
      let hitEntryCap = false;
      let hitDepthCap = false;

      const queue = [{ dirPath: rootDir, depth: 0 }];

      try {
        while (queue.length > 0 && totalEntries < SCAN_MAX_ENTRIES && isScanCurrent()) {
          const { dirPath, depth } = queue.shift();
          let msg;
          try {
            msg = await sendCorrelatedRequest({
              type: 'list_directory',
              dirPath,
            }, { timeoutMs: 15000, opCtx });
          } catch {
            scanHadErrors = true;
            continue;
          }
          if (!isScanCurrent()) return;
          if (msg.error || !Array.isArray(msg.entries)) {
            scanHadErrors = true;
            continue;
          }

          for (const entry of msg.entries) {
            if (!entry || !entry.name) continue;
            if (entry.isSymlink || entry.type === 'symlink') continue;
            if (IGNORED_DIRS.has(entry.name)) continue;
            if (totalEntries >= SCAN_MAX_ENTRIES) {
              hitEntryCap = true;
              break;
            }
            totalEntries += 1;

            const fullPath = entry.path || joinPath(dirPath, entry.name);
            if (!isPathInsideRoot(fullPath, rootDir)) continue;
            const rel = relativePath(fullPath, rootDir);

            if (entry.type === 'directory') {
              if (rel.startsWith('sources/')) {
                foundSourceDirs.push({
                  path: fullPath,
                  name: entry.name,
                  relPath: rel,
                  sourceRelPath: rel.slice('sources/'.length),
                });
              }
              if (depth < SCAN_MAX_DEPTH) {
                queue.push({ dirPath: fullPath, depth: depth + 1 });
              } else {
                hitDepthCap = true;
              }
              continue;
            }

            const ext = getExt(entry.name);
            const entrySize = Number(entry.size) || 0;
            const entryMtimeMs = entry.mtimeMs ?? entry.mtime ?? entry.modified ?? 0;

            if (rel.startsWith('sources/')) {
              foundSourceFiles.push({
                path: fullPath,
                name: entry.name,
                relPath: rel,
                sourceRelPath: rel.slice('sources/'.length),
                size: entrySize,
                mtimeMs: entryMtimeMs,
                ext,
              });
            }

            if (DOC_EXTS.has(ext)) {
              foundDocs.push({
                path: fullPath,
                name: entry.name,
                relPath: rel,
                size: entry.size ?? null,
                mtimeMs: entry.mtimeMs ?? entry.mtime ?? entry.modified ?? null,
              });
            } else if (IMAGE_EXTS.has(ext)) {
              const isSvg = ext === '.svg';
              const prev = prevImageByPath.get(fullPath);
              if (prev) {
                const prevMtimeMs = prev.mtimeMs ?? prev.mtime ?? 0;
                if (prev.size !== entrySize || prevMtimeMs !== entryMtimeMs) {
                  revokeLocalBlobUrl(prev.blobUrl);
                  prev.size = entrySize;
                  prev.mtimeMs = entryMtimeMs;
                  prev.mtime = entryMtimeMs;
                  prev.previewUrl = '';
                  prev.blobUrl = isSvg ? '' : null;
                  prev.svgText = null;
                  prev.content = null;
                  prev.thumbError = null;
                  prev.previewError = null;
                  prev.loadError = null;
                  if (selectedImagePath.value && prev.path === selectedImagePath.value) {
                    invalidatedSelectedImage = prev;
                  }
                }
                foundImages.push(prev);
              } else {
                foundImages.push(Vue.reactive({
                  path: fullPath,
                  name: entry.name,
                  relPath: rel,
                  size: entrySize,
                  mtimeMs: entryMtimeMs,
                  mtime: entryMtimeMs,
                  isSvg,
                  fileType: isSvg ? 'text' : 'image',
                  content: null,
                  svgText: null,
                  blobUrl: isSvg ? '' : null,
                  previewUrl: '',
                  loading: false,
                  loadError: null,
                  previewLoading: false,
                  previewError: null,
                  loadingThumb: false,
                  thumbError: null,
                  isDirty: false,
                }));
              }
            } else if (VIDEO_EXTS.has(ext)) {
              const prev = prevVideoByPath.get(fullPath);
              if (prev) {
                const prevMtimeMs = prev.mtimeMs ?? prev.mtime ?? 0;
                if (prev.size !== entrySize || prevMtimeMs !== entryMtimeMs) {
                  revokeLocalBlobUrl(prev.blobUrl);
                  prev.size = entrySize;
                  prev.mtimeMs = entryMtimeMs;
                  prev.mtime = entryMtimeMs;
                  prev.blobUrl = null;
                  prev.previewError = null;
                  prev.loadError = null;
                  if (selectedVideoPath.value && prev.path === selectedVideoPath.value) {
                    invalidatedSelectedVideo = prev;
                  }
                }
                foundVideos.push(prev);
              } else {
                foundVideos.push(Vue.reactive({
                  path: fullPath,
                  name: entry.name,
                  relPath: rel,
                  size: entrySize,
                  mtimeMs: entryMtimeMs,
                  mtime: entryMtimeMs,
                  fileType: 'video',
                  content: null,
                  blobUrl: null,
                  loading: false,
                  loadError: null,
                  previewLoading: false,
                  previewError: null,
                  isDirty: false,
                }));
              }
            }
          }
        }

        if (queue.length > 0) {
          hitEntryCap = true;
        }
        if (!isScanCurrent()) return;

        const scanIncomplete = scanHadErrors || hitEntryCap || hitDepthCap;

        // Revoke any local blob URLs for media files removed on a clean, complete scan
        if (!scanIncomplete) {
          const nextImgPaths = new Set(foundImages.map(i => i.path));
          for (const [oldPath, oldItem] of prevImageByPath.entries()) {
            if (!nextImgPaths.has(oldPath)) revokeLocalBlobUrl(oldItem.blobUrl);
          }
          const nextVidPaths = new Set(foundVideos.map(v => v.path));
          for (const [oldPath, oldItem] of prevVideoByPath.entries()) {
            if (!nextVidPaths.has(oldPath)) revokeLocalBlobUrl(oldItem.blobUrl);
          }
        }

        // Merge any dirty documents in docDrafts belonging to this workspace that were
        // omitted by the scan (e.g. scan error or entry cap) so they stay reachable in the tree.
        const foundDocPathSet = new Set(foundDocs.map(d => normalizePath(d.path)));
        for (const draft of dirtyDrafts(rootDir)) {
          if (!isPathInsideRoot(draft.path, rootDir)) continue;
          const normDocPath = normalizePath(draft.path);
          if (foundDocPathSet.has(normDocPath)) continue;
          foundDocPathSet.add(normDocPath);
          foundDocs.push({
            path: draft.path,
            name: draft.name || normDocPath.split('/').pop() || draft.path,
            relPath: draft.relPath || relativePath(draft.path, rootDir),
          });
        }

        foundDocs.sort((a, b) => a.relPath.localeCompare(b.relPath));
        foundImages.sort((a, b) => a.relPath.localeCompare(b.relPath));
        foundVideos.sort((a, b) => a.relPath.localeCompare(b.relPath));
        foundSourceFiles.sort((a, b) => a.sourceRelPath.localeCompare(b.sourceRelPath));
        foundSourceDirs.sort((a, b) => a.sourceRelPath.localeCompare(b.sourceRelPath));

        docFiles.value = foundDocs;
        imageFiles.value = foundImages;
        videoFiles.value = foundVideos;
        sourceFiles.value = foundSourceFiles;
        sourceDirs.value = foundSourceDirs;

        // Auto-expand top-level folders in Documents tree
        for (const node of docTree.value) {
          if (node.type === 'folder') expandedDocFolders.add(node.relPath);
        }

        // Restore only from this scan's authorized inventory; browser preferences
        // are never used as file request paths. An explicit target always wins.
        const resume = pendingResume;
        if (resume && (!scanHadErrors || foundDocs.length || foundImages.length || foundVideos.length)) {
          pendingResume = null;
        }
        if (resume?.mediaPath && activeModality.value === resume.modality) {
          if (resume.modality === 'images' && !selectedImagePath.value) {
            void selectImageAt(foundImages.findIndex(item => item.relPath === resume.mediaPath));
          } else if (resume.modality === 'videos' && !selectedVideoPath.value) {
            void selectVideoAt(foundVideos.findIndex(item => item.relPath === resume.mediaPath));
          }
        }

        // Document selection / safe refresh (NEVER discard dirty docs or on partial/errored scans)
        const explicitDoc = selectPath && foundDocs.find(d => normalizePath(d.path) === normalizePath(selectPath));
        const resumedDoc = !activeDocPath.value && resume?.docPath && foundDocs.find(d => d.relPath === resume.docPath);
        if (explicitDoc || resumedDoc) {
          const entry = explicitDoc || resumedDoc;
          const parents = entry.relPath.split('/').slice(0, -1);
          parents.forEach((_, index) => expandedDocFolders.add(parents.slice(0, index + 1).join('/')));
          await openDocFile(entry, { forceReload: Boolean(resumedDoc) });
        } else if (activeDocPath.value) {
          const currentDraft = getDraft(rootDir, activeDocPath.value);
          const stillExists = foundDocs.find(d => d.path === activeDocPath.value);
          if (!stillExists) {
            if (!currentDraft?.isDirty && !scanIncomplete) {
              activeDocPath.value = '';
            }
          } else if (reloadActiveDoc || currentDraft?.isDirty) {
            await openDocFile(stillExists, { forceReload: reloadActiveDoc });
          }
        }

        if (!isScanCurrent()) return;

        if (!activeDocPath.value && foundDocs.length > 0) {
          const dirty = foundDocs.find(d => getDraft(rootDir, d.path, opCtx.agentId)?.isDirty);
          const readme = foundDocs.find(d => d.name.toLowerCase() === 'readme.md');
          const firstMd = foundDocs.find(d => getExt(d.name) === '.md');
          await openDocFile(dirty || readme || firstMd || foundDocs[0], { forceReload: true });
        }

        if (!isScanCurrent()) return;

        // Clear selected media path only if removed on a complete, error-free scan
        if (!scanIncomplete) {
          if (selectedImagePath.value && !foundImages.some(i => i.path === selectedImagePath.value)) {
            selectedImagePath.value = '';
          }
          if (selectedVideoPath.value && !foundVideos.some(v => v.path === selectedVideoPath.value)) {
            selectedVideoPath.value = '';
          }
        }

        // Immediately reload active selected media if its cached preview was invalidated on rescan
        if (invalidatedSelectedImage && selectedImagePath.value === invalidatedSelectedImage.path) {
          invalidatedSelectedImage.loading = true;
          invalidatedSelectedImage.previewLoading = true;
          void loadImageThumbnail(invalidatedSelectedImage, myGen);
        }
        if (invalidatedSelectedVideo && selectedVideoPath.value === invalidatedSelectedVideo.path) {
          void loadVideo(invalidatedSelectedVideo, myGen);
        }

        // Kick off lazy thumbnail loading when images exist
        if (activeModality.value === 'images' && foundImages.length > 0) {
          void pumpImageThumbnails(foundImages, myGen);
        }
      } finally {
        if (isScanCurrent()) scanning.value = false;
      }
    };

    const refreshWorkspace = () => {
      resetDocProbes();
      return scanWorkspace({ reloadActiveDoc: true });
    };

    // ==================== Document Actions ====================
    const onDocTreeClick = (node) => {
      if (node.type === 'folder') {
        if (expandedDocFolders.has(node.relPath)) expandedDocFolders.delete(node.relPath);
        else expandedDocFolders.add(node.relPath);
        return;
      }
      if (isNarrowContainer.value) {
        docTreeOpen.value = false;
      }
      void openDocFile(docFiles.value.find(file => file.path === node.path) || node);
    };

    // One trailing save per edited document, including documents hidden by a
    // tab switch. Every timer carries its original workspace and buffer version.
    const autoSaves = new Map();
    const stopAutoSave = (draft) => {
      autoSaves.get(draft)?.();
      autoSaves.delete(draft);
    };
    const stopAllAutoSaves = () => {
      for (const draft of autoSaves.keys()) stopAutoSave(draft);
    };
    const queueAutoSave = (draft, opCtx) => {
      stopAutoSave(draft);
      if (!draft?.isDirty || draft.saveError || draft.diskChangedOnDisk || draft.diskChangedToBinary
        || draft.versionApplyPaused || draft.unconfirmedApply || draft.bindingMismatch || !isDraftPinnedToBinding(draft, opCtx)) return;
      const version = draft.bufferVersion;
      const send = async () => {
        stopAutoSave(draft);
        if (isDeactivated || !isOpCurrent(opCtx) || liveStore.connectionState !== 'connected'
          || getDraft(opCtx.rootDir, draft.path, opCtx.agentId) !== draft || draft.bufferVersion !== version
          || !draft.isDirty || draft.saveError || draft.diskChangedOnDisk || draft.diskChangedToBinary
          || draft.versionApplyPaused || draft.unconfirmedApply || draft.bindingMismatch || !isDraftPinnedToBinding(draft, opCtx)) return;
        if (draft.saving || draft.probingDisk || draft.composingCount) {
          const stop = Vue.watch(() => Boolean(draft.saving || draft.probingDisk || draft.composingCount), busy => { if (!busy) void send(); });
          autoSaves.set(draft, stop);
          return;
        }
        const recovering = Boolean(draft.unconfirmedSave);
        if (recovering && !await recoverUnconfirmedSave(draft, opCtx)) return;
        if (!isDeactivated && draft.bufferVersion === version && liveStore.connectionState === 'connected') {
          void writeDoc(draft, opCtx, { automatic: true, recoveryAttempted: recovering });
        }
      };
      const timer = setTimeout(send, AUTOSAVE_IDLE_MS);
      autoSaves.set(draft, () => clearTimeout(timer));
    };
    const resumeAutoSaves = () => {
      const opCtx = captureOp();
      if (isDeactivated || !opCtx.creationId || !isOpCurrent(opCtx)) return;
      for (const draft of docDrafts.value.values()) {
        if (draft.unconfirmedApply) {
          void reconcileUnconfirmedApply(draft, opCtx);
          continue;
        }
        if (draft.isDirty && draft.loaded && !draft.bindingMismatch && isDraftPinnedToBinding(draft, opCtx)) {
          draft.saveError = '';
          queueAutoSave(draft, opCtx);
        }
      }
    };
    Vue.watch(() => liveStore.connectionState, (state) => {
      if (state === 'connected') {
        resumeAutoSaves();
        if (pendingResume && !isDeactivated) void scanWorkspace();
        else pairWorkspace.value?.refresh();
        return;
      }
      // Server drops pending reply correlations on socket close. Settle them now
      // so the next connection can reconcile against disk without waiting 20s.
      for (const [requestId, entry] of pendingRequests) {
        if (entry.type !== 'write_file') continue;
        pendingRequests.delete(requestId);
        clearTimeout(entry.timer);
        entry.reject(new Error('WebSocket unavailable'));
      }
    });

    const onDocCompositionChange = (composing, draft) => {
      if (!draft) return;
      draft.composingCount = Math.max(0, (draft.composingCount || 0) + (composing ? 1 : -1));
    };

    const onDocContentUpdate = (newContent, writingLocks) => {
      const opCtx = captureOp();
      if (!isOpCurrent(opCtx)) return;
      const draft = activeDocDraft.value;
      if (typeof newContent !== 'string' || !draft || draft.loading || draft.isBinary || draft.versionApplyPaused || typeof draft.content !== 'string') return;
      if (newContent === draft.content) return;
      if (Array.isArray(writingLocks)) draft.expectedWritingLocks = writingLocks;
      draft.content = newContent;
      draft.bufferVersion = (draft.bufferVersion || 0) + 1;
      // The old base is not authoritative until a lost write ACK is reconciled.
      draft.isDirty = draft.saving || Boolean(draft.unconfirmedSave) || Boolean(draft.unconfirmedApply) || newContent !== draft.savedContent;
      draft.saveError = '';
      probedPathsThisVisit.add(activeDocPath.value);
      queueAutoSave(draft, opCtx);
    };

    const saveDoc = async (options) => {
      const draft = activeDocDraft.value;
      const opCtx = captureOp();
      if (!draft || draft.saving || draft.composingCount) return;
      if (draft.unconfirmedApply) {
        const settled = await reconcileUnconfirmedApply(draft, opCtx);
        if (!settled || !draft.isDirty) return;
      }
      if (draft.unconfirmedSave && !options?.forceOverwrite && !await recoverUnconfirmedSave(draft, opCtx)) return;
      return writeDoc(draft, opCtx, options);
    };
    const writeDoc = async (draft, opCtx, { forceOverwrite = false, automatic = false, recoveryAttempted = false, commentEdit = false } = {}) => {
      if (!draft || !isOpCurrent(opCtx)) return;
      if (draft.isBinary || draft.diskChangedToBinary) {
        showFeedback(false, binaryDraftWarning());
        return;
      }
      if (!draft.isDirty || draft.loading || draft.saving || draft.composingCount || draft.versionApplyPaused || draft.unconfirmedApply || typeof draft.content !== 'string'
        || getDraft(opCtx.rootDir, draft.path, opCtx.agentId) !== draft) return;
      if (draft.probingDisk) {
        showFeedback(false, getLocale() === 'zh-CN'
          ? '正在检查磁盘上的文件，请稍后再保存。' : 'Checking the file on disk. Try saving again shortly.');
        return;
      }
      if (!forceOverwrite && (draft.bindingMismatch || !isDraftPinnedToBinding(draft, opCtx))) {
        draft.bindingMismatch = true;
        draft.diskChangedOnDisk = true;
        draft.diskConflictError = true;
        return;
      }
      if (draft.diskChangedOnDisk && !forceOverwrite) return;
      // Do not send an unguarded automatic write to older or incomplete targets.
      if (automatic && !draft.baseContentHash) {
        draft.saveError = tr('creation.workbench.autoSaveMetadataMissing', 'Auto-save could not verify the file version. Save manually.');
        return;
      }
      const submittedContent = draft.content;
      draft.saveError = '';
      draft.saving = true;
      try {
        // Non-forced writes stay pinned to the draft's original binding revision so a
        // rebound workspace never silently accepts a stale buffer. Explicit force
        // overwrite targets the currently active binding revision intentionally.
        const expectedBindingRevision = forceOverwrite
          ? (opCtx.bindingRevision || activeBindingRevision.value)
          : (draft.bindingRevision || opCtx.bindingRevision || activeBindingRevision.value);
        const msg = await sendCorrelatedRequest({
          type: 'write_file',
          filePath: draft.path,
          content: submittedContent,
          requireTextTarget: true,
          // Overwrite waives the disk hash comparison, never the writing locks.
          ...(draft.expectedWritingLocks ? { expectedWritingLocks: draft.expectedWritingLocks } : {}),
          ...(expectedBindingRevision ? { expectedBindingRevision } : {}),
          ...(!forceOverwrite && draft.baseMtimeMs != null ? { expectedMtimeMs: draft.baseMtimeMs } : {}),
          ...(!forceOverwrite && draft.baseSize != null ? { expectedSize: draft.baseSize } : {}),
          ...(!forceOverwrite && draft.baseContentHash ? { expectedContentHash: draft.baseContentHash } : {}),
        }, { opCtx });
        // This ACK belongs to the shared buffer even if its submitting tab is now inactive.
        if (getDraft(opCtx.rootDir, draft.path, opCtx.agentId) !== draft) return;
        const report = (ok, message) => { if (isOpCurrent(opCtx)) showFeedback(ok, message); };
        draft.unconfirmedSave = null;
        if (msg?.errorCode === 'WRITING_LOCK_CONFLICT') {
          draft.isDirty = true;
          draft.saveError = tr('creation.writing.lockChanged', 'Writing locks changed. Draft kept. Check the writing queue.');
          report(false, draft.saveError);
        } else if (msg?.errorCode === 'FILE_IS_BINARY') {
          draft.diskChangedToBinary = true;
          draft.isDirty = true;
          report(false, binaryDraftWarning());
        } else if (msg?.errorCode === 'FILE_CONFLICT') {
          draft.diskChangedOnDisk = true;
          draft.diskConflictError = true;
          draft.isDirty = true;
          report(false, getLocale() === 'zh-CN'
            ? '磁盘上的文件已更改，未保存的草稿已保留。' : 'The file changed on disk. Your unsaved draft is preserved.');
        } else if (msg?.type !== 'file_saved' || msg.error || msg.success === false) {
          draft.saveError = msg?.error || tr('creation.workbench.saveFailed', 'Failed to save');
          if (!automatic) report(false, draft.saveError);
        } else {
          if (forceOverwrite && expectedBindingRevision) {
            draft.bindingRevision = expectedBindingRevision;
            draft.creationId = opCtx.creationId || draft.creationId || '';
          }
          acceptSavedDocumentVersion(draft, submittedContent, msg);
          if (!draft.isDirty) delete draft.expectedWritingLocks;
          if (draft.isDirty && forceOverwrite && isOpCurrent(opCtx)) {
            // Edits made during a conflict resolution could not queue until its ACK.
            queueAutoSave(draft, opCtx);
          }
          if (!automatic && !draft.isDirty) report(true, tr('creation.workbench.saved', 'Saved'));
        }
      } catch (err) {
        if (getDraft(opCtx.rootDir, draft.path, opCtx.agentId) !== draft) return;
        draft.unconfirmedSave = { content: submittedContent };
        draft.isDirty = true;
        // Confirm the exact comment splice while this save still owns the
        // writer. A later auto-save may already include more author text.
        if (commentEdit && isOpCurrent(opCtx) && liveStore.connectionState === 'connected') {
          if (await recoverUnconfirmedSave(draft, opCtx) && draft.savedContent === submittedContent) {
            if (draft.isDirty) queueAutoSave(draft, opCtx);
            return;
          }
        }
        if (!recoveryAttempted) {
          if (isOpCurrent(opCtx) && liveStore.connectionState === 'connected') queueAutoSave(draft, opCtx);
        } else {
          draft.saveError = err?.message || tr('creation.workbench.saveFailed', 'Failed to save');
          if (!automatic && isOpCurrent(opCtx)) showFeedback(false, draft.saveError);
        }
      } finally {
        draft.saving = false;
      }
    };

    const retryActiveDocRead = () => {
      const entry = docFiles.value.find(file => file.path === activeDocPath.value);
      if (entry && activeDocDraft.value?.loadError) void openDocFile(entry, { forceReload: true });
    };

    const reloadActiveDocFromDisk = async () => {
      const draft = activeDocDraft.value;
      const opCtx = captureOp();
      if (!draft || !isOpCurrent(opCtx) || draft.loading || draft.saving || draft.probingDisk
        || !draft.diskChangedOnDisk || draft.diskChangedToBinary) return;
      const entry = docFiles.value.find(file => file.path === activeDocPath.value) || draft;
      const { isDirty, bufferVersion, bindingMismatch, bindingRevision: prevRev, creationId: prevCid } = draft;
      draft.isDirty = false;
      draft.diskChangedOnDisk = false;
      draft.diskChangedToBinary = false;
      draft.bindingMismatch = false;
      draft.bindingRevision = opCtx.bindingRevision || draft.bindingRevision || '';
      draft.creationId = opCtx.creationId || draft.creationId || '';
      if (await openDocFile(entry, { forceReload: true })) return;
      // A failed reload must not make the existing buffer look saved.
      if (draft.bufferVersion !== bufferVersion) return;
      draft.isDirty = isDirty;
      draft.diskChangedOnDisk = true;
      draft.bindingMismatch = bindingMismatch;
      draft.bindingRevision = prevRev;
      draft.creationId = prevCid;
      const error = draft.loadError;
      draft.loadError = null;
      if (isOpCurrent(opCtx)) showFeedback(false, error || tr('files.readSendFailed', 'Failed to read file'));
    };

    const overwriteActiveDocOnDisk = () => saveDoc({ forceOverwrite: true });

    const verifyUnconfirmedApplyOnActiveDoc = () => {
      const draft = activeDocDraft.value;
      const opCtx = captureOp();
      if (!draft?.unconfirmedApply) return;
      void reconcileUnconfirmedApply(draft, opCtx);
    };

    // Read the latest file bytes on disk inside this Creation scope and save
    // them as a version snapshot without overwriting a dirty editor buffer.
    const snapshotActiveDocFromDisk = async ({ label = '', note = '', onDone } = {}) => {
      const draft = activeDocDraft.value;
      const opCtx = captureOp();
      const bindingRevision = activeBindingRevision.value;
      const relPath = activePersistableDocPath.value;
      if (!draft || !opCtx.creationId || !bindingRevision || !relPath || !docVersionsStore) {
        onDone?.(false, tr('creation.versions.saveFailed', 'Failed to save version'));
        return;
      }
      try {
        const msg = await sendCorrelatedRequest({
          type: 'read_file',
          filePath: draft.path,
          expectedBindingRevision: bindingRevision,
        }, { opCtx });
        if (!isOpCurrent(opCtx)) return;
        if (msg?.error) throw new Error(msg.error);
        if (msg?.isBinary || msg?.binary || typeof msg?.content !== 'string') {
          throw new Error(binaryDraftWarning());
        }
        const finalLabel = label.trim() || `${tr('creation.versions.diskSnapshotLabel', 'Disk copy')} ${new Date().toTimeString().slice(0, 5)}`;
        const res = await docVersionsStore.createManualVersion(
          opCtx.agentId,
          opCtx.creationId,
          bindingRevision,
          relPath,
          { label: finalLabel, note, content: msg.content },
        );
        onDone?.(true, tr('creation.versions.diskSavedNotice', 'Saved latest disk file as a version.'), res?.version || null);
      } catch (err) {
        onDone?.(false, err?.message || tr('creation.versions.saveFailed', 'Failed to save version'));
      }
    };

    // Safe full-version apply: pause auto-save & editing on this draft, wait for
    // IME / in-flight saves, reconcile unconfirmed writes, then invoke the
    // Agent's atomic backup-then-rename RPC without mutating the editor first.
    const applyVersionToActiveDoc = async ({ version, reviewedView, onDone } = {}) => {
      const draft = activeDocDraft.value;
      const opCtx = captureOp();
      const bindingRevision = activeBindingRevision.value;
      const relPath = activePersistableDocPath.value;
      if (!version?.id || !draft || !opCtx.creationId || !bindingRevision || !relPath || !docVersionsStore) {
        onDone?.(false, tr('creation.versions.applyFailed', 'Failed to apply version'));
        return;
      }
      const isReviewedViewCurrent = () => !reviewedView || (
        draft === activeDocDraft.value
        && reviewedView.routeKey === opCtx.routeKey
        && reviewedView.agentId === opCtx.agentId
        && reviewedView.creationId === opCtx.creationId
        && reviewedView.bindingRevision === bindingRevision
        && reviewedView.filePath === relPath
        && reviewedView.content === draft.content
        && reviewedView.baseContentHash === draft.baseContentHash
        && reviewedView.bufferVersion === draft.bufferVersion
      );
      const rejectChangedReview = () => {
        const message = tr('creation.versions.reviewChangedBeforeApply', 'The document changed after you chose Apply. Review the current document before applying again.');
        showFeedback(false, message);
        onDone?.(false, message);
      };
      if (!isReviewedViewCurrent()) {
        rejectChangedReview();
        return;
      }
      if (applyingVersion.value || draft.versionApplyPaused) return;
      if (draft.isBinary || draft.diskChangedToBinary) {
        onDone?.(false, binaryDraftWarning());
        return;
      }
      if (draft.diskChangedOnDisk || draft.unconfirmedApply || draft.bindingMismatch || !isDraftPinnedToBinding(draft, opCtx)) {
        onDone?.(false, tr('creation.versions.resolveConflictFirst', 'Resolve the disk conflict before applying a full version.'));
        return;
      }

      stopAutoSave(draft);
      applyingVersion.value = true;
      draft.versionApplyPaused = true;
      let capturedBufferVersion = draft.bufferVersion;
      let capturedDraftContent = draft.content;
      let capturedOriginalHash = draft.baseContentHash;
      let capturedOriginalMtimeMs = draft.baseMtimeMs;
      let applyId = '';
      let hadUnsavedDraftDifferentFromDisk = false;
      try {
        const waitWhileBusy = () => new Promise(resolve => {
          if (!draft.saving && !draft.probingDisk && !draft.composingCount) return resolve();
          const stop = Vue.watch(
            () => Boolean(draft.saving || draft.probingDisk || draft.composingCount),
            busy => {
              if (!busy) {
                stop();
                resolve();
              }
            },
          );
        });
        await waitWhileBusy();
        if (!isOpCurrent(opCtx) || getDraft(opCtx.rootDir, draft.path, opCtx.agentId) !== draft) return;
        if (draft.unconfirmedSave) {
          const reconciled = await recoverUnconfirmedSave(draft, opCtx);
          if (!reconciled || !isOpCurrent(opCtx)) {
            onDone?.(false, tr('creation.versions.resolveConflictFirst', 'Resolve the disk conflict before applying a full version.'));
            return;
          }
        }
        if (draft.diskChangedOnDisk || draft.diskChangedToBinary) {
          onDone?.(false, tr('creation.versions.resolveConflictFirst', 'Resolve the disk conflict before applying a full version.'));
          return;
        }
        if (!isReviewedViewCurrent()) {
          rejectChangedReview();
          return;
        }
        if (!draft.baseContentHash) {
          onDone?.(false, tr('creation.workbench.autoSaveMetadataMissing', 'Auto-save could not verify the file version. Save manually.'));
          return;
        }

        capturedBufferVersion = draft.bufferVersion;
        capturedDraftContent = draft.content;
        capturedOriginalHash = draft.baseContentHash;
        capturedOriginalMtimeMs = draft.baseMtimeMs;
        hadUnsavedDraftDifferentFromDisk = Boolean(draft.isDirty && draft.content !== draft.savedContent);
        applyId = `apply-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`}`;
        const res = await docVersionsStore.applyVersion(
          opCtx.agentId,
          opCtx.creationId,
          bindingRevision,
          relPath,
          {
            versionId: version.id,
            applyId,
            expectedMtimeMs: draft.baseMtimeMs,
            expectedSize: draft.baseSize,
            expectedContentHash: draft.baseContentHash,
            draftContent: capturedDraftContent,
            diskBackupLabel: tr('creation.versions.diskBackupLabel', 'Before apply (disk)'),
            draftBackupLabel: tr('creation.versions.draftBackupLabel', 'Before apply (unsaved draft)'),
          },
        );
        if (getDraft(opCtx.rootDir, draft.path, opCtx.agentId) !== draft) return;
        if (res?.applied && typeof res.content === 'string') {
          if (draft.bufferVersion === capturedBufferVersion) {
            draft.content = res.content;
            draft.bufferVersion = (draft.bufferVersion || 0) + 1;
          }
          acceptSavedDocumentVersion(draft, res.content, res);
          showFeedback(true, tr('creation.versions.appliedNotice', 'Applied “{label}”. Previous version backed up.', { label: version.label }));
          onDone?.(true, tr('creation.versions.appliedNotice', 'Applied “{label}”. Previous version backed up.', { label: version.label }));
        }
      } catch (err) {
        if (getDraft(opCtx.rootDir, draft.path, opCtx.agentId) !== draft) return;
        if (err?.errorCode === 'file_conflict') {
          draft.diskChangedOnDisk = true;
          draft.diskConflictError = true;
        } else if (err?.errorCode === 'file_is_binary') {
          draft.diskChangedToBinary = true;
        } else if (creationStores.isAmbiguousRpcResult?.(err)) {
          // ACK lost: record unconfirmedApply separately instead of showing a
          // destructive disk-conflict banner. Probing disk against the original
          // and candidate hashes resolves safely without losing an unbacked draft.
          draft.unconfirmedApply = {
            creationId: opCtx.creationId,
            bindingRevision,
            relPath,
            applyId,
            versionId: version.id,
            versionLabel: version.label || version.id,
            originalHash: capturedOriginalHash,
            originalMtimeMs: capturedOriginalMtimeMs,
            candidateHash: version.contentHash || null,
            capturedBufferVersion,
            hadUnsavedDraftDifferentFromDisk,
          };
          draft.saveError = tr('creation.versions.applyOutcomeUnknown', 'Apply could not be confirmed. Check disk status before continuing.');
        }
        const message = err?.message || tr('creation.versions.applyFailed', 'Failed to apply version');
        if (isOpCurrent(opCtx)) showFeedback(false, message);
        onDone?.(false, message);
      } finally {
        draft.versionApplyPaused = false;
        applyingVersion.value = false;
        if (draft.isDirty && !draft.saveError && !draft.diskChangedOnDisk && !draft.diskChangedToBinary
          && !draft.unconfirmedApply && !draft.bindingMismatch && isOpCurrent(opCtx)) {
          queueAutoSave(draft, opCtx);
        }
      }
    };

    // ==================== Media Selection & Video Metadata ====================
    const findMediaItemByPath = (path) => (
      imageFiles.value.find(item => item.path === path)
      || videoFiles.value.find(item => item.path === path)
      || null
    );

    const onMediaLoad = (payload) => {
      const path = payload?.path;
      const url = payload?.url;
      if (!path) return;
      const item = findMediaItemByPath(path);
      if (!item) return;
      if (url && item.blobUrl && item.blobUrl !== url) return;
      item.previewLoading = false;
      item.previewError = null;
    };

    const onMediaError = (payload) => {
      const path = payload?.path;
      const url = payload?.url;
      if (!path) return;
      const item = findMediaItemByPath(path);
      if (!item) return;
      if (url && item.blobUrl && item.blobUrl !== url) return;
      item.previewLoading = false;
      item.previewError = payload?.message || tr('creation.workbench.previewUnavailable', 'Preview unavailable');
    };

    const selectImageAt = async (index) => {
      if (index < 0 || index >= imageFiles.value.length) return;
      const item = imageFiles.value[index];
      if (!item) return;
      selectedImagePath.value = item.path;
      const alreadyLoaded = item.isSvg ? item.svgText !== null : Boolean(item.blobUrl || item.previewUrl);
      if (!alreadyLoaded) {
        item.loading = true;
        item.previewLoading = true;
        await loadImageThumbnail(item, scanGeneration);
      }
    };

    const loadVideo = async (item, expectedGen = scanGeneration) => {
      const opCtx = captureOp();
      if (!item || !isOpCurrent(opCtx)) return;
      if (item.blobUrl) return;
      item.loading = true;
      item.loadError = null;
      item.previewLoading = true;
      item.previewError = null;
      try {
        const msg = await sendCorrelatedRequest({
          type: 'video_metadata',
          filePath: item.path,
        }, { timeoutMs: 20000, opCtx });
        if (!isOpCurrent(opCtx) || expectedGen !== scanGeneration) return;
        item.loading = false;
        if (msg.error || !msg.videoStream || !msg.previewUrl) {
          const errText = msg.error || tr('files.videoStreamUnavailable', 'Video stream unavailable');
          item.loadError = errText;
          item.previewError = errText;
          item.previewLoading = false;
          return;
        }
        const safeUrl = buildPreviewUrl(msg);
        if (!safeUrl) {
          const errText = tr('files.videoStreamUnavailable', 'Video stream unavailable');
          item.loadError = errText;
          item.previewError = errText;
          item.previewLoading = false;
          return;
        }
        item.blobUrl = safeUrl;
        item.previewLoading = false;
      } catch (err) {
        if (isOpCurrent(opCtx) && expectedGen === scanGeneration) {
          item.loading = false;
          item.previewLoading = false;
          item.loadError = err?.message || tr('files.videoStreamUnavailable', 'Video stream unavailable');
          item.previewError = item.loadError;
        }
      }
    };

    const selectVideoAt = async (index) => {
      if (index < 0 || index >= videoFiles.value.length) return;
      const item = videoFiles.value[index];
      if (!item) return;
      selectedVideoPath.value = item.path;
      await loadVideo(item, scanGeneration);
    };

    const matchesWorkspaceTargetPath = (item, normTarget) => {
      if (!item || !normTarget) return false;
      const normItemPath = normalizePath(item.path);
      if (normItemPath === normTarget) return true;
      if (item.relPath && normalizePath(item.relPath) === normTarget) return true;
      if (activeRootDir.value) {
        const joined = normalizePath(joinPath(activeRootDir.value, normTarget));
        if (joined === normItemPath) return true;
      }
      return false;
    };

    const resolveCreationRelativeMediaUrl = (resolvedPath) => {
      const norm = normalizePath(resolvedPath);
      if (!norm) return '';
      const img = imageFiles.value.find(item => matchesWorkspaceTargetPath(item, norm));
      if (!img || img.isSvg || getExt(img.name) === '.svg') return '';
      if (img.previewUrl && isSafeMediaUrl(img.previewUrl, localBlobUrls)) {
        return img.previewUrl;
      }
      if (!img.loadingThumb && !img.thumbError) {
        void loadImageThumbnail(img, scanGeneration);
      }
      return '';
    };

    const onCanvasRelativeLink = (payload) => {
      const norm = normalizePath(payload?.targetPath || '');
      if (!norm) return;
      const vidIdx = videoFiles.value.findIndex(item => matchesWorkspaceTargetPath(item, norm));
      if (vidIdx >= 0) {
        activeModality.value = 'videos';
        void selectVideoAt(vidIdx);
        return;
      }
      const imgIdx = imageFiles.value.findIndex(item => matchesWorkspaceTargetPath(item, norm));
      if (imgIdx >= 0) {
        activeModality.value = 'images';
        void selectImageAt(imgIdx);
        return;
      }
      const doc = docFiles.value.find(item => matchesWorkspaceTargetPath(item, norm));
      if (doc) {
        activeModality.value = 'docs';
        void openDocFile(doc);
      }
    };

    // ==================== Create Doc / Folder & Upload Media ====================
    const openMiniDialog = (mode) => {
      addMenuOpen.value = false;
      miniDialog.mode = mode;
      miniDialog.name = '';
      miniDialog.visible = true;
      Vue.nextTick(() => miniDialogInputRef.value?.focus());
    };

    const confirmMiniDialog = async () => {
      const name = miniDialog.name.trim();
      if (!name || !activeRootDir.value || miniDialog.submitting) return;
      if (!isSafeRelativeChildName(name)) {
        showFeedback(false, tr('creation.workbench.invalidPath', 'Invalid file or folder name'));
        return;
      }
      const opCtx = captureOp();
      if (!isOpCurrent(opCtx)) return;
      const filePath = joinPath(opCtx.rootDir, name);
      if (!isPathInsideRoot(filePath, opCtx.rootDir)) {
        showFeedback(false, tr('creation.workbench.invalidPath', 'Path must stay inside the Creation folder'));
        return;
      }
      miniDialog.submitting = true;
      const isDirectory = miniDialog.mode === 'folder';
      try {
        const msg = await sendCorrelatedRequest({
          type: 'create_file',
          filePath,
          isDirectory,
        }, { opCtx });
        if (!isOpCurrent(opCtx)) return;
        if (msg.success === false || msg.error) {
          showFeedback(false, msg.error || tr('creation.workbench.createFailed', 'Create failed'));
          return;
        }
        miniDialog.visible = false;
        miniDialog.name = '';
        if (!isDirectory) activeModality.value = 'docs';
        await scanWorkspace({ selectPath: isDirectory ? '' : filePath, opCtx });
      } catch (err) {
        if (isOpCurrent(opCtx)) showFeedback(false, err?.message || tr('creation.workbench.createFailed', 'Create failed'));
      } finally {
        if (isOpCurrent(opCtx)) miniDialog.submitting = false;
      }
    };

    const triggerMediaUpload = (target) => {
      addMenuOpen.value = false;
      if (target === 'images' || target === 'videos' || target === 'sources') {
        uploadTargetSubdir.value = target;
      } else if (activeModality.value === 'sources' || activeModality.value === 'images' || activeModality.value === 'videos') {
        uploadTargetSubdir.value = activeModality.value;
      } else {
        // From Docs, "Upload media" takes images and videos; each file goes to its own folder.
        uploadTargetSubdir.value = 'media';
      }
      const opCtx = captureOp(joinPath(activeRootDir.value, uploadTargetSubdir.value));
      uploadPickerContext = opCtx;
      Vue.nextTick(() => { if (isOpCurrent(opCtx)) uploadInputRef.value?.click(); });
    };

    const referenceSource = (node) => {
      const opCtx = captureOp();
      if (props.runtimeProvider !== 'yeaft' || !opCtx.sessionId || !opCtx.routeKey
        || !isOpCurrent(opCtx) || !opCtx.rootDir || node?.type !== 'file'
        || !isPathInsideRoot(node.path, joinPath(opCtx.rootDir, 'sources'))) return;
      addCanvasContextRef(opCtx.routeKey, { kind: 'source', filePath: node.path, fileName: node.name });
      showFeedback(true, tr('creation.workbench.sourceReferenced', 'Added to the session input'));
    };

    const onSourceRowClick = (node) => {
      if (!node) return;
      if (node.type === 'folder') {
        if (expandedSourceFolders.has(node.relPath)) expandedSourceFolders.delete(node.relPath);
        else expandedSourceFolders.add(node.relPath);
        return;
      }
      const ext = node.ext || getExt(node.name);
      if (DOC_EXTS.has(ext)) {
        const doc = docFiles.value.find(d => d.path === node.path) || node;
        activeModality.value = 'docs';
        void openDocFile(doc);
        return;
      }
      if (IMAGE_EXTS.has(ext)) {
        const idx = imageFiles.value.findIndex(i => i.path === node.path);
        if (idx >= 0) {
          activeModality.value = 'images';
          void selectImageAt(idx);
          return;
        }
      }
      if (VIDEO_EXTS.has(ext)) {
        const idx = videoFiles.value.findIndex(v => v.path === node.path);
        if (idx >= 0) {
          activeModality.value = 'videos';
          void selectVideoAt(idx);
          return;
        }
      }
      void downloadFile(node);
    };

    const requestDeleteSource = (node) => {
      if (!node?.path || deletingSourcePath.value) return;
      pendingDeleteSourcePath.value = node.path;
    };

    const cancelDeleteSource = () => {
      if (deletingSourcePath.value) return;
      pendingDeleteSourcePath.value = '';
    };

    const confirmDeleteSource = async (node) => {
      if (!node?.path || deletingSourcePath.value) return;
      const opCtx = captureOp(node.path);
      if (!opCtx.rootDir || !opCtx.creationId || !isOpCurrent(opCtx)) return;
      const sourcesRoot = joinPath(opCtx.rootDir, 'sources');
      if (!isPathInsideRoot(node.path, opCtx.rootDir) || !isPathInsideRoot(node.path, sourcesRoot)) {
        pendingDeleteSourcePath.value = '';
        showFeedback(false, tr('creation.workbench.invalidPath', 'Invalid source path'));
        return;
      }

      deletingSourcePath.value = node.path;
      try {
        const msg = await sendCorrelatedRequest({
          type: 'delete_files',
          paths: [node.path],
        }, { timeoutMs: 20000, opCtx });
        if (!isOpCurrent(opCtx)) return;
        if (msg.success === false || msg.error || (msg.errorCount > 0 && !msg.deletedCount)) {
          showFeedback(false, msg.error || msg.message || tr('creation.workbench.deleteSourceFailed', 'Failed to delete'));
          return;
        }
        pendingDeleteSourcePath.value = '';
        if (node.type === 'folder') {
          expandedSourceFolders.delete(node.relPath);
        }
        if (selectedImagePath.value && (selectedImagePath.value === node.path || isPathInsideRoot(selectedImagePath.value, node.path))) {
          selectedImagePath.value = '';
        }
        if (selectedVideoPath.value && (selectedVideoPath.value === node.path || isPathInsideRoot(selectedVideoPath.value, node.path))) {
          selectedVideoPath.value = '';
        }
        showFeedback(true, tr('creation.workbench.deletedSource', 'Deleted {name}', { name: node.name }));
        await scanWorkspace({ opCtx });
      } catch (err) {
        if (isOpCurrent(opCtx)) {
          showFeedback(false, err?.message || tr('creation.workbench.deleteSourceFailed', 'Failed to delete'));
        }
      } finally {
        if (isOpCurrent(opCtx)) deletingSourcePath.value = '';
      }
    };

    // "Upload media" from Docs: videos go to videos/, images to images/.
    const mediaSubdirFor = (file) => {
      const ext = getExt(file?.name || '');
      const type = String(file?.type || '');
      if (VIDEO_EXTS.has(ext) || type.startsWith('video/')) return 'videos';
      if (IMAGE_EXTS.has(ext) || type.startsWith('image/')) return 'images';
      return '';
    };

    const readUploadFile = file => new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        const bytes = new Uint8Array(reader.result);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }
        resolve({ name: file.name, data: btoa(binary) });
      };
      reader.onerror = () => resolve(null);
      reader.readAsArrayBuffer(file);
    });

    const onUploadInputChange = async (event) => {
      const selected = Array.from(event.target?.files || []);
      if (event.target) event.target.value = '';
      const target = uploadTargetSubdir.value;
      const opCtx = uploadPickerContext || captureOp(joinPath(activeRootDir.value, target));
      uploadPickerContext = null;
      if (!selected.length || !opCtx.rootDir || uploading.value || !isOpCurrent(opCtx)) return;
      const { rootDir } = opCtx;

      const bySubdir = new Map();
      for (const file of selected) {
        const subdir = target === 'media' ? mediaSubdirFor(file) : target;
        if (!subdir) continue;
        if (!bySubdir.has(subdir)) bySubdir.set(subdir, []);
        bySubdir.get(subdir).push(file);
      }
      if (!bySubdir.size) {
        showFeedback(false, tr('creation.workbench.uploadMediaTypes', 'Choose image or video files'));
        return;
      }

      const batches = [];
      for (const [subdir, files] of bySubdir) {
        const targetDir = joinPath(rootDir, subdir);
        if (!isSafeRelativeChildName(subdir)) {
          showFeedback(false, tr('creation.workbench.invalidPath', 'Invalid upload folder'));
          return;
        }
        if (!isPathInsideRoot(targetDir, rootDir)) {
          showFeedback(false, tr('creation.workbench.invalidPath', 'Upload destination must stay inside the Creation folder'));
          return;
        }
        const safeFiles = files.filter(file => (
          file
          && isSafeRelativeChildName(file.name)
          && !String(file.name).includes('/')
          && !String(file.name).includes('\\')
          && isPathInsideRoot(joinPath(targetDir, file.name), rootDir)
        ));
        if (!safeFiles.length) {
          showFeedback(false, tr('creation.workbench.invalidPath', 'Invalid filename for upload'));
          return;
        }
        batches.push({ targetDir, files: safeFiles });
      }

      uploading.value = true;
      let uploadedAny = false;
      try {
        for (const { targetDir, files } of batches) {
          const validFiles = (await Promise.all(files.map(readUploadFile))).filter(Boolean);
          if (!isOpCurrent(opCtx)) return;
          if (!validFiles.length) continue;

          // Ensure target subdir exists (ignore error if already exists)
          try {
            await sendCorrelatedRequest({
              type: 'create_file',
              filePath: targetDir,
              isDirectory: true,
            }, { timeoutMs: 10000, opCtx });
          } catch {}

          if (!isOpCurrent(opCtx)) return;
          const msg = await sendCorrelatedRequest({
            type: 'upload_to_dir',
            files: validFiles,
            dirPath: targetDir,
          }, { timeoutMs: 30000, opCtx });

          if (!isOpCurrent(opCtx)) return;
          if (msg.success === false || msg.error) {
            showFeedback(false, msg.error || tr('creation.workbench.uploadFailed', 'Upload failed'));
            if (uploadedAny) await scanWorkspace({ opCtx });
            return;
          }
          uploadedAny = true;
        }
        if (!uploadedAny) return;
        showFeedback(true, tr('creation.workbench.uploaded', 'Uploaded'));
        await scanWorkspace({ opCtx });
      } catch (err) {
        if (isOpCurrent(opCtx)) showFeedback(false, err?.message || tr('creation.workbench.uploadFailed', 'Upload failed'));
      } finally {
        if (isOpCurrent(opCtx)) uploading.value = false;
      }
    };

    // ==================== Cross-Capability Actions ====================
    const openWorkspaceInFiles = (dirOverride = '') => {
      const opCtx = captureOp(dirOverride || activeRootDir.value);
      const targetDir = opCtx.dirPath;
      window.dispatchEvent(new CustomEvent('workbench-open-capability', {
        detail: {
          routeKey: props.routeKey,
          capabilityId: 'files',
        },
      }));
      if (targetDir) {
        Vue.nextTick(() => {
          if (!isOpCurrent(opCtx)) return;
          window.dispatchEvent(new CustomEvent('workbench-files-open-dir', {
            detail: {
              routeKey: props.routeKey,
              workspaceGeneration: props.workspaceGeneration,
              agentId: props.agentId,
              dirPath: targetDir,
            },
          }));
        });
      }
    };

    const openFileInFiles = (file) => {
      if (!file?.path) return openWorkspaceInFiles();
      window.dispatchEvent(new CustomEvent('open-file-in-explorer', {
        detail: {
          filePath: file.path,
          agentId: props.agentId,
          conversationId: props.conversationId,
          workDir: activeRootDir.value || props.workDir,
          workbenchRouteKey: props.routeKey,
          workspaceGeneration: props.workspaceGeneration,
        },
      }));
    };

    const downloadFile = (file) => {
      if (!file) return;
      const name = file.name || 'download';
      const isSvgFile = Boolean(file.isSvg) || getExt(name) === '.svg';

      // For SVGs (and any text content), download via attachment-only application/octet-stream Blob revoked immediately
      if (isSvgFile && typeof (file.svgText ?? file.content) === 'string') {
        const blob = new Blob([file.svgText ?? file.content], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        try {
          const a = document.createElement('a');
          a.href = url;
          a.download = name;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        } finally {
          URL.revokeObjectURL(url);
        }
        return;
      }

      if (file.blobUrl) {
        if (!isSafeMediaUrl(file.blobUrl, localBlobUrls)) {
          showFeedback(false, tr('creation.workbench.unsafeUrl', 'Blocked unsafe download URL'));
          return;
        }
        const a = document.createElement('a');
        if (file.blobUrl.startsWith('blob:')) {
          a.href = file.blobUrl;
        } else {
          try {
            const url = new URL(file.blobUrl, `${location.protocol}//${location.host}`);
            url.searchParams.set('download', '1');
            a.href = url.href;
          } catch {
            showFeedback(false, tr('creation.workbench.unsafeUrl', 'Blocked unsafe download URL'));
            return;
          }
        }
        a.download = name;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        return;
      }

      if (typeof file.content === 'string') {
        const blob = new Blob([file.content], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        try {
          const a = document.createElement('a');
          a.href = url;
          a.download = name;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        } finally {
          URL.revokeObjectURL(url);
        }
      }
    };

    // ==================== Single Fenced Creation Activation ====================
    const activateWorkspace = async ({
      creation = null,
      creationId = '',
      rootDir = '',
      autoResolve = false,
      confirmDirty = true,
      bindCurrent = false,
      openSeq,
    } = {}, acceptActivation) => {
      if (autoResolve && (activeRootDir.value || showingSwitcher.value)) return { accepted: false };
      const epoch = ++activationEpoch;
      const ctx = captureRoute();
      const { agentId, sessionId } = ctx;
      const isCurrent = () => !isDeactivated && epoch === activationEpoch && isRouteCurrent(ctx)
        && (openSeq == null || openSeq === creationsStore.openWorkspaceSeq);
      if (!agentId || !isCurrent()) return { accepted: false };
      bindingFolder.value = false;
      loadingCreations.value = false;
      onboardingError.value = '';

      // 1. Ensure Creations list is loaded for this Agent (using actual `listCreations` method)
      const bucket = creationsStore.byAgent?.[agentId];
      if (!bucket?.loaded && typeof creationsStore.listCreations === 'function') {
        loadingCreations.value = true;
        try {
          await creationsStore.listCreations(agentId);
        } catch {} finally {
          if (isCurrent()) loadingCreations.value = false;
        }
        if (!isCurrent()) return { accepted: false };
      }

      const list = creationsStore.creationsForAgent(agentId) || [];
      let resolvedCreation = creation || null;
      const requestedRoot = String(rootDir || '').trim();

      // 2. Resolve target Creation / folder.
      if (autoResolve) {
        if (activeRootDir.value || showingSwitcher.value) return { accepted: false };
        const rememberedId = readCreationResume(routeResumeKey.value)?.creationId;
        if (rememberedId) {
          resolvedCreation = list.find(c => c?.id === rememberedId && String(c.rootDir || '').trim()) || null;
        }
        if (!resolvedCreation && props.sessionId) {
          resolvedCreation = list.find(c => c && c.sessionId === props.sessionId) || null;
        }
        if (!resolvedCreation && props.workDir) {
          if (typeof creationsStore.findByFolder === 'function') {
            try {
              resolvedCreation = (await creationsStore.findByFolder(agentId, props.workDir)) || null;
            } catch {
              resolvedCreation = null;
            }
            if (!isCurrent()) return { accepted: false };
          }
          if (!resolvedCreation) {
            const normWork = normalizePath(props.workDir);
            resolvedCreation = list.find(c => c && c.rootDir && normalizePath(c.rootDir) === normWork) || null;
          }
        }
        if (!resolvedCreation) return { accepted: false };
      } else {
        if (!resolvedCreation && creationId) {
          resolvedCreation = list.find(c => c?.id === creationId) || null;
        }
        if (!resolvedCreation && !creationId && requestedRoot && !bindCurrent) {
          const normTarget = normalizePath(requestedRoot);
          resolvedCreation = list.find(c => c?.rootDir && normalizePath(c.rootDir) === normTarget) || null;
          if (!resolvedCreation) {
            try {
              const found = await creationsStore.findByFolder?.(agentId, requestedRoot);
              // Pending bindings still need the store to resume materialization.
              if (found?.rootDir) resolvedCreation = found;
            } catch {
              // The bind action does its own lookup; surface its authoritative error.
            }
            if (!isCurrent()) return { accepted: false };
          }
        }
        if (!resolvedCreation?.id && !creationId && requestedRoot) {
          bindingFolder.value = true;
          try {
            const result = await creationsStore.bindFolderAsCreation({
              agentId, rootDir: requestedRoot, sessionId,
              ...(!bindCurrent ? { title: normalizePath(requestedRoot).split('/').filter(Boolean).pop() || 'Creation' } : {}),
            });
            if (!isCurrent()) return { accepted: false };
            if (result?.error) throw new Error(result.error);
            resolvedCreation = result?.creation || result;
            if (!resolvedCreation?.id || !String(resolvedCreation.rootDir || '').trim()) throw new Error();
          } catch (err) {
            if (isCurrent()) onboardingError.value = err?.message || tr('creation.workbench.bindFailed', 'Failed to open folder as Creation');
            return { accepted: false };
          } finally {
            if (isCurrent()) bindingFolder.value = false;
          }
        }
      }

      const resolvedId = resolvedCreation?.id || creationId;
      if (resolvedId && !String(resolvedCreation?.rootDir || '').trim()) {
        try {
          const ensured = await creationsStore.ensureWorkspace(agentId, resolvedId, requestedRoot ? { rootDir: requestedRoot } : {});
          if (!isCurrent()) return { accepted: false };
          if (ensured?.creation?.id === resolvedId) resolvedCreation = ensured.creation;
        } catch (err) {
          if (isCurrent()) onboardingError.value = err?.message || tr('creation.workbench.workspaceFailed', 'Failed to prepare workspace');
          return { accepted: false };
        }
      }

      if (!isCurrent()) return { accepted: false };
      const recordedRoot = resolvedCreation?.rootDir;
      if (!String(recordedRoot || '').trim()) {
        onboardingError.value = tr('creation.workbench.missingRootDir', 'This Creation does not have a workspace folder yet.');
        return { accepted: false };
      }
      if (!resolvedCreation?.id || (resolvedCreation.agentId && resolvedCreation.agentId !== agentId)) {
        onboardingError.value = tr('creation.workbench.workspaceFailed', 'Failed to prepare workspace');
        return { accepted: false };
      }

      const nextNormRoot = normalizePath(recordedRoot);
      const prevNormRoot = normalizePath(activeRootDir.value);
      const bindingRevision = resolvedCreation.workspaceBindingRevision || resolvedCreation.incarnation || resolvedCreation.createdAt || '';
      const changed = prevNormRoot !== nextNormRoot || activeCreation.value?.id !== resolvedCreation.id
        || activeBindingRevision.value !== bindingRevision;
      if (changed && prevNormRoot && confirmDirty && dirtyDrafts(prevNormRoot).length) {
        const confirmed = typeof window.confirm === 'function'
          ? window.confirm(tr('creation.workbench.unsavedSwitchConfirm', 'You have unsaved document changes in this Creation. Switch anyway?'))
          : true;
        if (!confirmed || !isCurrent()) return { accepted: false };
      }

      if (changed) resetWorkspace();
      activeCreation.value = resolvedCreation;
      activeRootDir.value = recordedRoot;
      if (changed) {
        const bindingKey = workbenchWorkspaceGeneration(String(bindingRevision || 'legacy'), nextNormRoot);
        workspaceResumeKey.value = creationResumeKey(ctx.ownerId, 'workspace', agentId, resolvedCreation.id, bindingKey);
        pendingResume = readCreationResume(workspaceResumeKey.value);
        docTreeOpen.value = !isNarrowContainer.value && pendingResume?.treeOpen !== false;
        if (CREATION_MODALITIES.has(pendingResume?.modality)) activeModality.value = pendingResume.modality;
      }
      writeCreationResume(routeResumeKey.value, { creationId: resolvedCreation.id });
      showingSwitcher.value = false;
      acceptActivation();
      const opCtx = captureOp();
      void scanWorkspace({ opCtx }).then(() => {
        if (!isOpCurrent(opCtx) || isDeactivated) return;
        // There may be unconfirmed saves for documents that are no longer selected.
        for (const draft of docDrafts.value.values()) {
          if (!draft.isDirty || !draft.unconfirmedSave || autoSaves.has(draft)) continue;
          draft.saveError = '';
          queueAutoSave(draft, opCtx);
        }
      });
      return { accepted: true };
    };

    const settleActivation = (receipt, accepted) => {
      if (!receipt || pendingActivation !== receipt) return;
      pendingActivation = null;
      creationsStore.resolveCreationActivation?.(receipt.openSeq, accepted && !isDeactivated
        && receipt.workspaceGeneration === props.workspaceGeneration, { workspaceGeneration: props.workspaceGeneration });
    };

    const activateTarget = async (target = {}) => {
      closeSourceFolderPicker();
      if (isDeactivated || (target.workspaceGeneration != null && target.workspaceGeneration !== props.workspaceGeneration)) {
        return { accepted: false };
      }
      if (target.openSeq != null && target.openSeq === pendingActivation?.openSeq) return;
      if (disposed || (target.autoResolve && (activeRootDir.value || showingSwitcher.value))) {
        if (target.openSeq != null) creationsStore.resolveCreationActivation?.(target.openSeq, false,
          { workspaceGeneration: props.workspaceGeneration });
        return { accepted: false };
      }
      settleActivation(pendingActivation, false);
      resetDocProbes();
      const receipt = target.openSeq != null
        ? { openSeq: target.openSeq, workspaceGeneration: props.workspaceGeneration } : null;
      pendingActivation = receipt;
      try {
        return await activateWorkspace(target, () => settleActivation(receipt, true));
      } finally {
        settleActivation(receipt, false);
      }
    };

    const resetWorkspace = () => {
      stopAllAutoSaves();
      workspaceEpoch += 1;
      resetDocProbes();
      scanGeneration += 1;
      if (refreshTimer) clearTimeout(refreshTimer);
      for (const [key, draft] of fallbackDrafts) {
        if (!draft.isDirty) fallbackDrafts.delete(key);
      }
      activeCreation.value = null;
      activeRootDir.value = '';
      canvasFocusSeq += 1;
      canvasFocusBatch.value = null;
      sessionGenBanner.value = null;
      workspaceResumeKey.value = '';
      pendingResume = null;
      activeModality.value = 'docs';
      activeDocPath.value = '';
      selectedImagePath.value = '';
      selectedVideoPath.value = '';
      docFiles.value = [];
      imageFiles.value = [];
      videoFiles.value = [];
      sourceFiles.value = [];
      sourceDirs.value = [];
      scanning.value = false;
      uploading.value = false;
      pendingDeleteSourcePath.value = '';
      deletingSourcePath.value = '';
      miniDialog.visible = false;
      miniDialog.submitting = false;
      feedback.value = null;
      expandedDocFolders.clear();
      expandedSourceFolders.clear();
      revokeAllLocalBlobUrls();
    };

    const cancelTargetActivation = () => {
      if (!pendingActivation) return;
      activationEpoch += 1;
      settleActivation(pendingActivation, false);
      bindingFolder.value = false;
      loadingCreations.value = false;
    };

    const showCreationSwitcher = () => {
      cancelTargetActivation();
      creationsStore.cancelPendingWorkspaceOpen?.();
      showingSwitcher.value = true;
    };

    const openCreateModal = () => {
      cancelTargetActivation();
      creationsStore.cancelPendingWorkspaceOpen?.();
      onboardingError.value = '';
      modalContext = { ...captureRoute(), epoch: activationEpoch };
      createModalOpen.value = true;
    };

    const onCreationCreated = async (payload) => {
      const ctx = modalContext || { ...captureRoute(), epoch: activationEpoch };
      modalContext = null;
      if (!payload?.creation?.id || !isRouteCurrent(ctx) || ctx.epoch !== activationEpoch) return;
      const created = payload.creation;
      const targetAgentId = payload.agentId || created.agentId || ctx.agentId;
      const targetSessionId = payload.sessionId || created.sessionId || '';
      const rootDir = payload.rootDir || created.rootDir || '';
      const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
      const crossRoute = targetAgentId !== ctx.agentId || targetSessionId !== ctx.sessionId;
      creationsStore.cancelPendingWorkspaceOpen?.();
      if (crossRoute) cancelTargetActivation();
      const epoch = crossRoute ? ++activationEpoch : activationEpoch + 1;
      const isCurrent = () => isRouteCurrent(ctx) && epoch === activationEpoch;
      try {
        if (crossRoute) {
          const result = await creationsStore.openCreationWorkspace(targetAgentId, created, {
            sessionId: targetSessionId, rootDir, initialPrompt: prompt, uiMode: chatStore?.uiMode || 'classic',
          });
          if (result?.promptError && isCurrent()) onboardingError.value = result.promptError;
          return; // Only the destination Workbench may scan this Creation.
        }
        const res = await activateTarget({ creation: created, rootDir });
        if (res?.accepted !== true || !prompt || !targetSessionId) return;
        const deliverPrompt = creationsStore.sendInitialCreationPrompt?.bind(creationsStore) || sendInitialCreationPrompt;
        if (!isCurrent()) return;
        const result = await deliverPrompt(targetAgentId, targetSessionId, prompt, {
          isOpenStillCurrent: isCurrent, routeReady: true, cosmosDelivery: chatStore?.uiMode === 'cosmos',
        });
        if (result?.ok === false && isCurrent()) onboardingError.value = result.error || 'Failed to send initial prompt';
      } catch (err) {
        if (isCurrent()) onboardingError.value = err?.message || tr('creation.workbench.workspaceFailed', 'Failed to prepare workspace');
      }
    };

    const bindCurrentFolder = () => {
      if (!props.workDir || bindingFolder.value) return;
      creationsStore.cancelPendingWorkspaceOpen?.();
      void activateTarget({ rootDir: props.workDir, bindCurrent: true });
    };

    const selectExistingCreation = async (item) => {
      if (!item) return;
      creationsStore.cancelPendingWorkspaceOpen?.();
      await activateTarget({
        creation: item,
        creationId: item.id || '',
        rootDir: item.rootDir || '',
      });
    };

    // ==================== Event Listeners & Watchers ====================
    const handleCreationCheckDirty = (event) => {
      const detail = event?.detail;
      if (!detail || disposed) return;
      if (detail.routeKey && detail.routeKey !== props.routeKey) return;
      if (detail.workspaceGeneration && detail.workspaceGeneration !== props.workspaceGeneration) return;
      if (detail.agentId && detail.agentId !== props.agentId) return;
      const drafts = dirtyDrafts();
      detail.dirtyCount = (detail.dirtyCount || 0) + drafts.length;
      if (Array.isArray(detail.dirtyFiles)) {
        detail.dirtyFiles.push(...drafts.map(draft => draft.name || draft.relPath || draft.path));
      }
    };

    const receiveCreationTarget = (detail) => {
      if (!detail || isDeactivated || disposed) return;
      if (detail.workspaceGeneration != null && detail.workspaceGeneration !== props.workspaceGeneration) return;
      if (detail.routeKey && detail.routeKey !== props.routeKey) return;
      if (detail.agentId && detail.agentId !== props.agentId) return;
      if (detail.seq && detail.seq <= lastHandledTargetSeq) return;
      if (detail.seq) lastHandledTargetSeq = detail.seq;
      void activateTarget({
        creationId: detail.creationId || '',
        rootDir: detail.rootDir || '',
        openSeq: detail.openSeq,
        workspaceGeneration: detail.workspaceGeneration,
      });
    };
    const handleCreationTargetEvent = event => receiveCreationTarget(event?.detail);

    const handleDocumentClick = (event) => {
      if (addMenuOpen.value && !addMenuWrap.value?.contains(event.target)) {
        addMenuOpen.value = false;
      }
      if (moreMenuOpen.value && !moreMenuWrap.value?.contains(event.target)) {
        moreMenuOpen.value = false;
      }
    };

    const onRootKeydown = (event) => {
      if (!event.defaultPrevented && event.key === 'Escape') {
        if (addMenuOpen.value) addMenuOpen.value = false;
        if (moreMenuOpen.value) moreMenuOpen.value = false;
        if (pendingDeleteSourcePath.value && !deletingSourcePath.value) {
          pendingDeleteSourcePath.value = '';
        }
        return;
      }
      if (!event.defaultPrevented && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        if (activeModality.value === 'docs' && event.target?.closest?.('.pair-side')) {
          event.preventDefault();
          return;
        }
        if (activeModality.value === 'docs' && activeDocFile.value?.isDirty) {
          event.preventDefault();
          void saveDoc();
        }
      }
    };

    Vue.watch(() => [props.routeKey, props.agentId, props.sessionId, props.workspaceGeneration], registerTabRoute);
    Vue.watch(() => [props.agentId, props.sessionId, props.routeKey, props.workspaceGeneration, browserOwnerId.value], () => {
      resetWorkspace();
      showingSwitcher.value = false;
      void activateTarget({ autoResolve: true });
    });

    // Watch injected target from WorkbenchPanel (covers first-mount race before window listener attaches)
    const injectedCreationTarget = Vue.inject('workbench-creation-target', null);
    if (injectedCreationTarget) {
      Vue.watch(
        () => injectedCreationTarget.seq,
        seq => { if (seq) receiveCreationTarget(injectedCreationTarget); },
        { immediate: true },
      );
    }

    // Watch pendingWorkbenchTarget only when CreationTab is mounted standalone
    // (without a parent WorkbenchPanel). When inside WorkbenchPanel, the panel
    // owns consuming pendingWorkbenchTarget (so maximize/expand is always applied)
    // and forwards the target via `providedCreationTarget`.
    if (!injectedCreationTarget) {
      Vue.watch(
        () => creationsStore.pendingWorkbenchTarget,
        (target) => {
          if (!target || isDeactivated) return;
          if (target.workspaceGeneration != null && target.workspaceGeneration !== props.workspaceGeneration) return;
          if (target.seq && target.seq === lastConsumedTargetSeq) return;
          if (target.agentId && target.agentId !== props.agentId) return;
          if (target.sessionId && target.sessionId !== props.sessionId) return;
          lastConsumedTargetSeq = target.seq || Date.now();
          void activateTarget({
            creationId: target.creationId || '',
            rootDir: target.rootDir || '',
            openSeq: target.openSeq,
            workspaceGeneration: target.workspaceGeneration,
          });
          creationsStore.clearPendingWorkbenchTarget?.(target.seq);
        },
        { immediate: true },
      );
    }

    // Load doc workflow states whenever activeCreation changes
    Vue.watch(
      () => activeCreation.value?.id,
      (creationId) => {
        if (!creationId || !props.agentId || typeof creationsStore.loadDocStates !== 'function') return;
        void creationsStore.loadDocStates(props.agentId, creationId).catch(() => {});
      },
      { immediate: true },
    );

    // Reference-file inventory + cached reader for multi-model Reference Context picker
    const refReadCache = new Map();
    const workspaceTextFiles = Vue.computed(() => {
      const seen = new Set();
      const out = [];
      const add = (entry) => {
        if (!entry) return;
        const rel = entry.relPath || relativePath(entry.path, activeRootDir.value);
        if (!rel || seen.has(rel)) return;
        if (!DOC_EXTS.has(getExt(entry.name || rel))) return;
        seen.add(rel);
        out.push({ path: entry.path, relPath: rel, name: entry.name || rel.split('/').at(-1), size: Number(entry.size) || 0 });
      };
      for (const f of docFiles.value) add(f);
      for (const f of sourceFiles.value) add(f);
      return out;
    });

    const writingCanvas = Vue.ref(null);
    const sourceBusy = path => {
      const entry = workspaceTextFiles.value.find(file => file.relPath === path);
      if (!entry || entry.path === activeDocPath.value) return true;
      const draft = getDraft(activeRootDir.value, entry.path);
      return Boolean(draft?.isDirty || draft?.saving || draft?.unconfirmedApply || draft?.diskChangedOnDisk);
    };
    const pairWorkspace = Vue.ref(null);
    const pairPath = Vue.ref('');
    const pairFocus = Vue.ref(false);
    const pairDraft = path => {
      const draft = getDraft(activeRootDir.value, path);
      if (draft && !isDraftPinnedToBinding(draft, captureOp())) {
        return { loadError: tr('creation.versions.bindingChangedDraftPreserved', 'Workspace binding changed; review the draft first.') };
      }
      return draft;
    };
    const openWriter = entry => {
      if (!entry) activeDocPath.value = '';
      else if (docFiles.value.includes(entry)) onDocTreeClick(entry);
    };
    const loadPair = entry => {
      if (disposed || isDeactivated || entry.path === activeDocPath.value || !docFiles.value.includes(entry)) return;
      if (isNarrowContainer.value) docTreeOpen.value = false;
      void openDocFile(entry, { select: false, forceReload: true });
    };
    const dragReference = (event, node) => {
      if (node.type !== 'file') return;
      event.dataTransfer.setData(referenceType, JSON.stringify([workspaceResumeKey.value, node.relPath]));
      event.dataTransfer.effectAllowed = 'copy';
    };
    // Use the host's own maximize action so the split can use the chat column too.
    let expandedForPair = false;
    const restorePairHost = () => {
      if (expandedForPair && liveStore.workbenchMaximized) liveStore.toggleWorkbenchMaximized?.();
      expandedForPair = false;
    };
    Vue.watch([pairFocus, activeModality, () => props.selectionCopyEnabled], ([focus, modality, visible]) => {
      if (!focus || modality !== 'docs' || !visible) return restorePairHost();
      if (!liveStore.workbenchMaximized && !isDeactivated && liveStore.toggleWorkbenchMaximized) {
        liveStore.toggleWorkbenchMaximized();
        expandedForPair = true;
      }
    });
    Vue.onBeforeUnmount(restorePairHost);
    Vue.onDeactivated(restorePairHost);

    const activeDocCurrentHash = Vue.computed(() => {
      const draft = activeDocDraft.value;
      if (!draft) return '';
      if (draft.isDirty && draft.content !== draft.savedContent) {
        return `dirty:${draft.bufferVersion || 0}:${(draft.content || '').length}`;
      }
      return draft.baseContentHash || '';
    });

    const readWorkspaceFileForRefs = async (relPath) => {
      const rootDir = activeRootDir.value;
      const bindingRevision = activeBindingRevision.value;
      if (!rootDir || !relPath) return null;
      const entry = workspaceTextFiles.value.find(f => f.relPath === relPath);
      const fullPath = entry?.path || joinPath(rootDir, relPath);
      const cacheKey = `${bindingRevision}:${relPath}:${entry?.size || 0}`;
      if (refReadCache.has(cacheKey)) return refReadCache.get(cacheKey);
      const opCtx = captureOp();
      const msg = await sendCorrelatedRequest({
        type: 'read_file',
        filePath: fullPath,
        ...(bindingRevision ? { expectedBindingRevision: bindingRevision } : {}),
      }, { opCtx });
      if (msg?.error || msg?.isBinary || msg?.binary || typeof msg?.content !== 'string') return null;
      const result = { content: msg.content, chars: msg.content.length };
      refReadCache.set(cacheKey, result);
      return result;
    };

    const focusSessionBatchOnCanvas = async (notice) => {
      if (!notice?.filePath || !notice?.batchId) return;
      const opCtx = captureOp();
      const seq = ++canvasFocusSeq;
      const isFocusCurrent = () => !isDeactivated && isOpCurrent(opCtx) && canvasFocusSeq === seq;
      sessionGenBanner.value = null;
      activeModality.value = 'docs';
      const targetRel = normalizePath(notice.filePath);
      let entry = docFiles.value.find(item => (
        normalizePath(item.relPath || relativePath(item.path, activeRootDir.value)) === targetRel
      ));
      if (!entry && activeRootDir.value) {
        await scanWorkspace({ opCtx });
        if (!isFocusCurrent()) return;
        entry = docFiles.value.find(item => (
          normalizePath(item.relPath || relativePath(item.path, activeRootDir.value)) === targetRel
        ));
      }
      if (!entry || !isFocusCurrent()) return;
      if (entry.path !== activeDocPath.value) void openDocFile(entry);
      canvasFocusBatch.value = {
        seq,
        filePath: entry.relPath,
        batchId: notice.batchId,
        openCompare: (Number(notice.versionCount) || 0) >= 2,
      };
    };

    const openSessionGenBannerTarget = () => {
      if (!sessionGenBanner.value) return;
      void focusSessionBatchOnCanvas(sessionGenBanner.value);
    };

    // Synchronize peer editors when a whole-version apply updates the disk head
    // in another tab for the same `(agentId, creationId, bindingRevision, filePath)`.
    let lastConsumedSessionBatchSeq = 0;
    const handlePendingSessionBatchNotice = () => {
      const notice = docVersionsStore?.sessionBatchNotice;
      if (!notice || isDeactivated || disposed) return;
      if (notice.seq <= lastConsumedSessionBatchSeq) return;
      if (notice.agentId && notice.agentId !== props.agentId) return;
      if (notice.creationId !== (activeCreation.value?.id || '')) return;
      if (notice.bindingRevision && notice.bindingRevision !== (activeBindingRevision.value || '')) return;
      lastConsumedSessionBatchSeq = notice.seq;
      const targetRel = normalizePath(notice.filePath);
      const currentRel = normalizePath(activePersistableDocPath.value || '');
      const editingOtherDirtyDoc = Boolean(
        activeDocDraft.value?.isDirty
        && currentRel
        && currentRel !== targetRel,
      );
      if (editingOtherDirtyDoc) {
        sessionGenBanner.value = {
          ...notice,
          fileName: notice.filePath.split('/').at(-1) || notice.filePath,
        };
      } else {
        void focusSessionBatchOnCanvas(notice);
      }
    };

    if (docVersionsStore) {
      Vue.watch(
        () => [docVersionsStore.sessionBatchNoticeSeq, activeCreation.value?.id, activeBindingRevision.value],
        () => {
          const notice = docVersionsStore.sessionBatchNotice;
          if (!notice || (Date.now() - (notice.ts || 0)) > 15_000) return;
          handlePendingSessionBatchNotice();
        },
        { immediate: true },
      );

      Vue.watch(
        () => docVersionsStore.headChangeSeq,
        () => {
          const notice = docVersionsStore.headChangeNotice;
          if (!notice || isDeactivated || disposed) return;
          if (notice.agentId !== props.agentId) return;
          if (notice.creationId !== (activeCreation.value?.id || '')) return;
          if (notice.bindingRevision !== (activeBindingRevision.value || '')) return;
          const matchingEntry = docFiles.value.find(entry => (
            normalizePath(entry.relPath || relativePath(entry.path, activeRootDir.value)) === normalizePath(notice.filePath)
          ));
          if (!matchingEntry) return;
          const draft = getDraft(activeRootDir.value, matchingEntry.path, props.agentId);
          // Skip only if this tab already reflects BOTH the exact contentHash AND
          // exact mtimeMs/size (applying a byte-identical version still bumps mtimeMs).
          const sameHash = Boolean(draft && notice.contentHash && draft.baseContentHash === notice.contentHash);
          const sameMtime = notice.mtimeMs == null || (draft?.baseMtimeMs != null && Math.abs(draft.baseMtimeMs - notice.mtimeMs) <= 1);
          const sameSize = notice.size == null || draft?.baseSize === notice.size;
          if (draft && sameHash && sameMtime && sameSize && !draft.unconfirmedApply) {
            return;
          }
          // Refresh clean buffers or probe dirty buffers without stealing activeDocPath
          // from a user currently editing a different document.
          if (matchingEntry.path === activeDocPath.value || draft?.loaded) {
            void openDocFile(matchingEntry, { forceReload: true, select: matchingEntry.path === activeDocPath.value });
          }
        },
      );
    }

    Vue.watch([activeModality, activeDocPath, docTreeOpen, selectedImagePath, selectedVideoPath], () => {
      const opCtx = captureOp();
      if (isDeactivated || !isOpCurrent(opCtx) || !workspaceResumeKey.value) return;
      const modality = activeModality.value;
      const mediaPath = modality === 'images' ? selectedImagePath.value : modality === 'videos' ? selectedVideoPath.value : '';
      const treeOpen = isNarrowContainer.value ? readCreationResume(workspaceResumeKey.value)?.treeOpen : docTreeOpen.value;
      writeCreationResume(workspaceResumeKey.value, {
        modality, treeOpen,
        docPath: relativePath(activeDocPath.value, opCtx.rootDir) || pendingResume?.docPath || '',
        mediaPath: relativePath(mediaPath, opCtx.rootDir) || (pendingResume?.modality === modality ? pendingResume.mediaPath : ''),
      });
    }, { flush: 'post' });

    // Watch active modality to lazily pump thumbnails when switching to Images
    Vue.watch(activeModality, (mod) => {
      if (mod !== 'sources' && !deletingSourcePath.value) {
        pendingDeleteSourcePath.value = '';
      }
      if (mod === 'images' && imageFiles.value.length > 0) {
        void pumpImageThumbnails(imageFiles.value, scanGeneration);
      }
    });

    // Auto-refresh when Agent finishes processing a turn in this Session
    const sessionProcessing = Vue.computed(() => (
      typeof liveStore.isYeaftSessionProcessing === 'function'
        ? Boolean(liveStore.isYeaftSessionProcessing(props.sessionId, props.agentId))
        : false
    ));

    Vue.watch(sessionProcessing, (nowProcessing, wasProcessing) => {
      if (wasProcessing && !nowProcessing && activeRootDir.value) {
        if (refreshTimer) clearTimeout(refreshTimer);
        const opCtx = captureOp();
        refreshTimer = setTimeout(() => {
          void scanWorkspace({ reloadActiveDoc: true, opCtx });
        }, 450);
      }
    });

    const syncContainerNarrowState = (width) => {
      if (!width || width <= 0) return;
      const narrow = width <= 900;
      if (narrow !== isNarrowContainer.value) {
        isNarrowContainer.value = narrow;
        docTreeOpen.value = !narrow && readCreationResume(workspaceResumeKey.value)?.treeOpen !== false;
      }
    };

    Vue.onMounted(() => {
      window.addEventListener('workbench-message', handleWorkbenchMessage);
      window.addEventListener('workbench-message', handleSourceFolderPickerMessage);
      window.addEventListener('workbench-creation-target', handleCreationTargetEvent);
      window.addEventListener('creation-check-dirty', handleCreationCheckDirty);
      window.addEventListener('workbench-close-creation-capability', handleCreationCheckDirty);
      document.addEventListener('click', handleDocumentClick);
      registerTabRoute();
      if (rootEl.value) {
        const rectWidth = rootEl.value.getBoundingClientRect?.().width || rootEl.value.clientWidth || 0;
        syncContainerNarrowState(rectWidth);
        if (typeof ResizeObserver !== 'undefined') {
          containerResizeObserver = new ResizeObserver((entries) => {
            const w = entries[0]?.contentRect?.width || rootEl.value?.clientWidth || 0;
            syncContainerNarrowState(w);
          });
          containerResizeObserver.observe(rootEl.value);
        }
      }
      if (activationEpoch === 0) {
        void activateTarget({ autoResolve: true });
      }
    });

    Vue.onDeactivated(() => {
      stopAllAutoSaves();
      closeSourceFolderPicker();
      isDeactivated = true;
      if (pendingActivation) cancelTargetActivation();
      else activationEpoch += 1;
      bindingFolder.value = false;
      loadingCreations.value = false;
    });

    Vue.onActivated(() => {
      const reactivated = isDeactivated;
      isDeactivated = false;
      resetDocProbes();
      receiveCreationTarget(injectedCreationTarget?.seq ? injectedCreationTarget : null);
      if (reactivated && !activeRootDir.value && !pendingActivation && !loadingCreations.value) {
        void activateTarget({ autoResolve: true });
      }
      if (activeDocFile.value?.isDirty) {
        const entry = docFiles.value.find(d => d.path === activeDocPath.value);
        if (entry) void openDocFile(entry, { forceReload: true });
      }
      if (reactivated) {
        resumeAutoSaves();
        pairWorkspace.value?.refresh();
      }
    });

    Vue.onBeforeUnmount(() => {
      stopAllAutoSaves();
      disposed = true;
      settleActivation(pendingActivation, false);
      unregisterTabRoute();
      window.removeEventListener('creation-check-dirty', handleCreationCheckDirty);
      window.removeEventListener('workbench-close-creation-capability', handleCreationCheckDirty);
      revokeAllLocalBlobUrls();
    });

    Vue.onUnmounted(() => {
      activationEpoch += 1;
      closeSourceFolderPicker();
      window.removeEventListener('workbench-message', handleWorkbenchMessage);
      window.removeEventListener('workbench-message', handleSourceFolderPickerMessage);
      window.removeEventListener('workbench-creation-target', handleCreationTargetEvent);
      document.removeEventListener('click', handleDocumentClick);
      if (feedbackTimer) clearTimeout(feedbackTimer);
      if (refreshTimer) clearTimeout(refreshTimer);
      if (containerResizeObserver) {
        containerResizeObserver.disconnect();
        containerResizeObserver = null;
      }
      for (const entry of pendingRequests.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('Creation workspace closed'));
      }
      pendingRequests.clear();
      revokeAllLocalBlobUrls();
    });

    return {
      categories: CREATION_CATEGORIES,
      rootEl,
      addMenuWrap,
      moreMenuWrap,
      uploadInputRef,
      miniDialogInputRef,
      activeCreation,
      activeRootDir,
      workspaceResumeKey,
      showingSwitcher,
      showOnboarding,
      loadingCreations,
      bindingFolder,
      onboardingError,
      createModalOpen,
      agentCreations,
      activeTitle,
      activeCategory,
      showImagesTab,
      showVideosTab,
      activeSwatchClass,
      activeDocStatus,
      activeModality,
      docTreeOpen, writingCanvas, sourceBusy, dragReference, pairWorkspace, pairPath, pairFocus, pairDraft, loadPair, openWriter,
      isNarrowContainer, docTreeId, docTreeWidth, resizeDocTree,
      addMenuOpen,
      moreMenuOpen,
      scanning,
      uploading,
      importingFolder,
      canImportSourceFolder,
      sourceFolderPickerOpen,
      sourceFolderPickerState,
      openSourceFolderPicker,
      closeSourceFolderPicker,
      loadSourceFolderPickerDir,
      sourceFolderPickerEditPath,
      confirmSourceFolderPicker,
      uploadAccept,
      feedback,
      miniDialog,
      docFiles,
      imageFiles,
      videoFiles,
      sourceFiles, libraryMarkdownPaths,
      sourceDirs,
      expandedDocFolders,
      expandedSourceFolders,
      flattenedDocTree,
      flattenedSourceTree,
      pendingDeleteSourcePath,
      deletingSourcePath,
      sourceExtLabel,
      onSourceRowClick,
      referenceSource,
      requestDeleteSource,
      cancelDeleteSource,
      confirmDeleteSource,
      docDrafts,
      activeDocPath,
      activeDocFile,
      activePersistableDocPath,
      activeDocDraft,
      activeDocSaveState,
      activeBindingRevision,
      applyingVersion,
      applyVersionToActiveDoc,
      verifyUnconfirmedApplyOnActiveDoc,
      snapshotActiveDocFromDisk,
      workspaceTextFiles,
      activeDocCurrentHash,
      readWorkspaceFileForRefs,
      canvasFocusBatch,
      sessionGenBanner,
      openSessionGenBannerTarget,
      selectedImagePath,
      activeImageIndex,
      activeImageFile,
      selectedVideoPath,
      activeVideoIndex,
      activeVideoFile,
      mediaPreviewVersion,
      tr,
      shortenPath,
      kindSwatchClass,
      formatSize,
      isDocDirty,
      docStatusForRelPath,
      onDocStatusChange,
      toggleAddMenu,
      toggleMoreMenu,
      onMoreRefresh,
      onMoreOpenInFiles,
      onMoreSwitchCreation,
      onChangeCategory,
      showCreationSwitcher,
      openCreateModal,
      onCreationCreated,
      bindCurrentFolder,
      selectExistingCreation,
      scanWorkspace,
      refreshWorkspace,
      onDocTreeClick,
      onDocContentUpdate,
      onDocCompositionChange,
      saveDoc,
      retryActiveDocRead,
      reloadActiveDocFromDisk,
      overwriteActiveDocOnDisk,
      selectImageAt,
      selectVideoAt,
      resolveCreationRelativeMediaUrl,
      onCanvasRelativeLink,
      onMediaLoad,
      onMediaError,
      openMiniDialog,
      confirmMiniDialog,
      triggerMediaUpload,
      onUploadInputChange,
      openWorkspaceInFiles,
      openFileInFiles,
      downloadFile,
      onRootKeydown,
    };
  },
};
