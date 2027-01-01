import { zhCN as readerZh, en as readerEn } from './creation-pair-reader.js';
import { zhCN as aiZh, en as aiEn } from './creation-pair-ai.js';

function namespace(prefix, dict) {
  return Object.fromEntries(Object.entries(dict).map(([key, text]) => [`${prefix}.${key}`, text]));
}
export const zhCN = {
  ...namespace('pairReader', readerZh), ...namespace('pairAI', aiZh),
  ...namespace('pair', {
    open: '在写作栏打开', read: '在对照栏打开', pick: '选择对照文件', search: '搜索文件名或路径', empty: '没有匹配的文稿',
    unsaved: '尚未保存，保存后可关闭', close: '关闭 {name}', toggle: '对照写作', hide: '收起对照栏', flip: '交换位置', resize: '调整对照栏大小',
    focus: '沉浸写作', exit: '退出沉浸写作 (Esc)', refresh: '重新读取底本', drop: '也可以从文件树拖入底本、骨架或上一章',
    conflict: '磁盘原件已变化，当前显示未保存的工作稿。请在写作栏核对。', live: '正在对照未保存的工作稿', updated: '底本已更新', pin: '固定到参考区',
  }),
};
export const en = {
  ...namespace('pairReader', readerEn), ...namespace('pairAI', aiEn),
  ...namespace('pair', {
    open: 'Open for writing', read: 'Open alongside', pick: 'Choose a reading file', search: 'Search names or paths', empty: 'No matching documents',
    unsaved: 'Save changes before closing', close: 'Close {name}', toggle: 'Side by side', hide: 'Hide reading pane', flip: 'Swap sides', resize: 'Resize reading pane',
    focus: 'Focus on writing', exit: 'Exit focus (Esc)', refresh: 'Reload reading file', drop: 'Or drag in a draft, outline or earlier chapter from the file tree',
    conflict: 'The disk copy changed. Showing your unsaved draft. Open for writing to review.', live: 'Reading unsaved changes', updated: 'Reading file updated', pin: 'Pin to references',
  }),
};
