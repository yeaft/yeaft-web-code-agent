/**
 * fileEditor — CodeMirror editor composable for FilesTab.
 * Manages editor creation/destruction, undo history, file type detection, mode mapping.
 */

// File type detection constants
const OFFICE_EXT = new Set(['.docx', '.xlsx', '.xls']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.flac', '.aac']);
const BINARY_EXT = new Set(['.doc', '.ppt', '.pptx', '.zip', '.gz', '.bz2', '.xz', '.7z', '.rar', '.tar', '.exe', '.dll', '.so', '.dylib', '.wasm', '.bin', '.sqlite', '.sqlite3', '.db', '.woff', '.woff2', '.ttf', '.otf', '.avif', '.heic', '.tif', '.tiff']);
const PDF_EXT = new Set(['.pdf']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico']);
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.webm', '.ogv', '.ogg', '.mov']);
const HTML_EXT = new Set(['.html', '.htm']);
const MD_EXT = new Set(['.md', '.markdown', '.mdx']);

export function getFileType(name) {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'text';
  const ext = name.substring(dot).toLowerCase();
  if (OFFICE_EXT.has(ext)) return 'office';
  if (PDF_EXT.has(ext)) return 'pdf';
  if (IMAGE_EXT.has(ext)) return 'image';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (BINARY_EXT.has(ext)) return 'binary';
  return 'text';
}

export function isMarkdownFile(name) {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return false;
  return MD_EXT.has(name.substring(dot).toLowerCase());
}

export function isHtmlFile(name) {
  const dot = name.lastIndexOf('.');
  return dot >= 0 && HTML_EXT.has(name.substring(dot).toLowerCase());
}

export function isSvgFile(name) {
  return name.toLowerCase().endsWith('.svg');
}

export function isCsvFile(name) {
  return name.toLowerCase().endsWith('.csv');
}

export function isPreviewableTextFile(name) {
  return isMarkdownFile(name) || isHtmlFile(name) || isSvgFile(name) || isCsvFile(name);
}

export function getModeForFile(filename) {
  const ext = filename.split('.').pop()?.toLowerCase();
  const modeMap = {
    'js': 'javascript', 'mjs': 'javascript', 'jsx': 'javascript',
    'ts': { name: 'javascript', typescript: true },
    'tsx': { name: 'javascript', typescript: true },
    'json': { name: 'javascript', json: true },
    'py': 'python',
    'html': 'htmlmixed', 'htm': 'htmlmixed', 'vue': 'htmlmixed',
    'xml': 'xml', 'svg': 'xml',
    'css': 'css', 'scss': 'css', 'less': 'css',
    'sh': 'shell', 'bash': 'shell', 'zsh': 'shell',
    'c': 'text/x-csrc', 'h': 'text/x-csrc',
    'cpp': 'text/x-c++src', 'hpp': 'text/x-c++src',
    'cs': 'text/x-csharp',
    'java': 'text/x-java',
    'md': 'markdown', 'markdown': 'markdown',
  };
  return modeMap[ext] || 'text/plain';
}

/** Editors normalize line endings; a full undo must restore the original text. */
export function updateFileText(file, current) {
  const original = file.originalContent || '';
  const prevContent = file.content;
  const normalize = text => text.replace(/\r\n?/g, '\n');
  file.content = normalize(current) === normalize(original) ? original : current;
  file.isDirty = file.content !== original;
  // External edits (e.g. Canvas edit while CodeMirror is unmounted) invalidate
  // any saved CodeMirror history/state so returning to Edit starts cleanly.
  if (!file.cmInstance && file.content !== prevContent) {
    file.cmState = null;
  }
}

export function createFileEditor(store, {
  activeFile, editorContainer, fontSize,
  clearFindMarkers, openFindBar, saveFile, canCreateEditor = () => true
}) {
  const debugStatus = Vue.ref('');
  const undoHistoryMap = Vue.reactive({});

  // Late-bound callbacks to avoid forward references.
  // Set via setKeyBindings() after dependent composables are created.
  let _openQuickOpen = () => {};
  let _openGoToLine = () => {};

  const setKeyBindings = ({ openQuickOpen, openGoToLine }) => {
    _openQuickOpen = openQuickOpen;
    _openGoToLine = openGoToLine;
  };

  const createEditor = (fileObj, retryCount = 0) => {
    // Delayed reads/retries may outlive a tab or a switch back to Preview.
    if (!fileObj || (fileObj.fileType && fileObj.fileType !== 'text') || Vue.toRaw(fileObj) !== Vue.toRaw(activeFile.value) || !canCreateEditor(fileObj)) return;
    if (!editorContainer.value) {
      if (retryCount < 20) {
        setTimeout(() => createEditor(fileObj, retryCount + 1), 100);
      }
      return;
    }
    if (!fileObj) return;

    editorContainer.value.innerHTML = '';

    if (typeof CodeMirror === 'undefined') {
      const ta = document.createElement('textarea');
      ta.value = fileObj.content || '';
      ta.style.cssText = 'width:100%;height:100%;border:none;outline:none;resize:none;padding:12px;font-family:monospace;font-size:12px;background:var(--bg-main);color:var(--text-main);white-space:pre;tab-size:4;';
      ta.spellcheck = false;
      ta.addEventListener('input', () => {
        updateFileText(fileObj, ta.value);
      });
      ta.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); saveFile(); }
      });
      editorContainer.value.appendChild(ta);
      debugStatus.value = '';
      return;
    }

    const inCosmos = Boolean(editorContainer.value?.closest?.('.cosmos-workbench-host'));
    const isDark = inCosmos || document.documentElement.getAttribute('data-theme') === 'dark';
    const theme = isDark ? 'material-darker' : 'default';
    try {
      const cm = CodeMirror(editorContainer.value, {
        value: fileObj.content || '',
        mode: getModeForFile(fileObj.name),
        theme: theme,
        lineNumbers: true,
        tabSize: 4,
        indentWithTabs: false,
        lineWrapping: false,
        readOnly: false,
        extraKeys: {
          'Ctrl-S': () => saveFile(),
          'Cmd-S': () => saveFile(),
          'Ctrl-P': () => _openQuickOpen(),
          'Cmd-P': () => _openQuickOpen(),
          'Ctrl-G': () => _openGoToLine(),
          'Cmd-G': () => _openGoToLine(),
          'Ctrl-F': () => openFindBar(false),
          'Cmd-F': () => openFindBar(false),
          'Ctrl-R': () => openFindBar(true),
          'Cmd-R': () => openFindBar(true),
          'Ctrl-H': () => openFindBar(true),
          'Cmd-H': () => openFindBar(true),
        }
      });

      cm.on('change', () => {
        const current = cm.getValue();
        updateFileText(fileObj, current);
      });

      fileObj.cmInstance = cm;
      cm.getWrapperElement().style.fontSize = fontSize.value + 'px';

      const convId = store.currentConversation;
      if (fileObj.cmState === null) {
        if (convId && undoHistoryMap[convId]) {
          delete undoHistoryMap[convId][fileObj.path];
        }
        fileObj.cmState = undefined;
      } else if (convId && undoHistoryMap[convId]?.[fileObj.path]) {
        cm.setHistory(undoHistoryMap[convId][fileObj.path]);
      }

      Vue.nextTick(() => {
        cm.refresh();
        setTimeout(() => cm.refresh(), 200);
      });

      debugStatus.value = '';
    } catch (err) {
      debugStatus.value = `Editor error: ${err.message}`;
      console.error('[FilesTab] createEditor:', err);
    }
  };

  const destroyEditor = () => {
    clearFindMarkers();
    const file = activeFile.value;
    if (file?.cmInstance) {
      file.cmInstance.toTextArea && file.cmInstance.toTextArea();
      file.cmInstance = null;
    }
    if (editorContainer.value) {
      editorContainer.value.innerHTML = '';
    }
  };

  const saveCurrentUndoHistory = () => {
    const convId = store.currentConversation;
    if (!convId) return;
    const file = activeFile.value;
    if (file?.cmInstance) {
      if (!undoHistoryMap[convId]) undoHistoryMap[convId] = {};
      undoHistoryMap[convId][file.path] = file.cmInstance.getHistory();
    }
  };

  const saveAllUndoHistory = (convId) => {
    if (!convId) return;
    const file = activeFile.value;
    if (file?.cmInstance) {
      if (!undoHistoryMap[convId]) undoHistoryMap[convId] = {};
      undoHistoryMap[convId][file.path] = file.cmInstance.getHistory();
    }
  };

  const cleanupUndoHistory = (convId, filePath) => {
    if (convId && undoHistoryMap[convId]) {
      delete undoHistoryMap[convId][filePath];
    }
  };

  const deleteConversationHistory = (convId) => {
    delete undoHistoryMap[convId];
  };

  return {
    debugStatus, undoHistoryMap,
    createEditor, destroyEditor, setKeyBindings,
    saveCurrentUndoHistory, saveAllUndoHistory,
    cleanupUndoHistory, deleteConversationHistory
  };
}
