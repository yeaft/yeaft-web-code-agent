import { handleWorkbenchBrowserLink, openWorkbenchBrowser } from '../utils/workbench-browser.js';
import { getFileIconSvg, getFolderIconSvg } from '../utils/fileIcons.js';
import { createFindReplace } from './files/findReplace.js';
import { createFileOperations } from './files/fileOperations.js';
import { createFileTree } from './files/fileTree.js';
import { createFileEditor, getFileType, isPreviewableTextFile, updateFileText } from './files/fileEditor.js';
import { createFilePreview } from './files/filePreview.js';
import SvgPreview from './files/SvgPreview.js';
import CsvPreview from './files/CsvPreview.js';
import FilePreviewFallback from './files/FilePreviewFallback.js';
import SpreadsheetPreview from './files/SpreadsheetPreview.js';
import FileCanvasView, { isBinaryDocument, isCanvasSupportedFile } from './workbench/FileCanvasView.js';
import { isSafeSameOriginPreviewUrl } from './cosmos/creations/sanitize.js';
import { createQuickOpen } from './files/quickOpen.js';
import { createFolderPicker } from './files/folderPicker.js';
import { createFileTabs } from './files/fileTabs.js';
import { createWsHandler } from './files/wsHandler.js';
import { directoryBreadcrumbs, normalizeBrowserPath, parentDirectory } from '../utils/folder-picker-path.js';
import { openImagePreview } from '../utils/imagePreview.js';
import NavigationIcon from './NavigationIcon.js';
import {
  createRouteBoundWorkbenchStore,
  workbenchRouteKey,
  workbenchWorkspaceGeneration,
} from '../utils/workbench-route.js';

export function updateMediaPreviewState(file, event, errorMessage = '') {
  const eventSrc = event?.currentTarget?.src || event?.target?.src;
  if (!file?.blobUrl || !eventSrc) return false;
  let expectedSrc = file.blobUrl;
  try {
    expectedSrc = new URL(file.blobUrl, `${location.protocol}//${location.host}`).href;
  } catch {}
  if (eventSrc !== expectedSrc) return false;
  file.previewLoading = false;
  file.previewError = errorMessage || null;
  return true;
}

// Compatibility export for image-specific callers and tests.
export const updateImagePreviewState = updateMediaPreviewState;

/** Fence directory replies synchronously, but retry only after the current
 * socket has completed authentication and the route protocol handshake. */
export function watchFilesConnection(liveStore, { tree, tabs, runtimeProvider }) {
  const ready = () => liveStore.connectionState === 'connected'
    && liveStore.authenticated === true
    && liveStore.workbenchRouteProtocolSupported === true
    && (runtimeProvider !== 'work-center' || liveStore.workCenterWorkbenchProtocolSupported === true);
  Vue.watch(ready, (isReady, wasReady) => {
    if (!isReady) {
      tree.interruptDirectoryLoads();
      if (wasReady) tabs.interruptFileReads();
    }
  }, { flush: 'sync', immediate: true });
  // Observe all handshake fields as a fresh tuple: even a ready → unready →
  // ready transition in one tick must resume the synchronously fenced loads.
  // auth_result also resets protocol flags after setting authenticated, so a
  // synchronous retry here could send before client_hello_ack.
  Vue.watch(() => [
    liveStore.connectionState, liveStore.authenticated,
    liveStore.workbenchRouteProtocolSupported, liveStore.workCenterWorkbenchProtocolSupported,
  ], () => {
    if (ready()) tree.resumeDirectoryLoads();
  }, { flush: 'post' });
}

export function createFileCloseEventHandlers({ liveStore, props, tabs, isDisposed }) {
  const isCurrentEvent = event => (
    event.detail?.routeKey === props.routeKey
    && event.detail?.workspaceGeneration === props.workspaceGeneration
  );
  const isMountedWorkspaceCurrent = (routeKey, workspaceGeneration) => {
    const liveRouteKey = workbenchRouteKey(liveStore.activeSessionRoute);
    const liveWorkspaceGeneration = workbenchWorkspaceGeneration(liveRouteKey, liveStore.effectiveWorkDir);
    return !isDisposed()
      && props.routeKey === routeKey
      && props.workspaceGeneration === workspaceGeneration
      && liveRouteKey === routeKey
      && liveWorkspaceGeneration === workspaceGeneration;
  };
  const handleSelectFileItem = event => {
    if (!isCurrentEvent(event)) return;
    const index = tabs.openFiles.value.findIndex(file => file.path === event.detail.path);
    if (index >= 0) tabs.switchToTab(index);
  };
  const handleCloseFileItem = async event => {
    if (!isCurrentEvent(event)) return;
    const routeKey = event.detail.routeKey;
    const workspaceGeneration = event.detail.workspaceGeneration;
    const requestedRevision = tabs.tabRevision.value;
    const target = tabs.openFiles.value.find(file => file.path === event.detail.path);
    if (!target) return;
    const canCommit = () => isMountedWorkspaceCurrent(routeKey, workspaceGeneration)
      && tabs.tabRevision.value === requestedRevision
      && tabs.openFiles.value.includes(target);
    const index = tabs.openFiles.value.indexOf(target);
    if (index >= 0) await tabs.closeFileTab(index, { canCommit });
  };
  const handleCloseFilesCapability = async event => {
    if (!isCurrentEvent(event) || typeof event.detail.resolve !== 'function') return;
    const routeKey = event.detail.routeKey;
    const workspaceGeneration = event.detail.workspaceGeneration;
    const requestedRevision = tabs.tabRevision.value;
    const canCommit = () => isMountedWorkspaceCurrent(routeKey, workspaceGeneration)
      && tabs.tabRevision.value === requestedRevision;
    const closed = tabs.openFiles.value.length === 0
      ? canCommit()
      : await tabs.closeAllTabs({ canCommit });
    event.detail.resolve(closed && canCommit() && tabs.openFiles.value.length === 0);
  };
  const handleCloseFileItems = async event => {
    if (!isCurrentEvent(event) || typeof event.detail.resolve !== 'function') return;
    const routeKey = event.detail.routeKey;
    const workspaceGeneration = event.detail.workspaceGeneration;
    const requestedRevision = tabs.tabRevision.value;
    const requestedPaths = new Set(Array.isArray(event.detail.paths) ? event.detail.paths : []);
    const targets = tabs.openFiles.value.filter(file => requestedPaths.has(file.path));
    const canCommit = () => isMountedWorkspaceCurrent(routeKey, workspaceGeneration)
      && tabs.tabRevision.value === requestedRevision
      && targets.every(file => tabs.openFiles.value.includes(file));
    const indices = targets.map(file => tabs.openFiles.value.indexOf(file)).filter(index => index >= 0);
    const closed = indices.length === 0 ? canCommit() : await tabs.closeFileTabs(indices, { canCommit });
    event.detail.resolve(closed && canCommit());
  };
  return {
    isCurrentEvent,
    handleSelectFileItem,
    handleCloseFileItem,
    handleCloseFileItems,
    handleCloseFilesCapability,
  };
}

export default {
  name: 'FilesTab',
  components: { NavigationIcon, SvgPreview, CsvPreview, FilePreviewFallback, SpreadsheetPreview, FileCanvasView },
  props: {
    treeInitiallyVisible: { type: Boolean, default: true },
    routeKey: { type: String, required: true },
    runtimeProvider: { type: String, required: true },
    agentId: { type: String, required: true },
    sessionId: { type: String, default: '' },
    workItemId: { type: String, default: '' },
    conversationId: { type: String, required: true },
    workDir: { type: String, default: '' },
    workspaceGeneration: { type: String, required: true },
    workspaceLocked: { type: Boolean, default: false },
  },
  template: `
    <div class="files-tab file-two-col" :class="{ 'mobile-editor-view': isMobile && mobileView === 'editor', 'tree-collapsed': !treeVisible }" ref="rootEl">
      <div class="file-tree-collapsed-rail" v-if="!treeVisible">
        <button
          type="button"
          class="file-tree-expand-btn"
          @click="treeVisible = true"
          :title="$t('files.showTree')"
          :aria-label="$t('files.showTree')"
          aria-expanded="false"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2zm10 14H4V8h16v10z"/></svg>
        </button>
      </div>
      <!-- 左栏: 层级目录树 -->
      <div class="file-col-tree" :class="{ 'drop-active': externalDropActive }" :style="{ flex: '0 0 ' + treePanelWidth + 'px', transition: isTreeResizing ? 'none' : undefined, fontSize: fontSize + 'px' }" @wheel.ctrl="onWheel"
        @dragover.prevent="onTreeDragOver($event)"
        @dragleave="onTreeDragLeave($event)"
        @drop.prevent="onTreeDrop($event)"
      >
        <!-- VS Code 风格 Header: 路径输入模式 -->
        <div class="file-tree-header" v-if="editingTreePath">
          <input
            ref="treePathInputRef"
            v-model="treePath"
            :placeholder="$t('files.enterPath')"
            @keypress.enter="confirmTreePath"
            @keydown.escape="cancelTreePathEdit"
            @blur="cancelTreePathEdit"
            class="tree-path-input"
          />
          <button
            type="button"
            class="vscode-action-btn file-tree-collapse-btn"
            @mousedown.prevent
            @click.stop="treeVisible = false"
            :title="$t('files.hideTree')"
            :aria-label="$t('files.hideTree')"
            aria-expanded="true"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M8.59 16.59 13.17 12 8.59 7.41 10 6l6 6-6 6z"/></svg>
          </button>
        </div>
        <!-- VS Code 风格 Header: 正常模式 -->
        <div class="file-tree-header vscode-header" :class="{ 'tree-navigation-current': sameTreePath(navigationPath, treeRootPath) }" v-else>
          <div class="vscode-folder-row">
            <span class="vscode-folder-name" :title="treeRootPath || $t('files.notLoaded')">{{ rootFolderName }}</span>
            <div class="vscode-folder-actions" v-if="treeRootPath" @click.stop>
              <input ref="uploadPicker" type="file" multiple hidden @change="pickUploads" />
              <button type="button" class="vscode-action-btn" @click="$refs.uploadPicker.click()" :title="$t('files.uploadLimit')" :aria-label="$t('files.uploadLimit')">
                <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M12 16V3m-6 6 6-6 6 6M4 15v5h16v-5"/></svg>
              </button>
              <button class="vscode-action-btn" @click="showNewFileDialog('file')" :title="$t('files.newFile')">
                <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm2 14h-3v3h-2v-3H8v-2h3v-3h2v3h3v2zm-3-7V3.5L18.5 9H13z"/></svg>
              </button>
              <button class="vscode-action-btn" @click="showNewFileDialog('directory')" :title="$t('files.newFolder')">
                <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M20 6h-8l-2-2H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-1 8h-3v3h-2v-3h-3v-2h3V9h2v3h3v2z"/></svg>
              </button>
              <button class="vscode-action-btn" @click="refresh" :title="$t('common.refresh')">
                <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M17.65 6.35A7.958 7.958 0 0012 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0112 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>
              </button>
              <button v-if="!workspaceLocked" class="vscode-action-btn" @click="openFolderPicker" :title="$t('files.openFolder')">
                <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M20 6h-8l-2-2H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 12H4V8h16v10z"/></svg>
              </button>
              <button v-if="canOpenCreation" type="button" class="vscode-action-btn" @click="openFolderInCreation(treeRootPath)" :title="$t('files.openFolderInCreation')" :aria-label="$t('files.openFolderInCreation')">
                <span aria-hidden="true">✦</span>
              </button>
            </div>
            <button
              type="button"
              class="vscode-action-btn file-tree-collapse-btn"
              @click.stop="treeVisible = false"
              :title="$t('files.hideTree')"
              :aria-label="$t('files.hideTree')"
              aria-expanded="true"
            >
              <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M8.59 16.59 13.17 12 8.59 7.41 10 6l6 6-6 6z"/></svg>
            </button>
          </div>
        </div>
        <!-- 文件选中操作 -->
        <div class="file-ops-toolbar" v-if="selectedPaths.size > 0">
          <button class="wb-btn-sm file-op-danger" @click="deleteSelected" :title="$t('files.deleteSelected')" :disabled="fileOperating">
            <svg viewBox="0 0 24 24" width="12" height="12"><path fill="currentColor" d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
            {{ selectedPaths.size }}
          </button>
          <button class="wb-btn-sm" @click="openMoveDialog" :title="$t('files.moveSelected')" :disabled="fileOperating">
            <svg viewBox="0 0 24 24" width="12" height="12"><path fill="currentColor" d="M20 6h-8l-2-2H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-6 12l-4-4h3V10h2v4h3l-4 4z"/></svg>
          </button>
          <button class="wb-btn-sm" @click="clearSelection" :title="$t('files.clearSelection')">
            <NavigationIcon name="close" :size="12" />
          </button>
        </div>
        <!-- 操作反馈 -->
        <div v-if="uploadRows.length" class="files-uploads">
          <div v-for="row in uploadRows" :key="row.id" class="files-upload" :data-state="row.state">
            <span class="files-upload-name" :title="row.path || row.dir + '/' + row.name">{{ row.name }}</span>
            <span role="status">{{ row.state === 'queued' ? $t('files.queued') : row.percent + '%' }}</span>
            <button type="button" v-if="row.state === 'failed' && row.file" class="btn-ghost" @click="retryUpload(row)">{{ $t('common.retry') }}</button>
            <button type="button" class="btn-ghost" :disabled="row.state === 'sending' && row.committing" @click="removeUpload(row)"
              :aria-label="$t(row.state === 'sending' || row.state === 'queued' ? 'common.cancel' : 'common.close') + ' ' + row.name">&times;</button>
            <small v-if="row.transport">{{ $t('files.' + row.transport) }} · {{ row.speed || '0' }} MiB/s</small>
            <progress :value="row.percent" max="100" :aria-label="row.name"></progress>
            <span role="alert" v-if="row.error">{{ row.error }}</span>
          </div>
        </div>
        <div v-if="fileOpFeedback" class="file-op-feedback" :class="fileOpFeedback.ok ? 'success' : 'error'">
          {{ fileOpFeedback.message }}
        </div>
        <!-- 文件搜索行 -->
        <div class="file-search-row">
          <input v-model="searchQuery" @input="onSearchInput" placeholder="Search files... (Ctrl+P)" class="file-search-input" />
          <button v-if="searchQuery" class="file-search-clear" @click="clearSearch">&times;</button>
        </div>
        <div class="file-tree-content">
          <!-- 搜索结果模式 -->
          <template v-if="searchQuery && searchResults.length > 0">
            <div
              v-for="r in searchResults" :key="r.fullPath"
              class="tree-item tree-file file-search-result-item"
              @click="onSearchResultClick(r)"
            >
              <span class="tree-icon" v-html="r.type === 'directory' ? getFolderIcon(false) : getFileIconHtml(r.name)"></span>
              <span class="tree-name">{{ r.name }}</span>
              <span class="file-search-result-path">{{ r.path }}</span>
            </div>
          </template>
          <template v-else-if="searchQuery && searchResults.length === 0 && !searchLoading">
            <div class="tree-empty">{{ $t('files.noMatch') }}</div>
          </template>
          <template v-else-if="searchQuery && searchLoading">
            <div class="file-tree-loading">{{ $t('files.searching') }}</div>
          </template>
          <!-- 正常树模式 -->
          <template v-else>
            <div class="file-tree-loading" v-if="getTreeNode(treeRootPath)?.loading">{{ $t('files.loadingTree') }}</div>
            <div class="file-tree-list" v-else>
              <div
                v-for="entry in flattenedTree"
                :key="entry.path"
                :data-tree-path="entry.path"
                class="tree-item"
                :class="{
                  'tree-dir': entry.type === 'directory',
                  'tree-file': entry.type === 'file',
                  'tree-expanded': entry.type === 'directory' && getTreeNode(entry.path)?.expanded,
                  'tree-selected': selectedPaths.has(entry.path),
                  'tree-navigation-current': sameTreePath(navigationPath, entry.path),
                  'drag-over': dragState.dropTarget === entry.path && entry.type === 'directory'
                }"
                :style="{ paddingLeft: (6 + entry.depth * 10) + 'px' }"
                @click="onTreeItemClick(entry, $event)"
                @contextmenu.prevent="showContextMenu($event, entry)"
                :draggable="!isMobile"
                @dragstart="onDragStart($event, entry)"
                @dragover.prevent="onDragOver($event, entry)"
                @dragleave="onDragLeave($event)"
                @drop.prevent="onDrop($event, entry)"
              >
                <span class="tree-arrow" v-if="entry.type === 'directory'">
                  <svg v-if="getTreeNode(entry.path)?.expanded" viewBox="0 0 16 16" width="10" height="10"><path fill="currentColor" d="M3.5 5.5L8 10l4.5-4.5z"/></svg>
                  <svg v-else viewBox="0 0 16 16" width="10" height="10"><path fill="currentColor" d="M5.5 3.5L10 8l-4.5 4.5z"/></svg>
                </span>
                <span class="tree-arrow tree-arrow-spacer" v-else></span>
                <span class="tree-icon" v-html="entry.type === 'directory' ? getFolderIcon(getTreeNode(entry.path)?.expanded) : getFileIconHtml(entry.name)"></span>
                <span class="tree-name">{{ entry.name }}</span>
                <span class="tree-size" v-if="entry.type === 'file' && selectedPaths.size === 0">{{ formatSize(entry.size) }}</span>
                <span class="tree-file-actions" v-if="selectedPaths.size === 0">
                  <button class="tree-action-btn" @click.stop="deleteSingleFile(entry)" :title="$t('common.delete')">
                    <svg viewBox="0 0 24 24" width="11" height="11"><path fill="currentColor" d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
                  </button>
                </span>
              </div>
              <div class="tree-empty" v-if="flattenedTree.length === 0 && treeRootPath && !getTreeNode(treeRootPath)?.loading">
                {{ $t('files.emptyDir') }}
              </div>
            </div>
          </template>
        </div>
      </div>

      <!-- 右栏: 文件编辑器（带标签页） -->
      <div class="file-col-content" v-if="openFiles.length > 0" @wheel.ctrl="onWheel">
        <!-- Mobile back navigation bar -->
        <div class="mobile-file-back-bar" v-if="isMobile">
          <button class="mobile-back-btn" @click="mobileGoBack">
            <NavigationIcon name="back" :size="18" />
            {{ $t('common.back') }}
          </button>
          <span class="mobile-file-name">
            <span v-if="activeFile?.isDirty">● </span>{{ activeFile?.name }}
          </span>
          <button v-if="!activeBinaryDocument" class="file-action-btn" :class="{ active: activeFile?.isDirty }" @click="saveFile" :disabled="!activeFile?.isDirty || fileSaving">
            <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M17 3H5c-1.11 0-2 .89-2 2v14c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V7l-4-4zm-5 16c-1.66 0-3-1.34-3-3s1.34-3 3-3 3 1.34 3 3-1.34 3-3 3zm3-10H5V5h10v4z"/></svg>
          </button>
        </div>
        <div class="file-content-header" v-if="activeFile">
          <nav class="file-content-path" :aria-label="$t('files.path')" :title="activeFile.path">
            <template v-for="(crumb, index) in activeFileBreadcrumbs" :key="crumb.path">
              <span v-if="index" class="file-content-separator" aria-hidden="true">›</span>
              <button type="button" class="file-path-crumb" :class="{ 'file-path-name': index === activeFileBreadcrumbs.length - 1 }"
                :title="crumb.path" :aria-current="index === activeFileBreadcrumbs.length - 1 ? 'location' : undefined"
                :disabled="!canNavigateTo(crumb.path)" @click="navigateBreadcrumb(crumb.path, index === activeFileBreadcrumbs.length - 1 ? 'file' : 'directory')">{{ crumb.label }}</button>
            </template>
            <span v-if="activeFile.isDirty" class="file-content-dirty" :title="$t('files.unsaved')">●</span>
          </nav>
          <div class="file-content-actions">
            <template v-if="isActiveTextPreview && !activeBinaryDocument">
              <button type="button" class="file-action-btn file-action-text" :class="{ active: textPreviewMode && !activeCanvasMode }" :aria-pressed="textPreviewMode && !activeCanvasMode" @click="onSwitchToTextPreview">{{ $t('files.preview') }}</button>
              <button type="button" class="file-action-btn file-action-text" :class="{ active: !textPreviewMode && !activeCanvasMode }" :aria-pressed="!textPreviewMode && !activeCanvasMode" @click="onSwitchToTextEdit">{{ $t('files.edit') }}</button>
            </template>
            <button
              v-if="activeCanvasSupported"
              type="button"
              class="file-action-btn file-action-text file-action-canvas"
              :class="{ active: activeCanvasMode }"
              :aria-pressed="activeCanvasMode"
              @click="toggleCanvasMode"
            >✦ {{ $t('files.canvas') }}</button>
            <template v-if="isTextZoomAvailable">
              <button type="button" class="zoom-btn" @click="zoomOut" :title="$t('git.zoomOut')">−</button>
              <span class="zoom-label">{{ fontSize }}</span>
              <button type="button" class="zoom-btn" @click="zoomIn" :title="$t('git.zoomIn')">+</button>
            </template>
            <button
              v-if="activeBinaryDocument || activeFile.fileType !== 'text' || activeFile.loadError"
              type="button"
              class="file-action-btn file-action-text"
              @click="downloadActiveFile"
            >{{ $t('files.download') }}</button>
            <button v-if="!activeBinaryDocument" type="button" class="file-action-btn" :class="{ active: activeFile.isDirty }" @click="saveFile" :disabled="!activeFile.isDirty || fileSaving" :title="$t('common.save') + ' (Ctrl+S)'">
              <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M17 3H5c-1.11 0-2 .89-2 2v14c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V7l-4-4zm-5 16c-1.66 0-3-1.34-3-3s1.34-3 3-3 3 1.34 3 3-1.34 3-3 3zm3-10H5V5h10v4z"/></svg>
            </button>
          </div>
        </div>
        <div v-if="activeFile?.loading" class="file-load-state" role="status" aria-live="polite">
          <span class="spinner-mini" aria-hidden="true"></span>
          <span>{{ $t('files.loadingFile') }}</span>
        </div>
        <FilePreviewFallback v-else-if="activeFile?.loadError" :file="activeFile" :error="activeFile.loadError" @download="downloadActiveFile" />
        <template v-else-if="activeFile">
          <FileCanvasView
            v-if="activeCanvasMode || activeBinaryDocument"
            :is-binary="activeBinaryDocument"
            :key="activeFile.path"
            :file="activeFile"
            :agent-id="agentId"
            :route-key="routeKey"
            :saving="fileSaving"
            :show-header="true"
            :show-promote-folder="true"
            :resolve-media-url="resolveCanvasRelativeMediaUrl"
            @update:content="onCanvasContentUpdate"
            @save="saveFile"
            @download="downloadActiveFile"
            @promote-folder="openFolderInCreation"
            @open-relative-link="onCanvasRelativeLink"
            @media-load="onCanvasMediaLoad"
            @media-error="onCanvasMediaError"
          />
          <template v-else>
          <!-- 文本文件: CodeMirror 编辑器 -->
          <template v-if="!activeFile.fileType || activeFile.fileType === 'text'">
          <!-- Markdown 渲染预览 -->
          <div v-if="isActiveMarkdown && textPreviewMode" class="file-preview-container md-preview-container" ref="mdPreviewRef">
            <div class="markdown-body md-file-preview" :style="{ fontSize: fontSize + 'px' }" v-html="mdRenderedHtml" @click="openPreviewLink"></div>
          </div>
          <!-- HTML 静态预览：不授予脚本或同源权限 -->
          <div v-if="isActiveHtml && textPreviewMode" class="file-preview-container html-preview-container">
            <div class="html-preview-note">{{ $t('files.htmlPreviewStatic') }}</div>
            <iframe :key="activeFile.path" :srcdoc="htmlPreviewDocument" sandbox="" referrerpolicy="no-referrer"
              :title="$t('files.htmlPreviewTitle', { name: activeFile.name })" class="file-preview-iframe html-preview-iframe"></iframe>
          </div>
          <SvgPreview v-if="isActiveSvg && textPreviewMode" :key="activeFile.path" :content="activeFile.content || ''" :name="activeFile.name" />
          <CsvPreview v-if="isActiveCsv && textPreviewMode" :key="activeFile.path" :content="activeFile.content || ''" :name="activeFile.name" :font-size="fontSize" />
          <!-- 搜索/替换栏 + CodeMirror 编辑器 -->
          <template v-if="!isActiveTextPreview || !textPreviewMode">
          <div class="find-replace-bar" v-if="findBarVisible">
            <div class="find-row">
              <input
                ref="findInputRef"
                class="find-input"
                v-model="findQuery"
                :placeholder="$t('files.searchPlaceholder')"
                @input="onFindInput"
                @keydown.enter.exact.prevent="findNext"
                @keydown.enter.shift.prevent="findPrev"
                @keydown.escape.prevent="closeFindBar"
              />
              <span class="find-count" v-if="findQuery">{{ findMatchIndex >= 0 ? (findMatchIndex + 1) : 0 }}/{{ findMatchCount }}</span>
              <button class="find-btn" @click="findPrev" :title="$t('files.findPrev')">
                <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M7.41 15.41L12 10.83l4.59 4.58L18 14l-6-6-6 6z"/></svg>
              </button>
              <button class="find-btn" @click="findNext" :title="$t('files.findNext')">
                <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z"/></svg>
              </button>
              <label class="find-option" :title="$t('files.caseSensitive')">
                <input type="checkbox" v-model="findCaseSensitive" @change="onFindInput" /> Aa
              </label>
              <label class="find-option" :title="$t('files.regex')">
                <input type="checkbox" v-model="findUseRegex" @change="onFindInput" /> .*
              </label>
              <button class="find-btn" @click="toggleReplaceBar" :title="$t('files.replace') + ' (Ctrl+R)'">
                <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M11 6c1.38 0 2.63.56 3.54 1.46L12 10h6V4l-2.05 2.05A6.976 6.976 0 0011 4c-3.53 0-6.43 2.61-6.92 6H6.1A5.002 5.002 0 0111 6zm5.64 9.14A6.98 6.98 0 0011 20c-3.53 0-6.43-2.61-6.92-6h2.02A5.002 5.002 0 0011 18c1.38 0 2.63-.56 3.54-1.46L12 14h6v6l-2.05-2.05c-.27.3-.56.57-.88.82l.57.57z"/></svg>
              </button>
              <button class="find-btn" @click="closeFindBar" :title="$t('common.close') + ' (Esc)'">
                <NavigationIcon name="close" :size="14" />
              </button>
            </div>
            <div class="find-row" v-if="replaceBarVisible">
              <input
                ref="replaceInputRef"
                class="find-input"
                v-model="replaceQuery"
                :placeholder="$t('files.replacePlaceholder')"
                @keydown.enter.prevent="replaceOne"
                @keydown.escape.prevent="closeFindBar"
              />
              <button class="find-btn find-btn-text" @click="replaceOne" :title="$t('files.replaceCurrent')">{{ $t('files.replace') }}</button>
              <button class="find-btn find-btn-text" @click="replaceAll" :title="$t('files.replaceAllTitle')">{{ $t('files.replaceAll') }}</button>
            </div>
          </div>
          <div ref="editorContainer" class="file-editor-container"></div>
          </template>
          </template>
          <SpreadsheetPreview v-else-if="activeFile.fileType === 'office' && /\\.xlsx?$/i.test(activeFile.name) && activeFile._arrayBuffer" :key="activeFile.path" :buffer="activeFile._arrayBuffer" :name="activeFile.name" :font-size="fontSize" />
          <!-- Office 文件预览 -->
          <div v-else-if="activeFile.fileType === 'office'" class="file-preview-container">
            <FilePreviewFallback v-if="activeFile.previewError" :file="activeFile" :error="activeFile.previewError" @download="downloadActiveFile" />
            <template v-else>
              <div v-if="activeFile.previewLoading" class="preview-loading">
                <span class="spinner-mini"></span> {{ $t('files.loadingPreview') }}
              </div>
              <div v-if="activeFile.localPreviewReady" v-show="!activeFile.previewLoading" ref="officePreviewContainer" class="office-local-preview"></div>
            </template>
          </div>
          <!-- PDF 预览 -->
          <div v-else-if="activeFile.fileType === 'pdf'" class="file-preview-container">
            <FilePreviewFallback v-if="activeFile.previewError" :file="activeFile" :error="activeFile.previewError" @download="downloadActiveFile" />
            <div v-else-if="activeFile.previewLoading || !activeFile.blobUrl" class="preview-loading"><span class="spinner-mini"></span> {{ $t('files.loadingPreview') }}</div>
            <template v-else>
              <iframe v-if="pdfPreviewSupported" :src="activeFile.blobUrl" :title="$t('files.pdfPreviewTitle', { name: activeFile.name })" class="file-preview-iframe" @error="onPdfPreviewError(activeFile, $event)"></iframe>
              <FilePreviewFallback v-else :file="activeFile" :error="$t('files.pdfPreviewUnsupported')" @download="downloadActiveFile" />
            </template>
          </div>
          <!-- 图片预览 -->
          <div v-else-if="activeFile.fileType === 'image'" class="file-preview-container">
            <FilePreviewFallback v-if="activeFile.previewError" :file="activeFile" :error="activeFile.previewError" @download="downloadActiveFile" />
            <template v-else>
              <div v-if="activeFile.previewLoading || !activeFile.blobUrl" class="preview-loading"><span class="spinner-mini"></span> {{ $t('files.loadingPreview') }}</div>
              <button
                v-if="activeFile.blobUrl"
                v-show="!activeFile.previewLoading"
                type="button"
                class="file-preview-image-button"
                @click="openActiveImagePreview($event.currentTarget)"
                :title="$t('message.imagePreview')"
              >
                <img
                  :src="activeFile.blobUrl"
                  :alt="activeFile.name"
                  class="file-preview-image"
                  @load="onImagePreviewLoad(activeFile, $event)"
                  @error="onImagePreviewError(activeFile, $event)"
                />
              </button>
            </template>
          </div>
          <!-- 音频仅在当前浏览器本地播放，不使用外部服务 -->
          <div v-else-if="activeFile.fileType === 'audio'" class="file-preview-container file-preview-audio-container">
            <FilePreviewFallback v-if="activeFile.previewError" :file="activeFile" :error="activeFile.previewError" @download="downloadActiveFile" />
            <template v-else>
              <strong class="file-preview-audio-name">{{ activeFile.name }}</strong>
              <div v-if="activeFile.previewLoading" class="preview-loading"><span class="spinner-mini"></span> {{ $t('files.loadingPreview') }}</div>
              <audio v-if="activeFile.blobUrl" :key="activeFile.blobUrl" :src="activeFile.blobUrl" :aria-label="activeFile.name"
                class="file-preview-audio" controls preload="metadata"
                @loadedmetadata="onAudioPreviewLoad(activeFile, $event)" @error="onAudioPreviewError(activeFile, $event)"></audio>
            </template>
          </div>
          <!-- 视频预览 -->
          <div v-else-if="activeFile.fileType === 'video'" class="file-preview-container file-preview-video-container">
            <FilePreviewFallback v-if="activeFile.previewError" :file="activeFile" :error="activeFile.previewError" @download="downloadActiveFile" />
            <template v-else>
              <div v-if="activeFile.previewLoading || !activeFile.blobUrl" class="preview-loading"><span class="spinner-mini"></span> {{ $t('files.loadingPreview') }}</div>
              <video
                v-if="activeFile.blobUrl"
                v-show="!activeFile.previewLoading"
                :src="activeFile.blobUrl"
                :aria-label="activeFile.name"
                class="file-preview-video"
                controls
                preload="metadata"
                playsinline
                @loadedmetadata="onVideoPreviewLoad(activeFile, $event)"
                @error="onVideoPreviewError(activeFile, $event)"
              ></video>
            </template>
          </div>
          <FilePreviewFallback v-else :file="activeFile" @download="downloadActiveFile" />
          </template>
        </template>
      </div>
      <div class="file-col-placeholder" v-if="openFiles.length === 0">
        <div class="placeholder-text">{{ $t('files.clickToView') }}</div>
      </div>

      <!-- 拖拽分割线：文件树位于内容右侧 -->
      <div class="file-tree-splitter" @mousedown="startTreeResize" @touchstart.prevent="startTreeResize"></div>

      <!-- 文件夹选择器对话框 -->
      <div class="folder-picker-overlay" v-if="folderPickerOpen" @click.self="folderPickerOpen = false">
        <div class="folder-picker-dialog">
          <div class="folder-picker-header">
            <span>{{ $t('files.selectFolder') }}</span>
            <button class="wb-btn-sm" @click="folderPickerOpen = false">&times;</button>
          </div>
          <div class="folder-picker-path">
            <button class="wb-btn-sm" @click="folderPickerNavigateUp" :disabled="!folderPickerPath" :title="$t('modal.folderPicker.parentDir')">
              <NavigationIcon name="back" :size="12" />
            </button>
            <span class="folder-picker-current">{{ folderPickerPath || $t('common.drives') }}</span>
          </div>
          <div class="folder-picker-list">
            <div class="git-loading" v-if="folderPickerLoading" style="padding:12px"><span class="spinner-mini"></span> {{ $t('common.loading') }}</div>
            <div class="folder-picker-state folder-picker-error" v-else-if="folderPickerError" role="alert">
              <span>{{ $t('modal.folderPicker.loadFailed') }}</span>
              <span class="folder-picker-error-detail">{{ folderPickerError }}</span>
              <button class="btn btn-secondary" type="button" @click="loadFolderPickerDir(folderPickerPath)">{{ $t('common.retry') }}</button>
            </div>
            <template v-else>
              <div
                v-for="entry in folderPickerEntries"
                :key="entry.name"
                class="tree-item tree-dir folder-picker-item"
                :class="{ 'folder-picker-selected': folderPickerSelected === entry.name }"
                @click="folderPickerSelectItem(entry)"
                @dblclick="folderPickerEnter(entry)"
              >
                <span class="tree-icon" v-html="getFolderIcon(false)"></span>
                <span class="tree-name">{{ entry.name }}</span>
              </div>
              <div class="tree-empty" v-if="folderPickerEntries.length === 0">{{ $t('common.noSubdirectories') }}</div>
            </template>
          </div>
          <div class="folder-picker-footer">
            <button class="wb-btn" @click="confirmFolderPicker" :disabled="!folderPickerPath || folderPickerLoading || !!folderPickerError">{{ $t('common.open') }}</button>
          </div>
        </div>
      </div>

      <!-- Quick Open 对话框 (Ctrl+P) -->
      <div class="quick-open-overlay" v-if="quickOpenVisible" @click.self="closeQuickOpen">
        <div class="quick-open-dialog">
          <input
            ref="quickOpenInput"
            v-model="quickOpenQuery"
            @input="onQuickOpenInput"
            @keydown.down.prevent="quickOpenSelectNext"
            @keydown.up.prevent="quickOpenSelectPrev"
            @keydown.enter.prevent="quickOpenConfirm"
            @keydown.escape.prevent="closeQuickOpen"
            class="quick-open-input"
            placeholder="Search files by name..."
          />
          <div class="quick-open-list">
            <div
              v-for="(r, i) in quickOpenResults" :key="r.fullPath"
              class="quick-open-item"
              :class="{ selected: i === quickOpenSelectedIndex }"
              @click="quickOpenOpenFile(r)"
              @mouseenter="quickOpenSelectedIndex = i"
            >
              <span class="tree-icon" v-html="r.type === 'directory' ? getFolderIcon(false) : getFileIconHtml(r.name)"></span>
              <span class="quick-open-name">{{ r.name }}</span>
              <span class="quick-open-path">{{ r.path }}</span>
            </div>
            <div class="tree-empty" v-if="quickOpenQuery && quickOpenResults.length === 0 && !quickOpenLoading">{{ $t('files.noMatch') }}</div>
            <div class="file-tree-loading" v-if="quickOpenLoading">{{ $t('files.searching') }}</div>
          </div>
        </div>
      </div>

      <!-- Go to Line 对话框 (Ctrl+G) -->
      <div class="quick-open-overlay" v-if="goToLineVisible" @click.self="closeGoToLine">
        <div class="quick-open-dialog goto-line-dialog">
          <input
            ref="goToLineInput"
            v-model="goToLineValue"
            @keydown.enter.prevent="goToLineConfirm"
            @keydown.escape.prevent="closeGoToLine"
            class="quick-open-input"
            placeholder="Go to line number..."
            type="number"
            min="1"
          />
        </div>
      </div>

      <!-- 新建文件/文件夹对话框 -->
      <div class="quick-open-overlay" v-if="newFileDialogVisible" @click.self="newFileDialogVisible = false">
        <div class="quick-open-dialog goto-line-dialog">
          <input
            ref="newFileInput"
            v-model="newFileName"
            @keydown.enter.prevent="confirmNewFile"
            @keydown.escape.prevent="newFileDialogVisible = false"
            class="quick-open-input"
            :placeholder="newFileType === 'directory' ? $t('files.enterFolderName') : $t('files.enterFileName')"
          />
        </div>
      </div>

      <!-- 移动文件对话框 -->
      <div class="quick-open-overlay" v-if="moveDialogVisible" @click.self="moveDialogVisible = false">
        <div class="quick-open-dialog">
          <input
            ref="moveDestInput"
            v-model="moveDestination"
            @keydown.enter.prevent="confirmMove"
            @keydown.escape.prevent="moveDialogVisible = false"
            class="quick-open-input"
            :placeholder="$t('files.moveTarget')"
          />
          <div class="quick-open-list" style="padding: 8px 12px; color: var(--text-muted); font-size: 11px;">
            {{ $t('files.moveItems', { count: selectedPaths.size }) }}
          </div>
        </div>
      </div>

      <!-- 重命名对话框 -->
      <div class="quick-open-overlay" v-if="renameDialogVisible" @click.self="renameDialogVisible = false">
        <div class="quick-open-dialog goto-line-dialog">
          <input
            ref="renameInput"
            v-model="renameNewName"
            @keydown.enter.prevent="confirmRename"
            @keydown.escape.prevent="renameDialogVisible = false"
            class="quick-open-input"
            :placeholder="$t('files.enterNewName')"
          />
        </div>
      </div>

      <!-- 文件树右键上下文菜单 -->
      <div v-if="contextMenu.visible" class="ctx-menu" :style="{ left: contextMenu.x + 'px', top: contextMenu.y + 'px' }" @click.stop>
        <div class="ctx-menu-item" @click="ctxRename">
          <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>
          {{ $t('files.rename') }}
        </div>
        <div class="ctx-menu-item" @click="ctxCopy">
          <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>
          {{ $t('files.copyHere') }}
        </div>
        <div class="ctx-menu-item" @click="ctxMoveTo">
          <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M20 6h-8l-2-2H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-6 12l-4-4h3V10h2v4h3l-4 4z"/></svg>
          {{ $t('files.moveTo') }}
        </div>
        <div class="ctx-menu-separator"></div>
        <div class="ctx-menu-item ctx-menu-danger" @click="ctxDelete">
          <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
          {{ $t('common.delete') }}
        </div>
        <template v-if="canOpenCreation && contextMenu.entry?.type === 'directory'">
          <div class="ctx-menu-separator"></div>
          <div
            class="ctx-menu-item"
            role="menuitem"
            tabindex="0"
            @click="ctxOpenInCreation"
            @keydown.enter.prevent="ctxOpenInCreation"
            @keydown.space.prevent="ctxOpenInCreation"
          >
            <span aria-hidden="true">✦</span>
            {{ $t('files.openFolderInCreation') }}
          </div>
        </template>
        <template v-if="contextMenu.entry?.type === 'file'">
          <div class="ctx-menu-separator"></div>
          <div class="ctx-menu-item" @click="ctxDownload">
            <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>
            {{ $t('files.download') }}
          </div>
        </template>
      </div>
    </div>
  `,
  setup(props) {
    const liveStore = Vue.inject('workbench-store', null) || Pinia.useChatStore();
    const store = createRouteBoundWorkbenchStore(liveStore, props);
    const t = Vue.inject('t');
    const capabilityActive = Vue.ref(true);
    let disposed = false;
    const treeVisible = Vue.ref(props.treeInitiallyVisible);

    // --- Shared utilities ---
    const getEffectiveWorkDir = () => store.effectiveWorkDir || '';
    const normalizePath = p => normalizeBrowserPath(p, getEffectiveWorkDir());
    const getFileIconHtml = (name) => getFileIconSvg(name);
    const getFolderIcon = (isOpen) => getFolderIconSvg(isOpen);
    const formatSize = (bytes) => {
      if (bytes == null) return '';
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    };
    const onImagePreviewLoad = (file, event) => updateMediaPreviewState(file, event);
    const onImagePreviewError = (file, event) => (
      updateMediaPreviewState(file, event, t('files.previewLoadFailed'))
    );
    const pdfPreviewSupported = navigator.pdfViewerEnabled !== false;
    const onPdfPreviewError = (file, event) => updateMediaPreviewState(file, event, t('files.pdfPreviewUnsupported'));
    const onAudioPreviewLoad = (file, event) => updateMediaPreviewState(file, event);
    const onAudioPreviewError = (file, event) => updateMediaPreviewState(file, event, t('files.audioPreviewLoadFailed'));
    const onVideoPreviewLoad = (file, event) => updateMediaPreviewState(file, event);
    const onVideoPreviewError = (file, event) => (
      updateMediaPreviewState(file, event, t('files.videoPreviewLoadFailed'))
    );
    const openActiveImagePreview = trigger => {
      const file = tabs.activeFile.value;
      if (!file?.blobUrl) return;
      openImagePreview(file.blobUrl, {
        alt: file.name || t('message.imagePreview'),
        closeLabel: t('common.close'),
        zoomOutLabel: t('message.zoomOut'),
        zoomInLabel: t('message.zoomIn'),
        resetZoomLabel: t('message.resetZoom'),
        trigger,
      });
    };

    // --- DOM refs ---
    const rootEl = Vue.ref(null);
    const editorContainer = Vue.ref(null);

    // --- Mobile responsive state ---
    const isMobile = Vue.ref(window.innerWidth <= 768);
    const mobileView = Vue.ref('tree'); // 'tree' | 'editor'
    const mobileGoBack = () => { mobileView.value = 'tree'; };

    // --- Font size zoom ---
    const fontSize = Vue.ref(parseInt(localStorage.getItem('filesFontSize')) || 15);
    const setFontSize = (size) => {
      fontSize.value = Math.max(8, Math.min(24, size));
      localStorage.setItem('filesFontSize', fontSize.value.toString());
      const file = tabs.activeFile.value;
      if (file?.cmInstance) {
        file.cmInstance.getWrapperElement().style.fontSize = fontSize.value + 'px';
        file.cmInstance.refresh();
      }
    };
    const zoomIn = () => setFontSize(fontSize.value + 1);
    const zoomOut = () => setFontSize(fontSize.value - 1);
    // --- Per-file Canvas mode ---
    const canvasModeByPath = Vue.reactive({});
    const activeBinaryDocument = Vue.computed(() => isBinaryDocument(tabsRef.value?.activeFile.value));
    const activeCanvasSupported = Vue.computed(() => !activeBinaryDocument.value && !!isCanvasSupportedFile(tabsRef.value?.activeFile.value));
    const activeCanvasMode = Vue.computed(() => {
      const file = tabsRef.value?.activeFile.value;
      return !!(file && activeCanvasSupported.value && canvasModeByPath[file.path]);
    });

    const isTextZoomAvailable = Vue.computed(() => {
      const file = tabs?.activeFile.value;
      if (activeCanvasMode.value || activeBinaryDocument.value) return false;
      return !!file && (!file.fileType || file.fileType === 'text')
        && !((preview?.isActiveHtml.value || preview?.isActiveSvg.value) && preview.textPreviewMode.value);
    });
    const onWheel = (e) => {
      if (!isTextZoomAvailable.value) return;
      e.preventDefault();
      e.deltaY < 0 ? zoomIn() : zoomOut();
    };

    // --- Resizable tree panel ---
    const treePanelWidth = Vue.ref(parseInt(localStorage.getItem('filePanelWidth')) || 220);
    const isTreeResizing = Vue.ref(false);
    const startTreeResize = (e) => {
      e.preventDefault();
      const isTouch = e.type === 'touchstart';
      isTreeResizing.value = true;
      const startX = isTouch ? e.touches[0].clientX : e.clientX;
      const startWidth = treePanelWidth.value;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      const container = e.target.closest('.file-two-col');
      const maxWidth = container ? container.offsetWidth * 0.5 : 400;
      const onMove = (ev) => {
        const clientX = isTouch ? ev.touches[0].clientX : ev.clientX;
        treePanelWidth.value = Math.max(120, Math.min(maxWidth, startWidth - (clientX - startX)));
      };
      const onEnd = () => {
        isTreeResizing.value = false;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        localStorage.setItem('filePanelWidth', treePanelWidth.value.toString());
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onEnd);
        document.removeEventListener('touchmove', onMove);
        document.removeEventListener('touchend', onEnd);
      };
      document.addEventListener(isTouch ? 'touchmove' : 'mousemove', onMove);
      document.addEventListener(isTouch ? 'touchend' : 'mouseup', onEnd);
    };

    // --- Initialize composables ---
    // Pre-declare variables used across composables to avoid TDZ issues.
    // Some composables have circular dependencies (e.g. find needs tabs.activeFile,
    // tabs needs find.clearFindMarkers), resolved via getter functions that defer access.
    let tabs, tree;

    // Shared computed refs: created before composables, passed to those that need them.
    // These use getter functions to safely defer access to `tabs` (assigned later).
    // Preview watches this ref during construction, before tabs exists.
    // Keep that late binding reactive so the initial null cannot stay cached.
    const tabsRef = Vue.shallowRef(null);
    const activeFileRef = Vue.computed(() => tabsRef.value?.activeFile.value ?? null);
    const treePathRef = Vue.computed(() => tree ? tree.treePath.value : '');

    // 1. Find/Replace
    const find = createFindReplace(activeFileRef);

    // 2. File editor
    const editor = createFileEditor(store, {
      activeFile: activeFileRef,
      editorContainer, fontSize,
      clearFindMarkers: find.clearFindMarkers,
      openFindBar: find.openFindBar,
      saveFile: () => saveFile(),
      canCreateEditor: file => !isBinaryDocument(file) && !canvasModeByPath[file.path] && (!isPreviewableTextFile(file.name) || !preview.textPreviewMode.value)
    });

    // 3. File preview
    const preview = createFilePreview(activeFileRef, {
      editorContainer, createEditor: editor.createEditor,
      destroyEditor: editor.destroyEditor, saveCurrentUndoHistory: editor.saveCurrentUndoHistory, getTheme: () => store.theme, t
    });

    // 4. File operations
    const ops = createFileOperations(store, {
      getEffectiveWorkDir, treePath: treePathRef, t,
      owner: () => Pinia.useAuthStore?.()?.userId,
      transferStore: createRouteBoundWorkbenchStore(liveStore, { ...props }),
      identity: () => JSON.stringify([props.routeKey, props.workspaceGeneration]),
      refreshDirectory: dir => tree.loadTreeDirectory(dir),
    });

    Vue.watch(() => [workbenchRouteKey(liveStore.activeSessionRoute), liveStore.effectiveWorkDir], ([key, dir]) => {
      if (key === props.routeKey && workbenchWorkspaceGeneration(key, dir) !== props.workspaceGeneration) ops.uploads.cancelQueue();
    }, { flush: 'sync' });

    // 5. File tabs (depends on editor, find, preview)
    tabs = createFileTabs(store, {
      normalizePath, getEffectiveWorkDir,
      editorContainer,
      createEditor: editor.createEditor,
      destroyEditor: editor.destroyEditor,
      clearFindMarkers: find.clearFindMarkers,
      saveCurrentUndoHistory: editor.saveCurrentUndoHistory,
      saveAllUndoHistory: editor.saveAllUndoHistory,
      cleanupUndoHistory: editor.cleanupUndoHistory,
      deleteConversationHistory: editor.deleteConversationHistory,
      textPreviewMode: preview.textPreviewMode,
      renderOfficeLocal: preview.renderOfficeLocal,
      performFind: find.performFind,
      findBarVisible: find.findBarVisible,
      findQuery: find.findQuery,
      onReselect: path => {
        qo.clearSearch();
        if (isMobile.value) mobileView.value = 'editor';
        tree?.revealPath(path);
      },
      t
    });
    tabsRef.value = tabs;

    // 6. File tree (depends on ops, tabs)
    tree = createFileTree(store, {
      getEffectiveWorkDir, normalizePath,
      selectedPaths: ops.selectedPaths,
      lastClickedIndex: ops.lastClickedIndex,
      openFileInTab: (...args) => tabs.openFileInTab(...args),
      clearSelection: ops.clearSelection,
      workspaceLocked: props.workspaceLocked,
      onReveal: path => {
        const element = tree.samePath(path, tree.treeRootPath.value)
          ? rootEl.value?.querySelector('.file-tree-header')
          : [...(rootEl.value?.querySelectorAll('[data-tree-path]') || [])].find(el => tree.samePath(el.dataset.treePath, path));
        element?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      },
    });

    // 7. Quick Open (depends on tree, tabs)
    const qo = createQuickOpen(store, {
      getEffectiveWorkDir,
      treePath: tree.treePath,
      openFileInTab: (...args) => tabs.openFileInTab(...args),
      revealPath: tree.revealPath,
    });

    // 8. Bind late-bound key bindings (resolves forward ref: editor → qo)
    editor.setKeyBindings({
      openQuickOpen: qo.openQuickOpen,
      openGoToLine: qo.openGoToLine
    });

    // 9. Folder picker (depends on tree)
    const fp = createFolderPicker(store, {
      getEffectiveWorkDir,
      treePath: tree.treePath, loadRootDirectory: tree.loadRootDirectory
    });

    // 10. WebSocket message handler (depends on all)
    const ws = createWsHandler({
      store, normalizePath, getEffectiveWorkDir,
      openFiles: tabs.openFiles,
      activeFileIndex: tabs.activeFileIndex,
      setTreeVisible: visible => { treeVisible.value = !!visible; },
      activeFile: tabs.activeFile,
      fileSaving: tabs.fileSaving,
      saveTabsState: tabs.saveTabsState,
      createEditor: editor.createEditor,
      openFileInTab: tabs.openFileInTab,
      bumpTabRevision: tabs.bumpTabRevision,
      acceptTabsRestoreRequest: tabs.acceptTabsRestoreRequest,
      tree, fp, qo, ops,
      textPreviewMode: preview.textPreviewMode,
      renderOfficeLocal: preview.renderOfficeLocal,
      editorContainer, t,
      routeKey: props.routeKey,
      workspaceGeneration: props.workspaceGeneration,
    });

    // Normalize document reads before the legacy handler can coerce absent
    // content to an editable empty string. Keep its request/route correlation.
    const handleWorkbenchMessage = event => {
      const msg = event.detail;
      if (msg?.type === 'file_content' && !msg.error && !msg.binary
        && isCanvasSupportedFile(msg.requestedFilePath || msg.filePath) === 'doc'
        && (msg.isBinary === true || typeof msg.content !== 'string')) {
        ws.handleWorkbenchMessage({ detail: { ...msg, binary: true } });
        return;
      }
      ws.handleWorkbenchMessage(event);
    };

    // --- Wrapped operation callbacks (pass t at init time) ---
    const deleteSingleFile = (entry) => ops.deleteSingleFile(entry, t);
    const deleteSelected = () => ops.deleteSelected(t);
    const ctxDelete = () => ops.ctxDelete(t);
    const onDrop = (event, entry) => ops.onDrop(event, entry, ops.handleExternalFileDrop);
    const onTreeDrop = (event) => ops.onTreeDrop(event, tree.treeRootPath.value, ops.handleExternalFileDrop);
    const goToLineConfirm = () => qo.goToLineConfirm(tabs.activeFile);
    const saveFile = () => {
      if (!activeBinaryDocument.value) tabs.saveFile();
    };
    const downloadActiveFile = () => {
      const file = tabs.activeFile.value;
      if (!file) return;
      const rawUrl = file.blobUrl;
      if (file.previewUrlRejected || (rawUrl && !isSafeSameOriginPreviewUrl(rawUrl))) {
        ops.showFileOpFeedback(false, t(file.fileType === 'video' ? 'files.videoStreamUnavailable' : 'files.previewUnavailable'));
        return;
      }
      if (rawUrl) {
        const url = new URL(rawUrl, location.origin);
        if (url.protocol !== 'blob:') url.searchParams.set('download', '1');
        const link = document.createElement('a');
        link.href = url.href;
        link.download = file.name;
        document.body.appendChild(link);
        link.click();
        link.remove();
      } else {
        ops.downloadFile({ path: file.path, type: 'file' });
      }
    };

    const toggleCanvasMode = () => {
      const file = tabs.activeFile.value;
      if (!file || !activeCanvasSupported.value) return;
      const isText = !file.fileType || file.fileType === 'text';
      if (canvasModeByPath[file.path]) {
        canvasModeByPath[file.path] = false;
        if (isText && (!isPreviewableTextFile(file.name) || !preview.textPreviewMode.value)) {
          Vue.nextTick(() => {
            const current = tabs.activeFile.value;
            if (current && current.path === file.path && !current.cmInstance && editorContainer.value) {
              editor.createEditor(current);
            }
          });
        }
      } else {
        if (isText) {
          editor.saveCurrentUndoHistory();
          editor.destroyEditor();
          find.closeFindBar();
        }
        canvasModeByPath[file.path] = true;
      }
    };

    const onSwitchToTextPreview = () => {
      const file = tabs.activeFile.value;
      if (file) canvasModeByPath[file.path] = false;
      preview.switchToTextPreview();
    };

    const onSwitchToTextEdit = () => {
      const file = tabs.activeFile.value;
      const wasCanvas = !!(file && canvasModeByPath[file.path]);
      if (file) canvasModeByPath[file.path] = false;
      if (preview.textPreviewMode.value) {
        preview.switchToTextEdit();
      } else if (wasCanvas && file) {
        Vue.nextTick(() => {
          const current = tabs.activeFile.value;
          if (current && current.path === file.path && !current.cmInstance && editorContainer.value) {
            editor.createEditor(current);
          }
        });
      }
    };

    const onCanvasContentUpdate = (nextContent) => {
      const file = tabs.activeFile.value;
      if (!file || isBinaryDocument(file)) return;
      const prevContent = file.content;
      updateFileText(file, nextContent);
      if (file.content !== prevContent) {
        file.cmState = null;
        editor.cleanupUndoHistory(store.currentConversation, file.path);
      }
    };

    const findMatchingCanvasMediaFile = (payload) => {
      const targetPath = payload?.path || '';
      const targetUrl = payload?.url || '';
      if (!targetPath || !targetUrl) return null;
      return tabs.openFiles.value.find(
        f => f && f.path === targetPath && f.blobUrl === targetUrl
      ) || null;
    };

    const onCanvasMediaLoad = (payload) => {
      const file = findMatchingCanvasMediaFile(payload);
      if (!file) return;
      file.previewLoading = false;
      file.previewError = null;
    };

    const onCanvasMediaError = (payload) => {
      const file = findMatchingCanvasMediaFile(payload);
      if (!file) return;
      file.previewLoading = false;
      file.previewError = file.fileType === 'video'
        ? t('files.videoPreviewLoadFailed')
        : t('files.previewLoadFailed');
    };

    const resolveCanvasRelativeMediaUrl = (resolvedPath) => {
      if (!resolvedPath) return '';
      const targetNorm = normalizePath(resolvedPath);
      const opened = tabs.openFiles.value.find(
        f => f && normalizePath(f.path) === targetNorm && f.blobUrl
      );
      return opened?.blobUrl || '';
    };

    const onCanvasRelativeLink = (payload) => {
      const targetPath = typeof payload?.targetPath === 'string' ? payload.targetPath.trim() : '';
      if (!targetPath) return;
      const normalized = normalizePath(targetPath);
      const parts = normalized.split('/').filter(Boolean);
      const name = parts[parts.length - 1] || normalized;
      tabs.openFileInTab(normalized, name);
    };

    const workbenchHasCreations = Vue.inject('workbench-has-creations', null);
    const canOpenCreation = Vue.computed(() => {
      if (workbenchHasCreations) return Boolean(workbenchHasCreations.value);
      const agentId = props.agentId || store.currentAgent;
      if (!agentId) return false;
      const agent = Array.isArray(store.agents)
        ? store.agents.find(candidate => candidate?.id === agentId)
        : null;
      const selectedAgent = store.currentAgentInfo?.id === agentId ? store.currentAgentInfo : null;
      const caps = agent?.capabilities || selectedAgent?.capabilities || [];
      if (Array.isArray(caps) && caps.length > 0) {
        return caps.includes('creation_workbench_files');
      }
      return true;
    });

    const openFolderInCreation = (dirPath) => {
      if (!canOpenCreation.value) return;
      let targetDir = typeof dirPath === 'string' ? dirPath.trim() : '';
      if (!targetDir) {
        const activePath = tabs.activeFile.value?.path;
        targetDir = activePath ? parentDirectory(normalizePath(activePath)) : (tree.treeRootPath.value || getEffectiveWorkDir());
      }
      if (!targetDir) return;
      window.dispatchEvent(new CustomEvent('workbench-open-creation', {
        detail: {
          routeKey: props.routeKey,
          agentId: props.agentId,
          sessionId: props.sessionId,
          rootDir: targetDir,
        },
      }));
    };

    const ctxOpenInCreation = () => {
      const dirPath = ops.contextMenu.entry?.path;
      ops.hideContextMenu();
      if (dirPath) openFolderInCreation(dirPath);
    };

    const handleFilesOpenDir = async (event) => {
      const detail = event?.detail;
      if (!detail || detail.routeKey !== props.routeKey) return;
      if (detail.workspaceGeneration && detail.workspaceGeneration !== props.workspaceGeneration) return;
      const dirPath = typeof detail.dirPath === 'string' ? detail.dirPath.trim() : '';
      if (!dirPath) return;
      const gen = props.workspaceGeneration;
      const targetRouteKey = props.routeKey;
      const isCurrentGeneration = () => (
        !disposed
        && props.routeKey === targetRouteKey
        && props.workspaceGeneration === gen
      );
      if (!isCurrentGeneration()) return;
      treeVisible.value = true;
      if (isMobile.value) mobileView.value = 'tree';
      qo.clearSearch();
      const revealed = await Promise.resolve(tree.revealPath(dirPath, 'directory'));
      if (!isCurrentGeneration()) return;
      if (!revealed && !props.workspaceLocked) {
        tree.treePath.value = dirPath;
        await Promise.resolve(tree.loadRootDirectory());
      }
    };

    // --- Watchers ---
    Vue.watch(() => store.currentAgent, () => {
      tabs.saveTabsState(store.currentConversation);
      editor.destroyEditor();
      tree.clearTreeNodes();
      if (tabs.openFiles.value.length > 0) tabs.bumpTabRevision();
      tabs.openFiles.value = [];
      tabs.activeFileIndex.value = -1;
      if (store.currentAgent) Vue.nextTick(() => tree.initFileBrowser());
    });

    let previousConversation = store.currentConversation;
    Vue.watch(() => store.currentConversation, (newConv) => {
      tabs.saveTabsState(previousConversation);
      previousConversation = newConv;
      const dir = getEffectiveWorkDir();
      const nDir = normalizePath(dir);
      if (dir && nDir !== tree.treeRootPath.value) {
        tree.treePath.value = dir;
        tree.treeRootPath.value = nDir;
        tree.clearTreeNodes();
        tree.loadTreeDirectory(dir);
      }
      tabs.restoreTabsState(newConv);
      if (tabs.activeFile.value) tree.revealPath(tabs.activeFile.value.path);
    });

    watchFilesConnection(liveStore, { tree, tabs, runtimeProvider: props.runtimeProvider });

    Vue.watch(() => store.theme, (newTheme) => {
      const file = tabs.activeFile.value;
      if (file?.cmInstance) {
        const inCosmos = Boolean(file.cmInstance.getWrapperElement?.()?.closest?.('.cosmos-workbench-host'));
        file.cmInstance.setOption('theme', (inCosmos || newTheme === 'dark') ? 'material-darker' : 'default');
      }
    });

    Vue.watch(() => getEffectiveWorkDir(), (dir) => {
      if (dir && !tree.treeRootPath.value) {
        const nDir = normalizePath(dir);
        tree.treePath.value = dir;
        tree.treeRootPath.value = nDir;
        tree.clearTreeNodes();
        tree.loadTreeDirectory(dir);
      }
    });

    Vue.watch(
      () => tabs.activeFile.value?.content,
      (newContent, oldContent) => {
        const file = tabs.activeFile.value;
        if (file && newContent != null && oldContent == null && !file.cmInstance && (!file.fileType || file.fileType === 'text')) {
          if (canvasModeByPath[file.path]) return;
          if (isPreviewableTextFile(file.name) && preview.textPreviewMode.value) return;
          Vue.nextTick(() => { setTimeout(() => { if (!file.cmInstance) editor.createEditor(file); }, 150); });
        }
      }
    );

    Vue.watch(
      [preview.mdRenderedHtml, preview.textPreviewMode],
      ([html, previewOn]) => {
        if (html && previewOn) Vue.nextTick(() => { setTimeout(() => preview.renderMermaidBlocks(), 50); });
      }
    );

    // --- Global keyboard shortcuts ---
    const handleGlobalKeydown = (e) => {
      if (!capabilityActive.value) return;
      const isVisible = rootEl.value && rootEl.value.offsetParent !== null;
      if (!isVisible && !qo.quickOpenVisible.value && !qo.goToLineVisible.value && !find.findBarVisible.value) return;

      if ((e.ctrlKey || e.metaKey) && e.key === 'p') {
        e.preventDefault();
        qo.quickOpenVisible.value ? qo.closeQuickOpen() : qo.openQuickOpen();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'g') {
        e.preventDefault();
        qo.goToLineVisible.value ? qo.closeGoToLine() : qo.openGoToLine();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
        if (tabs.activeFile.value) { e.preventDefault(); find.openFindBar(false); }
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'r' || e.key === 'h')) {
        if (tabs.activeFile.value) { e.preventDefault(); find.openFindBar(true); }
      } else if (e.key === 'Escape') {
        if (find.findBarVisible.value) find.closeFindBar();
        if (ops.selectedPaths.size > 0) ops.clearSelection();
        if (qo.quickOpenVisible.value) qo.closeQuickOpen();
        if (qo.goToLineVisible.value) qo.closeGoToLine();
      }
    };

    const handleDocumentClick = () => {
      ops.hideContextMenu();
    };

    // --- Mobile view: auto-switch on file open / close ---
    const onResize = () => { isMobile.value = window.innerWidth <= 768; };

    Vue.watch(() => tabs.activeFileIndex.value, (newIdx, oldIdx) => {
      if (isMobile.value && newIdx >= 0 && newIdx !== oldIdx) {
        mobileView.value = 'editor';
      }
    });

    Vue.watch(() => tabs.openFiles.value.length, (len) => {
      if (isMobile.value && len === 0) {
        mobileView.value = 'tree';
      }
    });

    const activeFileBreadcrumbs = Vue.computed(() => directoryBreadcrumbs(normalizePath(tabs.activeFile.value?.path || '')));
    const navigateBreadcrumb = (path, type) => {
      if (!tree.canNavigateTo(path)) return;
      treeVisible.value = true;
      mobileView.value = 'tree';
      qo.clearSearch();
      tree.revealPath(path, type);
    };
    // One active-file projection covers tree, Quick Open, references, restore and
    // Workbench's tab bar; file replies never choose a navigation target.
    Vue.watch(() => tabs.activeFile.value?.path, path => {
      qo.clearSearch();
      if (path) tree.revealPath(path);
      else { tree.cancelReveal(); tree.navigationPath.value = ''; }
    }, { flush: 'sync' });
    const publishFileItems = () => {
      window.dispatchEvent(new CustomEvent('workbench-file-items-changed', {
        detail: {
          routeKey: props.routeKey,
          workspaceGeneration: props.workspaceGeneration,
          files: tabs.openFiles.value.map(file => ({
            path: file.path,
            name: file.name,
            isDirty: !!file.isDirty,
          })),
          activePath: tabs.activeFile.value?.path || '',
        },
      }));
    };
    const {
      handleSelectFileItem,
      handleCloseFileItem,
      handleCloseFileItems,
      handleCloseFilesCapability,
    } = createFileCloseEventHandlers({
      liveStore,
      props,
      tabs,
      isDisposed: () => disposed,
    });
    Vue.watch(
      [tabs.openFiles, tabs.activeFileIndex],
      publishFileItems,
      { deep: true, flush: 'post' },
    );

    // --- Lifecycle ---
    Vue.onMounted(() => {
      ops.uploads.prewarm();
      window.addEventListener('workbench-message', handleWorkbenchMessage);
      window.addEventListener('workbench-open-file-in-active-view', ws.handleOpenFile);
      window.addEventListener('workbench-select-file-item', handleSelectFileItem);
      window.addEventListener('workbench-close-file-item', handleCloseFileItem);
      window.addEventListener('workbench-close-file-items', handleCloseFileItems);
      window.addEventListener('workbench-close-files-capability', handleCloseFilesCapability);
      window.addEventListener('workbench-files-open-dir', handleFilesOpenDir);
      window.addEventListener('conversation-deleted', tabs.handleConversationDeleted);
      window.addEventListener('keydown', handleGlobalKeydown);
      document.addEventListener('click', handleDocumentClick);
      window.addEventListener('resize', onResize);
      preview.initMermaid();
      if (store.currentAgent) {
        tree.initFileBrowser();
        store.sendWsMessage({
          type: 'restore_file_tabs',
          restoreRequestId: tabs.beginTabsRestoreRequest(),
        });
      }
    });

    Vue.onActivated(() => {
      capabilityActive.value = true;
      publishFileItems();
    });

    Vue.onDeactivated(() => {
      capabilityActive.value = false;
      qo.closeQuickOpen();
      qo.closeGoToLine();
      find.closeFindBar();
      ops.hideContextMenu();
    });

    Vue.onUnmounted(() => {
      disposed = true;
      tree.cancelReveal();
      tabs.saveTabsState(store.currentConversation);
      window.removeEventListener('workbench-message', handleWorkbenchMessage);
      window.removeEventListener('workbench-open-file-in-active-view', ws.handleOpenFile);
      window.removeEventListener('workbench-select-file-item', handleSelectFileItem);
      window.removeEventListener('workbench-close-file-item', handleCloseFileItem);
      window.removeEventListener('workbench-close-file-items', handleCloseFileItems);
      window.removeEventListener('workbench-close-files-capability', handleCloseFilesCapability);
      window.removeEventListener('workbench-files-open-dir', handleFilesOpenDir);
      window.removeEventListener('conversation-deleted', tabs.handleConversationDeleted);
      window.removeEventListener('keydown', handleGlobalKeydown);
      document.removeEventListener('click', handleDocumentClick);
      window.removeEventListener('resize', onResize);
      editor.destroyEditor();
      ops.cleanup();
    });

    return {
      store, debugStatus: editor.debugStatus, rootEl,
      treeVisible,
      isMobile, mobileView, mobileGoBack,
      fontSize, zoomIn, zoomOut, isTextZoomAvailable, onWheel, openActiveImagePreview,
      treePath: tree.treePath, treeRootPath: tree.treeRootPath,
      getTreeNode: tree.getTreeNode, sameTreePath: tree.samePath, flattenedTree: tree.flattenedTree,
      editingTreePath: tree.editingTreePath, treePathInputRef: tree.treePathInputRef,
      rootFolderName: tree.rootFolderName,
      startTreePathEdit: tree.startTreePathEdit,
      confirmTreePath: tree.confirmTreePath, cancelTreePathEdit: tree.cancelTreePathEdit,
      treePanelWidth, isTreeResizing, startTreeResize,
      openPreviewLink: event => handleWorkbenchBrowserLink(event, url => openWorkbenchBrowser(
        url, store.activeSessionRoute, store.effectiveWorkDir || '',
      )),
      openFiles: tabs.openFiles, activeFileIndex: tabs.activeFileIndex,
      activeFile: tabs.activeFile, activeFileBreadcrumbs, navigateBreadcrumb,
      navigationPath: tree.navigationPath, canNavigateTo: tree.canNavigateTo,
      fileLoading: tabs.fileLoading, fileSaving: tabs.fileSaving,
      editorContainer, officePreviewContainer: preview.officePreviewContainer,
      mdPreviewRef: preview.mdPreviewRef,
      isActiveMarkdown: preview.isActiveMarkdown, textPreviewMode: preview.textPreviewMode,
      mdRenderedHtml: preview.mdRenderedHtml, switchToTextEdit: preview.switchToTextEdit,
      switchToTextPreview: preview.switchToTextPreview,
      activeBinaryDocument, activeCanvasSupported, activeCanvasMode, toggleCanvasMode,
      onSwitchToTextPreview, onSwitchToTextEdit, onCanvasContentUpdate,
      onCanvasMediaLoad, onCanvasMediaError,
      resolveCanvasRelativeMediaUrl, onCanvasRelativeLink,
      canOpenCreation, openFolderInCreation, ctxOpenInCreation,
      isActiveTextPreview: preview.isActiveTextPreview, isActiveHtml: preview.isActiveHtml, isActiveSvg: preview.isActiveSvg, isActiveCsv: preview.isActiveCsv,
      htmlPreviewDocument: preview.htmlPreviewDocument,
      folderPickerOpen: fp.folderPickerOpen, folderPickerPath: fp.folderPickerPath,
      folderPickerEntries: fp.folderPickerEntries, folderPickerLoading: fp.folderPickerLoading,
      folderPickerError: fp.folderPickerError, loadFolderPickerDir: fp.loadFolderPickerDir,
      folderPickerSelected: fp.folderPickerSelected,
      searchQuery: qo.searchQuery, searchResults: qo.searchResults, searchLoading: qo.searchLoading,
      onSearchInput: qo.onSearchInput, clearSearch: qo.clearSearch,
      onSearchResultClick: qo.onSearchResultClick,
      quickOpenVisible: qo.quickOpenVisible, quickOpenQuery: qo.quickOpenQuery,
      quickOpenResults: qo.quickOpenResults, quickOpenSelectedIndex: qo.quickOpenSelectedIndex,
      quickOpenLoading: qo.quickOpenLoading, quickOpenInput: qo.quickOpenInput,
      openQuickOpen: qo.openQuickOpen, closeQuickOpen: qo.closeQuickOpen,
      onQuickOpenInput: qo.onQuickOpenInput,
      quickOpenSelectNext: qo.quickOpenSelectNext, quickOpenSelectPrev: qo.quickOpenSelectPrev,
      quickOpenConfirm: qo.quickOpenConfirm, quickOpenOpenFile: qo.quickOpenOpenFile,
      goToLineVisible: qo.goToLineVisible, goToLineValue: qo.goToLineValue,
      goToLineInput: qo.goToLineInput, openGoToLine: qo.openGoToLine,
      closeGoToLine: qo.closeGoToLine, goToLineConfirm,
      findBarVisible: find.findBarVisible, replaceBarVisible: find.replaceBarVisible,
      findQuery: find.findQuery, replaceQuery: find.replaceQuery,
      findCaseSensitive: find.findCaseSensitive, findUseRegex: find.findUseRegex,
      findMatchCount: find.findMatchCount, findMatchIndex: find.findMatchIndex,
      findInputRef: find.findInputRef, replaceInputRef: find.replaceInputRef,
      onFindInput: find.onFindInput, findNext: find.findNext, findPrev: find.findPrev,
      openFindBar: find.openFindBar, closeFindBar: find.closeFindBar,
      toggleReplaceBar: find.toggleReplaceBar, replaceOne: find.replaceOne, replaceAll: find.replaceAll,
      selectedPaths: ops.selectedPaths, fileOperating: ops.fileOperating,
      uploadRows: ops.uploads.rows, retryUpload: ops.uploads.retry, removeUpload: ops.uploads.remove,
      pickUploads(event) {
        ops.uploads.enqueue(event.target.files, tree.treeRootPath.value);
        event.target.value = '';
      },
      fileOpFeedback: ops.fileOpFeedback,
      newFileDialogVisible: ops.newFileDialogVisible, newFileName: ops.newFileName,
      newFileType: ops.newFileType, newFileInput: ops.newFileInput,
      moveDialogVisible: ops.moveDialogVisible, moveDestination: ops.moveDestination,
      moveDestInput: ops.moveDestInput,
      toggleSelection: ops.toggleSelection, clearSelection: ops.clearSelection,
      showNewFileDialog: ops.showNewFileDialog, confirmNewFile: ops.confirmNewFile,
      deleteSingleFile, deleteSelected,
      openMoveDialog: ops.openMoveDialog, confirmMove: ops.confirmMove,
      contextMenu: ops.contextMenu, showContextMenu: ops.showContextMenu,
      hideContextMenu: ops.hideContextMenu,
      ctxRename: ops.ctxRename, ctxCopy: ops.ctxCopy, ctxMoveTo: ops.ctxMoveTo,
      ctxDelete, ctxDownload: ops.ctxDownload, downloadActiveFile,
      renameDialogVisible: ops.renameDialogVisible, renameNewName: ops.renameNewName,
      renameInput: ops.renameInput, confirmRename: ops.confirmRename,
      dragState: ops.dragState, externalDropActive: ops.externalDropActive,
      onDragStart: ops.onDragStart, onDragOver: ops.onDragOver,
      onDragLeave: ops.onDragLeave, onDrop,
      onTreeDragOver: ops.onTreeDragOver, onTreeDragLeave: ops.onTreeDragLeave, onTreeDrop,
      loadRootDirectory: tree.loadRootDirectory, onTreeItemClick: tree.onTreeItemClick,
      openFileInTab: tabs.openFileInTab,
      switchToTab: tabs.switchToTab, closeFileTab: tabs.closeFileTab, saveFile,
      openFolderPicker: fp.openFolderPicker, folderPickerNavigateUp: fp.folderPickerNavigateUp,
      folderPickerSelectItem: fp.folderPickerSelectItem, folderPickerEnter: fp.folderPickerEnter,
      confirmFolderPicker: fp.confirmFolderPicker,
      getFileIcon: () => '', getFileIconHtml, getFolderIcon, formatSize,
      onImagePreviewLoad, onImagePreviewError, onVideoPreviewLoad, onVideoPreviewError,
      onAudioPreviewLoad, onAudioPreviewError, onPdfPreviewError, pdfPreviewSupported,
      refresh: tree.refresh, placeholderPath: Vue.computed(() => {
        const dir = getEffectiveWorkDir();
        return dir ? t('files.workDir', { dir }) : t('files.enterDirPath');
      }),
    };
  }
};
