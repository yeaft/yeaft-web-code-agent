import { DEFAULT_SLASH_COMMANDS, YEAFT_DEFAULT_SLASH_COMMANDS, getCommandDescription, buildGroupedCommands, mergeSlashCommands, resolveDynamicSlashCommands } from '../utils/slash-commands.js';
import { buildAutocompleteItems as buildExpertAutocomplete, getSelectionLabel, EXPERT_ROLES, MAX_SELECTIONS } from '../utils/expert-roles.js';
import VpMentionAutocomplete, {
  filterVpMentions,
  applyMentionSelection,
  selectMentionCandidates,
  vpMentionListboxId,
  vpMentionOptionId,
} from './VpMentionAutocomplete.js';
import MessageComposer from './MessageComposer.js';
import { useComposerAttachments, sessionUploadBatches, uploadSessionAttachments, hasAttachmentFileId, SESSION_FILE_ACCEPT } from '../utils/composer-attachments.js';
import { useUserShortcuts, matchShortcut } from '../utils/user-shortcuts.js';
import {
  CANVAS_COMPOSER_DRAFT,
  getCanvasContextRefs,
  isCanvasSelectionRef,
  removeCanvasContextRef,
  removeCanvasContextRefsByIds,
  formatCanvasContextPrefix,
} from '../utils/canvas-context.js';
import { getCreationLibrary, useCreationLibraryPicker } from '../utils/creation-library-mentions.js';
import { workbenchRouteKey } from '../utils/workbench-route.js';

export default {
  name: 'ChatInput',
  components: { MessageComposer, VpMentionAutocomplete },
  props: {
    /** Custom send: (text, attachmentInfos, quote?, quickSend?) => value | Promise.
     * false/rejection retains the draft; acceptance transfers previews to messages. */
    sendFn: { type: Function, default: null },
    /** Explicit opt-in: CLI / Work Center do not support native per-turn model overrides. */
    quickSendEnabled: { type: Boolean, default: false },
    hideVpMentions: { type: Boolean, default: false },
    /** Custom cancel/stop function. Overrides store.cancelExecution. */
    cancelFn: { type: Function, default: null },
    /** i18n key for placeholder text. Defaults to 'chatInput.placeholder'. */
    placeholderKey: { type: String, default: '' },
    /** External processing flag. Controls stop button visibility. */
    showStop: { type: Boolean, default: false },
    collapseStartActions: { type: Boolean, default: false },
    /** Explicit Chat conversation this input controls. Defaults to the active view conversation. */
    conversationId: { type: String, default: null },
    /** Explicit draft scope. Use this when one conversation contains multiple logical inputs. */
    draftKey: { type: String, default: null },
    /** Structured Session message quote shown above the composer. */
    quote: { type: Object, default: null },
    disabled: { type: Boolean, default: false },
    disabledPlaceholderKey: { type: String, default: '' },
    /** Enable Workbench Canvas context reference chips & prefixing. */
    enableCanvasRefs: { type: Boolean, default: true },
    /** Explicit Canvas route key scope. When provided, never falls back to global activeSessionRoute. */
    canvasRouteKey: { type: String, default: undefined }
  },
  emits: ['remove-quote', 'quote-consumed', 'close-start-actions'],
  template: `
    <footer class="input-area" ref="inputAreaRef">
      <!-- Expert chips bar (above attachments) — hidden in custom send mode and btw mode -->
      <div v-if="quote" class="input-quote-preview">
        <div class="input-quote-main">
          <div class="input-quote-meta">{{ $t('message.replyingTo', { author: quote.author }) }}</div>
          <div v-if="quote.content" class="input-quote-content">{{ quote.content }}</div>
          <div v-if="quote.todos && quote.todos.length" class="input-quote-todos">
            <div v-for="todo in quote.todos" :key="todo.content" class="input-quote-todo">
              <span class="input-quote-todo-status">{{ todoStatusSymbol(todo.status) }}</span>
              <span>{{ todo.status === 'in_progress' ? (todo.activeForm || todo.content) : todo.content }}</span>
            </div>
          </div>
        </div>
        <button type="button" class="input-quote-remove" @click="$emit('remove-quote')" :title="$t('message.removeQuote')" :aria-label="$t('message.removeQuote')">×</button>
      </div>
      <div v-if="canvasRefs.length > 0" class="canvas-context-bar" :class="{ 'has-multiple-selections': multiSelection }" role="list">
        <div
          v-for="refItem in canvasRefs"
          :key="refItem.id"
          class="canvas-context-chip"
          :class="'canvas-chip-' + refItem.kind"
          role="listitem"
          :title="refItem.filePath || refItem.fileName"
        >
          <span class="canvas-chip-badge" aria-hidden="true">{{ canvasKindBadge(refItem.kind) }}</span>
          <span v-if="multiSelection && canvasSelectionNumbers.has(refItem.id)" class="canvas-chip-name">
            {{ $t('creation.canvas.selectionNumber', { number: canvasSelectionNumbers.get(refItem.id) }) }} · {{ refItem.fileName }}
          </span>
          <span v-else-if="refItem.automatic || refItem.retainedSelection" class="canvas-chip-name">
            {{ $t(refItem.automatic ? 'creation.canvas.selectionContext' : 'creation.canvas.selectionKeptLabel') }} · {{ refItem.fileName }}
          </span>
          <span v-else-if="refItem.kind === 'annotated'" class="canvas-chip-name">
            {{ $t('creation.writing.snapshot') }} · {{ refItem.count }} · {{ refItem.fileName }}
          </span>
          <span v-else-if="refItem.kind === 'version'" class="canvas-chip-name">
            {{ refItem.versionLabel || refItem.versionId }} · {{ refItem.fileName }}
          </span>
          <span v-else class="canvas-chip-name">{{ refItem.fileName }}</span>
          <span v-if="canvasRefLocation(refItem)" class="canvas-chip-loc">{{ canvasRefLocation(refItem) }}</span>
          <span v-if="refItem.snippet" class="canvas-chip-snippet">{{ refItem.snippet }}</span>
          <button
            type="button"
            class="canvas-chip-remove"
            @click="removeCanvasRef(refItem.id)"
            :title="$t(refItem.automatic ? 'creation.canvas.selectionContextRemove' : 'creation.canvas.contextChipRemove')"
            :aria-label="multiSelection && canvasSelectionNumbers.has(refItem.id)
              ? $t('creation.canvas.removeSelectionNumber', { number: canvasSelectionNumbers.get(refItem.id) })
              : $t(refItem.automatic ? 'creation.canvas.selectionContextRemove' : 'creation.canvas.contextChipRemove')"
          >×</button>
        </div>
      </div>
      <div class="expert-chips-bar" v-if="!sendFn && !store.btwMode && expertSelections.length > 0">
        <span
          v-for="(sel, index) in expertSelections"
          :key="sel.role + (sel.action || '')"
          class="expert-input-chip"
        >
          {{ getExpertLabel(sel) }}
          <button class="chip-remove" @click="removeExpertSelection(index)">&times;</button>
        </span>
      </div>
      <div
        v-if="quickSends.length && inputFocused"
        class="mobile-quick-send-bar"
        role="toolbar"
        :aria-label="$t('quickSend.composer.label')"
      >
        <button
          v-for="(preset, index) in quickSends"
          :key="preset.id || index"
          type="button"
          class="mobile-quick-send-button"
          :disabled="!canQuickSend || preset.available === false"
          :title="preset.available === false ? $t('quickSend.modelRequired') : preset.name"
          :aria-label="$t('quickSend.composer.send', { number: index + 1, name: preset.name })"
          @pointerdown.prevent
          @click="sendQuick(preset)"
        >
          <span>{{ preset.name }}</span>
        </button>
      </div>
      <div v-if="visibleConnectionHint" class="composer-connection" role="status">
        <span>{{ $t(visibleConnectionHint) }}</span>
        <button v-if="store.connectionState === 'disconnected' && !store.networkOffline"
          type="button" class="btn-ghost composer-reconnect" @click="store.manualReconnect()">{{ $t('chat.connection.reconnect') }}</button>
      </div>
      <div v-if="attachmentError" role="alert" class="file-op-feedback error">
        {{ $t(attachmentError, { limit: attachmentLimit }) }}
        <button type="button" class="btn-ghost" :aria-label="$t('common.close')" @click="attachmentError = ''">&times;</button>
      </div>
      <MessageComposer
        ref="messageComposerRef"
        v-model="inputText"
        :class="{ 'btw-active': store.btwMode, 'is-disabled': disabled }"
        :placeholder="disabled && disabledPlaceholderKey ? $t(disabledPlaceholderKey) : (store.btwMode ? $t('btw.placeholder') : (isCompacting ? $t('chatHeader.compacting') : $t(effectivePlaceholderKey)))"
        :disabled="disabled || (isCompacting && !connectionHint)"
        :can-send="canSend"
        :sending="sending"
        editable-while-sending
        keyboard-send
        :attachments-enabled="attachmentsAllowed"
        :attachments="attachments"
        :attachment-hint="$t('chatInput.uploadLimit', { limit: attachmentLimit })"
        :attachment-accept="SESSION_FILE_ACCEPT"
        @files-selected="addFiles"
        @retry-attachment="retryAttachment"
        @remove-attachment="removeAttachment"
        :show-stop="isStopVisible"
        :collapse-start-actions="collapseStartActions"
        :start-actions-scope="draftKey"
        @close-start-actions="$emit('close-start-actions')"
        :input-id="inputElementId"
        :send-label="$t('chatInput.send')"
        :stop-label="$t('chatInput.stop')"
        aria-autocomplete="list"
        aria-haspopup="listbox"
        :aria-controls="libraryPopup?.mode === 'mention' ? libraryListId : (vpMentionPopupOpen ? vpMentionPopupId : null)"
        :aria-activedescendant="libraryPopup?.mode === 'mention' ? libraryActiveId : vpMentionActiveOptionId"
        @input="handleInput"
        @keydown="handleKeydown"
        @focus="inputFocused = true"
        @blur="onBlur"
        @send="send"
        @stop="cancelExecution"
      >
        <template #overlays>
          <div v-if="libraryPopup" class="slash-autocomplete creation-library-picker" @focusout="onLibraryFocusout">
            <div class="slash-group-label">{{ $t('chatInput.library.title') }}</div>
            <input v-if="libraryPopup.mode === 'search'" ref="librarySearchRef" type="search"
              role="combobox" aria-autocomplete="list" aria-expanded="true" :aria-controls="libraryListId"
              :aria-activedescendant="libraryActiveId" :aria-label="$t('chatInput.library.search')"
              :placeholder="$t('chatInput.library.search')" :value="libraryPopup.query"
              @input="updateLibrarySearch($event.target.value)" @keydown="handleLibraryKeydown" />
            <div :id="libraryListId" role="listbox" :aria-label="$t('chatInput.library.title')">
              <div v-for="(item, index) in libraryItems" :key="item.id" :id="libraryListId + '-' + index"
                role="option" :aria-selected="index === libraryIndex" class="slash-autocomplete-item"
                :class="{ active: index === libraryIndex }" @pointerdown.prevent
                @mouseenter="libraryIndex = index" @click="selectLibraryItem(item)">
                <span>{{ item.label }}</span><span v-if="item.path" class="slash-cmd-desc">{{ item.path }}</span>
              </div>
            </div>
            <div v-if="libraryStatus || !libraryItems.length" class="slash-group-label" role="status">
              {{ $t(libraryStatus || 'chatInput.library.empty') }}
            </div>
          </div>
          <!-- Slash command autocomplete -->
          <div class="slash-autocomplete" v-if="!store.btwMode && showAutocomplete && flatItems.length > 0" ref="autocompleteRef">
            <template v-for="group in groupedCommands" :key="group.label">
              <div class="slash-group-label">{{ group.label }}</div>
              <div
                v-for="item in group.items"
                :key="item.cmd"
                class="slash-autocomplete-item"
                :class="{ active: item.flatIndex === selectedIndex }"
                @mousedown.prevent="selectCommand(item.cmd)"
                @mouseenter="selectedIndex = item.flatIndex"
              >
                <span class="slash-cmd-name">{{ item.cmd }}</span>
                <span class="slash-cmd-desc">{{ item.desc }}</span>
              </div>
              <div v-if="!group.isLast" class="slash-group-separator"></div>
            </template>
          </div>
          <!-- @ Expert autocomplete -->
          <div class="slash-autocomplete expert-autocomplete" v-if="!store.btwMode && showExpertAutocomplete && expertAutocompleteFiltered.length > 0" ref="expertAutocompleteRef">
            <div class="slash-group-label">Experts</div>
            <div
              v-for="(item, idx) in expertAutocompleteFiltered"
              :key="item.roleId + (item.actionId || '')"
              class="slash-autocomplete-item"
              :class="{ active: idx === expertSelectedIndex }"
              @mousedown.prevent="selectExpertItem(item)"
              @mouseenter="expertSelectedIndex = idx"
            >
              <span class="slash-cmd-name">{{ item.displayText }}</span>
              <span class="slash-cmd-desc">{{ item.roleTitle }}</span>
            </div>
          </div>
          <!-- task-334j: VP @ autocomplete (mutually exclusive with expert) -->
          <VpMentionAutocomplete
            v-if="vpMentionPopupOpen"
            :vps="mentionVpCandidates"
            :query="vpMentionQuery"
            :selected-index="vpSelectedIndex"
            :input-id="inputElementId"
            @select="selectVpMention"
            @hover-index="vpSelectedIndex = $event"
          />
        </template>
        <template #start-actions="{ inActionMenu }">
          <span v-if="store.btwMode" class="btw-input-tag">BTW</span>
          <slot name="actions-start" :in-action-menu="inActionMenu"></slot>
        </template>
        <template #end-actions-before>
          <button v-if="librarySource" type="button" class="btn-ghost creation-library-trigger"
            :disabled="disabled || isCompacting" :aria-expanded="libraryPopup?.mode === 'search'"
            @click="openLibrarySearch">{{ $t('chatInput.library.button') }}</button>
          <slot name="actions-end-before"></slot>
        </template>
      </MessageComposer>
    </footer>
  `,
  setup(props, { emit }) {
    const store = Pinia.useChatStore();
    const authStore = Pinia.useAuthStore();
    const vpStore = Pinia.useVpStore();
    // Session roster provides the candidates for @mentions.
    const sessionsStore = (Pinia.useSessionsStore ? Pinia.useSessionsStore() : null);
    const ownsCanvasComposer = Vue.inject(CANVAS_COMPOSER_DRAFT, null);
    const inputText = Vue.ref('');
    const inputFocused = Vue.ref(false);
    const messageComposerRef = Vue.ref(null);
    const inputRef = Vue.computed(() => messageComposerRef.value?.getTextarea?.() || null);
    const componentUid = Vue.getCurrentInstance()?.uid ?? 0;
    const inputElementId = `chat-input-${componentUid}`;
    const sending = Vue.ref(false);
    const inputAreaRef = Vue.ref(null);
    const autocompleteRef = Vue.ref(null);
    const expertAutocompleteRef = Vue.ref(null);

    // Derived: is this a custom-send context?
    const isCustomSend = Vue.computed(() => !!props.sendFn);

    const attachmentsAllowed = Vue.computed(() => {
      if (store.btwMode) return false;
      return true;
    });

    // Placeholder i18n key
    const effectivePlaceholderKey = Vue.computed(() => props.placeholderKey || 'chatInput.placeholder');

    // Stop button visibility: use prop or fall back to store.isProcessing
    const isStopVisible = Vue.computed(() => props.showStop || (!isCustomSend.value && store.isProcessing));

    // Expert panel selections: synced with store
    const expertSelections = Vue.computed({
      get: () => store.expertSelections || [],
      set: (val) => { store.expertSelections = val; }
    });

    // @ expert autocomplete state
    const showExpertAutocomplete = Vue.ref(false);
    const expertSelectedIndex = Vue.ref(0);
    const allExpertItems = Vue.computed(() => buildExpertAutocomplete(store.customExpertRoles));

    const expertAutocompleteFiltered = Vue.computed(() => {
      const text = inputText.value;
      const atIdx = text.lastIndexOf('@');
      if (atIdx === -1 || !showExpertAutocomplete.value) return [];
      const query = text.slice(atIdx + 1).toLowerCase();
      return allExpertItems.value
        .filter(item => {
          if (!query) return true;
          return item.searchText.includes(query);
        })
        .filter(item => {
          // Exclude already-selected roles
          return !expertSelections.value.some(s => s.role === item.roleId);
        })
        .slice(0, 12); // limit results
    });

    const selectExpertItem = (item) => {
      if (expertSelections.value.length >= MAX_SELECTIONS) return;
      const newSelection = { role: item.roleId, action: item.actionId };
      store.expertSelections = [...expertSelections.value, newSelection];
      // Remove @query from input text
      const text = inputText.value;
      const atIdx = text.lastIndexOf('@');
      if (atIdx !== -1) {
        inputText.value = text.slice(0, atIdx).trimEnd();
      }
      showExpertAutocomplete.value = false;
      Vue.nextTick(() => inputRef.value?.focus());
    };

    const removeExpertSelection = (index) => {
      const arr = [...expertSelections.value];
      arr.splice(index, 1);
      store.expertSelections = arr;
    };

    const getExpertLabel = (sel) => getSelectionLabel(sel, store.customExpertRoles);
    const todoStatusSymbol = (status) => {
      if (status === 'completed') return '✓';
      if (status === 'in_progress') return '→';
      return '○';
    };

    // ★ task-334j: VP @ autocomplete state (mutually exclusive with expert autocomplete).
    // Gating: show VP autocomplete when in Yeaft multi-VP context; otherwise expert.
    const showVpAutocomplete = Vue.ref(false);
    const vpSelectedIndex = Vue.ref(0);

    const isInYeaftGroupContext = () => {
      // task-338-F5: decouple gate from VP list hydration state so Yeaft
      // view always routes `@` to VP candidates. Empty-state rendering is
      // handled downstream by VpMentionAutocomplete. But keep the gate tied
      // to the actual send surface: Chat mode must stay on the expert path,
      // while group/Yeaft mode alone gets VP mentions. This prevents a mode
      // check from making ordinary Chat messages follow group semantics.
      return store.currentView === 'yeaft' && !!store.currentAgent;
    };

    const vpMentionQuery = Vue.computed(() => {
      const text = inputText.value;
      const atIdx = text.lastIndexOf('@');
      if (atIdx < 0 || !showVpAutocomplete.value) return '';
      return text.slice(atIdx + 1);
    });

    // Group-scoped `@` autocomplete: only roster VPs are mentionable.
    // Active-group resolution mirrors YeaftPage's middle-column resolver
    // (filter wins, then sessionsStore.activeSessionId, then no group).
    //
    // TODO(arch): this `yeaftActiveSessionFilter || activeSessionId` chain is
    //   duplicated in YeaftPage.js (timeline + topbar) and MessageList.js
    //   (IM layout gate). Consolidate into a `sessionsStore.activeGroupIdResolved`
    //   getter and migrate all call sites in a follow-up PR.
    const mentionVpCandidates = Vue.computed(() => {
      if (!sessionsStore) return selectMentionCandidates(vpStore.vpList, null, vpMentionQuery.value);
      const activeSessionId = store.yeaftActiveSessionFilter || sessionsStore.activeSessionId || null;
      const activeSession = typeof sessionsStore.sessionById === 'function'
        ? sessionsStore.sessionById(activeSessionId, store.currentAgent || null)
        : sessionsStore.sessions?.[activeSessionId];
      return selectMentionCandidates(vpStore.vpList, activeSession, vpMentionQuery.value);
    });
    const filteredVpMentions = Vue.computed(() => (
      filterVpMentions(mentionVpCandidates.value, vpMentionQuery.value)
    ));
    const vpMentionPopupOpen = Vue.computed(() => (
      !store.btwMode
      && !props.hideVpMentions
      && showVpAutocomplete.value
      && !showExpertAutocomplete.value
      && filteredVpMentions.value.length > 0
    ));
    const vpMentionPopupId = vpMentionListboxId(inputElementId);
    const vpMentionActiveOptionId = Vue.computed(() => {
      if (!vpMentionPopupOpen.value) return null;
      const activeVp = filteredVpMentions.value[vpSelectedIndex.value];
      return activeVp ? vpMentionOptionId(inputElementId, activeVp.vpId) : null;
    });

    const selectVpMention = (vp) => {
      if (!vp || !vp.vpId) return;
      inputText.value = applyMentionSelection(inputText.value, vp.vpId);
      showVpAutocomplete.value = false;
      vpSelectedIndex.value = 0;
      Vue.nextTick(() => inputRef.value?.focus());
    };

    const effectiveDraftKey = Vue.computed(() => {
      return props.draftKey || props.conversationId || store.currentConversation || null;
    });

    // 恢复当前会话的草稿
    if (effectiveDraftKey.value && store.inputDrafts[effectiveDraftKey.value]) {
      inputText.value = store.inputDrafts[effectiveDraftKey.value];
    }

    // 监听输入变化，保存草稿到 store
    Vue.watch(inputText, (val) => {
      const key = effectiveDraftKey.value;
      if (key) {
        if (val) {
          store.inputDrafts[key] = val;
        } else {
          delete store.inputDrafts[key];
        }
      }
    });
    Vue.watch(filteredVpMentions, (list) => {
      if (list.length === 0) {
        vpSelectedIndex.value = 0;
        return;
      }
      if (vpSelectedIndex.value >= list.length) vpSelectedIndex.value = list.length - 1;
    });

    // 切换会话时恢复/保存草稿
    Vue.watch(effectiveDraftKey, (newId, oldId) => {
      if (oldId && inputText.value) {
        store.inputDrafts[oldId] = inputText.value;
      }
      inputText.value = (newId && store.inputDrafts[newId]) || '';
    });

    // feat-vp-list-ui-polish: external mention API. Parents that need to
    // inject an `@<vpId> ` token into the draft (e.g. YeaftPage when its
    // Session status pane gets clicked) call this via a template ref. Keeping
    // the mechanism imperative — and the Yeaft-specific knowledge
    // (`@<vpId>` syntax, which view it lives in) out of this generic
    // component — avoids a reverse dependency where the shared input
    // would need to know about Yeaft state. A leading space is added so
    // the boundary regex in parseMentions accepts the mention; trailing
    // space gives the user a clean place to keep typing.
    const appendMention = (vpId) => {
      if (!vpId || typeof vpId !== 'string') return;
      const current = inputText.value || '';
      const needsSpace = current.length > 0 && !/\s$/.test(current);
      const next = current + (needsSpace ? ' ' : '') + '@' + vpId + ' ';
      inputText.value = next;
      Vue.nextTick(() => {
        const ta = inputRef.value;
        if (!ta) return;
        ta.focus();
        // Caret to end so the user can keep typing after the mention.
        ta.setSelectionRange(next.length, next.length);
        // Re-run the autosize hook so the textarea grows if the appended
        // mention pushed past one line.
        autoResize();
      });
    };

    // Slash command 自动补全状态
    const showAutocomplete = Vue.ref(false);
    const selectedIndex = Vue.ref(0);

    // 获取可用的 slash commands（确保都有 / 前缀）
    // Custom-send contexts (Yeaft) pass their logical conversationId explicitly;
    // `store.currentConversation` can still point at the previous Chat pane until
    // session_ready migrates the placeholder. Prefer the prop; the resolver
    // bridges missing catalogues using only the current Agent's Yeaft snapshot.
    const availableCommands = Vue.computed(() => {
      const convId = props.conversationId || store.activeConversationId || store.currentConversation;
      const agentId = store.currentAgent;
      const dynamic = resolveDynamicSlashCommands(store, convId, agentId);
      const defaults = store.currentView === 'yeaft'
        ? YEAFT_DEFAULT_SLASH_COMMANDS
        : DEFAULT_SLASH_COMMANDS;
      const commands = mergeSlashCommands(defaults, dynamic);
      return commands.map(cmd => cmd.startsWith('/') ? cmd : '/' + cmd);
    });

    // Flat list of filtered items: { cmd, desc }[]
    const flatItems = Vue.computed(() => {
      const text = inputText.value.trim();
      if (!text.startsWith('/')) return [];
      const prefix = text.toLowerCase();
      return availableCommands.value
        .filter(cmd => cmd.toLowerCase().startsWith(prefix) && cmd.toLowerCase() !== prefix)
        .map(cmd => ({
          cmd,
          desc: getCommandDescription(cmd, store.slashCommandDescriptions)
        }));
    });

    // Grouped commands for rendering: [{ label, items: [{ cmd, desc, flatIndex }], isLast }]
    const groupedCommands = Vue.computed(() => buildGroupedCommands(flatItems.value, store.slashCommandDescriptions, availableCommands.value));

    // Keep filteredCommands as flat string array for keyboard nav compatibility
    const filteredCommands = Vue.computed(() => flatItems.value.map(item => item.cmd));

    const effectiveConversationId = Vue.computed(() => {
      return props.conversationId || store.activeConversationId || store.currentConversation || null;
    });

    const isCompacting = Vue.computed(() => {
      return store.compactStatus?.status === 'compacting'
        && store.compactStatus?.conversationId === effectiveConversationId.value;
    });

    const attachmentScope = () => JSON.stringify([
      authStore.userId, authStore.authGeneration, authStore.isAuthenticated,
      // Explicit logical drafts survive the placeholder -> real conversation migration.
      store.currentAgent, effectiveDraftKey.value,
    ]);
    const limitBytes = () => authStore.maxFileSize || 50 * 1024 * 1024;
    const attachmentLimit = Vue.computed(() => limitBytes() % 1048576 === 0
      ? `${limitBytes() / 1048576} MiB` : `${limitBytes()} B`);
    const attachmentQueue = useComposerAttachments({
      validate(files) {
        if (files.some(file => file.size > limitBytes())) throw new Error('chatInput.tooLarge');
      },
      scope: attachmentScope,
      batchRows: sessionUploadBatches,
      enabled: () => attachmentsAllowed.value && !props.disabled && !isCompacting.value && !sending.value,
      upload: (rows, signal) => uploadSessionAttachments(rows, authStore, signal),
    });
    const { attachments, uploading, filesReady, addFiles, retryAttachment, removeAttachment } = attachmentQueue;
    const hasValidFileId = hasAttachmentFileId;
    const activeRouteKey = Vue.computed(() => {
      if (!props.enableCanvasRefs) return '';
      if (props.canvasRouteKey !== undefined) return props.canvasRouteKey || '';
      return workbenchRouteKey(store.activeSessionRoute) || '';
    });
    // Only the native main composer shares the mounted Creation's catalogue.
    const librarySource = Vue.computed(() => {
      const route = store.activeSessionRoute;
      if (!ownsCanvasComposer || !props.sendFn || !props.conversationId
        || props.conversationId !== store.yeaftConversationId || route?.runtimeProvider !== 'yeaft'
        || store.btwMode || store.digitalPersonOpen || store.workCenterOpen || store.pluginCenterOpen
        || activeRouteKey.value !== workbenchRouteKey(route)) return null;
      return getCreationLibrary(activeRouteKey.value);
    });
    const librarySession = () => {
      const { sessionId, agentId } = store.activeSessionRoute || {};
      return sessionId && sessionsStore?.sessionById?.(sessionId, agentId);
    };
    const library = useCreationLibraryPicker({ source: librarySource, inputRef, inputText, inputElementId,
      disabled: () => props.disabled || isCompacting.value,
      scope: [attachmentScope, effectiveConversationId, () => props.hideVpMentions,
        () => librarySession()?.sceneId, () => librarySession()?.defaultVpId, () => librarySession()?.projectId],
    });
    const openLibrarySearch = () => {
      showAutocomplete.value = showExpertAutocomplete.value = showVpAutocomplete.value = false;
      library.openSearch();
    };
    const canvasRefs = Vue.computed(() => {
      const key = activeRouteKey.value;
      if (!key) return [];
      const refs = getCanvasContextRefs(key);
      // Editor excerpts do not become arguments to slash commands. Leave the
      // excerpts in the draft for the next message.
      return inputText.value.trimStart().startsWith('/') ? refs.filter(ref => !isCanvasSelectionRef(ref) && !ref.pairGuard && ref.kind !== 'annotated')
        : [...refs, ...library.refs.value];
    });
    const canvasSelectionNumbers = Vue.computed(() => new Map(
      canvasRefs.value.filter(isCanvasSelectionRef).map((ref, index) => [ref.id, index + 1]),
    ));
    const multiSelection = Vue.computed(() => canvasSelectionNumbers.value.size > 1);
    const canvasKindBadge = (kind) => {
      if (kind === 'image') return '🖼';
      if (kind === 'video') return '🎬';
      if (kind === 'version') return '⧉';
      if (kind === 'library') return '@';
      return '📄';
    };
    const canvasRefLocation = (ref) => {
      if (!ref) return '';
      if (ref.kind === 'video' && ref.timestampLabel) return `@ ${ref.timestampLabel}`;
      if (ref.lineStart != null && ref.lineEnd != null && ref.lineEnd !== ref.lineStart) {
        return `(L${ref.lineStart}-L${ref.lineEnd})`;
      }
      if (ref.lineStart != null) return `(L${ref.lineStart})`;
      return '';
    };
    const removeCanvasRef = (id) => {
      if (library.removeRefs([id])) return;
      const key = activeRouteKey.value;
      if (!key) return;
      removeCanvasContextRef(key, id);
    };
    const handleCanvasContextAdded = (event) => {
      if (!props.enableCanvasRefs || !activeRouteKey.value) return;
      if (event?.detail?.routeKey === activeRouteKey.value) {
        focusInput();
      }
    };
    Vue.onMounted(() => {
      if (typeof window !== 'undefined') {
        window.addEventListener('canvas-context-added', handleCanvasContextAdded);
      }
    });

    let sendGeneration = 0;
    Vue.watch(attachmentScope, () => { sendGeneration++; sending.value = false; }, { flush: 'sync' });
    Vue.onBeforeUnmount(() => {
      sendGeneration++;
      if (typeof window !== 'undefined') {
        window.removeEventListener('canvas-context-added', handleCanvasContextAdded);
      }
    });

    const connectionHint = Vue.computed(() => {
      if (store.networkOffline) return 'chat.connection.offlineDraft';
      if (store.connectionState === 'updating') return 'chat.connection.updating';
      if (store.connectionState === 'disconnected') return 'chat.connection.disconnectedDraft';
      if (store.connectionState === 'reconnecting') return 'chat.connection.resuming';
      if (store.connectionState !== 'connected' || !store.authenticated) return 'chat.connection.connecting';
      if (store.wsVerifying) return 'chat.connection.verifying';
      return '';
    });
    const visibleConnectionHint = Vue.computed(() => (
      connectionHint.value && store.connectionNoticeVisible !== false ? connectionHint.value : ''
    ));
    let reuploadAfterReconnect = false;
    Vue.watch(() => store.chatHistoryConnectionGeneration, () => {
      // Cancel pending dispatch before reusing local files in a new connection.
      sendGeneration++;
      sending.value = false;
      attachmentQueue.invalidateUploads();
      reuploadAfterReconnect = true;
    }, { flush: 'sync' });
    Vue.watch([connectionHint, () => store.chatHistoryConnectionGeneration, isCompacting, () => props.disabled], ([hint, , compacting, disabled]) => {
      if (hint || compacting || disabled || !reuploadAfterReconnect) return;
      reuploadAfterReconnect = false;
      void attachmentQueue.uploadRows(attachments.value);
    });
    const canSend = Vue.computed(() => {
      if (visibleConnectionHint.value || props.disabled || isCompacting.value) return false;
      if (sending.value) return false;
      const hasText = !!inputText.value.trim();
      const hasAttachments = attachments.value.length > 0;
      const hasCanvasRefs = canvasRefs.value.some(ref => !ref.automatic && ref.kind !== 'annotated');

      // Custom send mode (e.g. Yeaft page): simplified check — no conversation needed
      if (isCustomSend.value) {
        const notUploading = filesReady.value;
        return (hasText || hasAttachments || hasCanvasRefs) && notUploading;
      }

      const hasExperts = expertSelections.value.length > 0;
      // Can send if: (text OR attachments OR canvasRefs OR (experts with action — pure role needs text))
      const hasActionExpert = expertSelections.value.some(s => s.action);
      const hasContent = hasText || hasAttachments || hasCanvasRefs || (hasExperts && (hasText || hasActionExpert));
      const notUploading = filesReady.value;
      return hasContent && store.currentAgent && store.currentConversation && notUploading;
    });

    const { preferences: shortcutPreferences } = useUserShortcuts();
    const quickSends = Vue.computed(() => {
      if (!props.quickSendEnabled || store.btwMode) return [];
      const config = store.llmConfig?.[store.currentAgent];
      if (!config?.loaded || config.error) return [];
      const items = config.agentConfig?.quickSends || config.effectiveConfig?.quickSends || [];
      return Array.isArray(items) ? items.slice(0, 5) : [];
    });
    const canQuickSend = Vue.computed(() => canSend.value
      && store.agents?.some(agent => agent.id === store.currentAgent && agent.online));
    // Watch scalar sources, not a freshly allocated tuple. Routine snapshots
    // must not re-read full config. onopen alone is too early after reconnect:
    // wait for authentication and this socket's authoritative Agent inventory.
    Vue.watch([() => props.quickSendEnabled,
      () => store.currentAgent,
      () => store.connectionState === 'connected' && store.authenticated === true && store._hasHandledAgentList === true,
      () => store.agents?.find(agent => agent.id === store.currentAgent)?.online],
    ([enabled, agentId, ready, online]) => {
      if (enabled && agentId && ready && online) {
        store.sendWsMessage({ type: 'get_llm_config', agentId });
      }
    }, { immediate: true });
    const sendQuick = (preset) => {
      if (!canQuickSend.value || !quickSends.value.includes(preset) || preset.available === false) return;
      send({ model: preset.model, effort: preset.effort ?? null, maxOutputTokens: preset.maxOutputTokens ?? null });
    };

    const isMobileViewport = () => {
      if (typeof window === 'undefined') return false;
      try {
        return typeof window.matchMedia === 'function'
          ? window.matchMedia('(max-width: 768px)').matches
          : Number(window.innerWidth) <= 768;
      } catch (_) {
        return false;
      }
    };
    const exitMobileInput = () => {
      if (!isMobileViewport()) return;
      inputRef.value?.blur();
      const activeElement = globalThis.document?.activeElement;
      if (activeElement?.closest?.('[data-message-composer]')) activeElement.blur?.();
      inputFocused.value = false;
    };

    const autoResize = () => messageComposerRef.value?.autoResize?.();

    const resetTextareaSize = () => messageComposerRef.value?.resetTextareaSize?.();

    const handleInput = () => {
      autoResize();
      const text = inputText.value.trim();
      // Scene Sessions have no VP @ routing. Legacy Sessions keep bare @ for VPs;
      // their library remains available through the explicit, independent picker.
      if (library.updateMention(props.hideVpMentions && !text.startsWith('/'))) {
        showAutocomplete.value = showExpertAutocomplete.value = showVpAutocomplete.value = false;
        return;
      }
      // Slash command autocomplete
      if (text.startsWith('/') && !text.includes(' ')) {
        showAutocomplete.value = true;
        selectedIndex.value = 0;
        showExpertAutocomplete.value = false;
      } else {
        showAutocomplete.value = false;
      }
      // @ autocomplete: VP (task-334j) vs Expert — mutually exclusive.
      const rawText = inputText.value;
      const atIdx = rawText.lastIndexOf('@');
      if (atIdx !== -1 && !showAutocomplete.value) {
        const charBefore = atIdx > 0 ? rawText[atIdx - 1] : ' ';
        if (charBefore === ' ' || charBefore === '\n' || atIdx === 0) {
          if (isInYeaftGroupContext()) {
            showVpAutocomplete.value = !props.hideVpMentions;
            vpSelectedIndex.value = 0;
            showExpertAutocomplete.value = false;
          } else {
            showExpertAutocomplete.value = true;
            expertSelectedIndex.value = 0;
            showVpAutocomplete.value = false;
          }
        } else {
          showExpertAutocomplete.value = false;
          showVpAutocomplete.value = false;
        }
      } else if (atIdx === -1) {
        showExpertAutocomplete.value = false;
        showVpAutocomplete.value = false;
      }
    };

    const selectCommand = (cmd) => {
      inputText.value = cmd + ' ';
      showAutocomplete.value = false;
      Vue.nextTick(() => {
        inputRef.value?.focus();
      });
    };

    const onBlur = () => {
      inputFocused.value = false;
      if (library.view.libraryPopup.value?.mode === 'mention') library.close();
      // 延迟关闭以允许 mousedown 事件触发
      setTimeout(() => {
        showAutocomplete.value = false;
        showExpertAutocomplete.value = false;
        showVpAutocomplete.value = false;
      }, 150);
    };

    const send = async (quickSend = null) => {
      if (!canSend.value) return;
      if (connectionHint.value) {
        store.revealConnectionNotice?.();
        return;
      }
      // Vue's ordinary send event has no preset; never treat a DOM event as configuration.
      if (!quickSend || typeof quickSend.model !== 'string') quickSend = null;

      showAutocomplete.value = false;
      showExpertAutocomplete.value = false;
      showVpAutocomplete.value = false;

      const trimmed = inputText.value.trim();
      library.close();
      const snapshotRouteKey = activeRouteKey.value;
      const sentCanvasRefs = canvasRefs.value.slice();
      const snapshotRefIds = sentCanvasRefs.map(r => r.id);
      const guarded = sentCanvasRefs.filter(ref => ref.pairGuard);
      if (guarded.length) {
        const generation = ++sendGeneration;
        const originalQuote = props.quote;
        const originalFiles = attachments.value.slice();
        sending.value = true;
        let verified;
        try { verified = await Promise.all(guarded.map(ref => ref.pairGuard.verify())); }
        finally { if (generation === sendGeneration) sending.value = false; }
        if (generation !== sendGeneration || activeRouteKey.value !== snapshotRouteKey || !canSend.value || connectionHint.value
          || originalQuote !== props.quote || originalFiles.length !== attachments.value.length
          || originalFiles.some((item, i) => item !== attachments.value[i]) || inputText.value.trim() !== trimmed || canvasRefs.value.length !== snapshotRefIds.length
          || canvasRefs.value.some((ref, i) => ref.id !== snapshotRefIds[i])) return;
        if (guarded.some((ref, i) => !verified[i] || !ref.pairGuard.valid())) {
          removeCanvasContextRefsByIds(snapshotRouteKey, guarded.map(ref => ref.id));
          attachmentQueue.error.value = 'pairAI.sendBlocked';
          return;
        }
        // No await between this check, serialization, and the native send.
        // If the Session is changing configuration, keep both text and chip.
        const { agentId, sessionId } = store.activeSessionRoute || {};
        if (!store.canDispatchSessionNow(agentId, sessionId)) {
          attachmentQueue.error.value = 'pairAI.waitForConfig';
          return;
        }
        if (attachmentQueue.error.value === 'pairAI.waitForConfig') attachmentQueue.error.value = '';
      }
      const canvasPrefix = sentCanvasRefs.length > 0 ? formatCanvasContextPrefix(sentCanvasRefs) : '';
      const outgoingText = canvasPrefix
        ? (trimmed ? `${canvasPrefix}\n\n${trimmed}` : canvasPrefix)
        : trimmed;

      // Custom send mode: delegate to provided function
      if (props.sendFn) {
        const attachmentInfos = attachments.value
          .filter(hasValidFileId)
          .map(a => ({
            fileId: a.fileId,
            name: a.name,
            preview: a.preview,
            isImage: a.file?.type?.startsWith('image/') || false,
            mimeType: a.file?.type || ''
          }));

        const attachmentPayload = attachmentInfos.length > 0 ? attachmentInfos : undefined;
        const sentRows = attachments.value.slice();
        const sentQuote = props.quote;
        const before = inputText.value;
        const identity = attachmentScope();
        const g = ++sendGeneration;
        const accept = accepted => {
          if (accepted === false) return;
          library.removeRefs(snapshotRefIds);
          if (snapshotRouteKey && snapshotRefIds.length > 0) {
            removeCanvasContextRefsByIds(snapshotRouteKey, snapshotRefIds);
          }
          if (g !== sendGeneration || identity !== attachmentScope()) return;
          // Sent previews belong to the message projection, not the composer.
          attachmentQueue.release(sentRows);
          if (sentQuote && props.quote === sentQuote) emit('quote-consumed');
          if (inputText.value === before) {
            inputText.value = '';
            if (effectiveDraftKey.value) delete store.inputDrafts[effectiveDraftKey.value];
            resetTextareaSize();
          }
          exitMobileInput();
        };
        sending.value = true;
        try {
          const accepted = quickSend
            ? props.sendFn(outgoingText, attachmentPayload, sentQuote, quickSend)
            : sentQuote ? props.sendFn(outgoingText, attachmentPayload, sentQuote) : props.sendFn(outgoingText, attachmentPayload);
          if (accepted && typeof accepted.then === 'function') {
            Promise.resolve(accepted).then(accept).catch(error => console.error('Send failed:', error))
              .finally(() => { if (g === sendGeneration) sending.value = false; });
          } else {
            accept(accepted);
            sending.value = false;
          }
        } catch (error) {
          sending.value = false;
          console.error('Send failed:', error);
        }
        return;
      }

      // Intercept /btw — enter btw mode (with or without initial question)
      if (trimmed === '/btw' || trimmed.startsWith('/btw ')) {
        const question = trimmed.substring(4).trim();
        store.enterBtwMode();
        if (question && store.sendBtwQuestion(question) === false) {
          store.closeBtw();
          return;
        }
        inputText.value = '';
        if (effectiveDraftKey.value) delete store.inputDrafts[effectiveDraftKey.value];
        resetTextareaSize();
        exitMobileInput();
        return;
      }

      // In btw mode, all sends go through btw channel
      if (store.btwMode) {
        if (store.sendBtwQuestion(outgoingText) === false) return;
        if (snapshotRouteKey && snapshotRefIds.length > 0) {
          removeCanvasContextRefsByIds(snapshotRouteKey, snapshotRefIds);
        }
        inputText.value = '';
        if (effectiveDraftKey.value) delete store.inputDrafts[effectiveDraftKey.value];
        resetTextareaSize();
        exitMobileInput();
        return;
      }

      // Build the CLI attachment payload before handing it to the store.
      const attachmentInfos = attachments.value
        .filter(hasValidFileId)
        .map(a => ({
          fileId: a.fileId,
          name: a.name,
          preview: a.preview,
          isImage: a.file?.type?.startsWith('image/') || false,
          mimeType: a.file?.type || ''
        }));

      const currentExpertSelections = [...expertSelections.value];
      if (store.sendMessage(outgoingText, attachmentInfos, { expertSelections: currentExpertSelections }) === false) return;

      if (snapshotRouteKey && snapshotRefIds.length > 0) {
        removeCanvasContextRefsByIds(snapshotRouteKey, snapshotRefIds);
      }
      attachmentQueue.release();
      inputText.value = '';
      store.expertSelections = [];
      if (effectiveDraftKey.value) delete store.inputDrafts[effectiveDraftKey.value];

      resetTextareaSize();
      exitMobileInput();
    };

    const handleKeydown = (e) => {
      // IME owns every key while composing. Safari can report isComposing=false
      // for the confirmation keydown but keeps the standard process keyCode.
      if (e.isComposing || e.keyCode === 229) return;
      if (library.view.handleLibraryKeydown(e)) return;
      if (!e.defaultPrevented && props.quickSendEnabled) {
        const slot = [1, 2, 3, 4, 5].find(number => matchShortcut(e, shortcutPreferences.value.bindings[`quickSend${number}`]));
        const preset = slot ? quickSends.value[slot - 1] : null;
        // An unconfigured or currently unavailable quick-send shortcut is inert:
        // do not consume Alt+1..5 unless this keypress can actually send.
        if (!e.repeat && preset && preset.available !== false && canQuickSend.value) {
          e.preventDefault();
          e.stopPropagation();
          sendQuick(preset);
          return;
        }
      }

      // Esc exits btw mode
      if (e.key === 'Escape' && store.btwMode) {
        e.preventDefault();
        store.closeBtw();
        return;
      }
      // ★ task-334j: VP autocomplete keyboard nav (before expert, same contract)
      if (!props.hideVpMentions && showVpAutocomplete.value) {
        const vpList = filteredVpMentions.value;
        if (vpList.length > 0) {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            vpSelectedIndex.value = (vpSelectedIndex.value + 1) % vpList.length;
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            vpSelectedIndex.value = (vpSelectedIndex.value - 1 + vpList.length) % vpList.length;
            return;
          }
          if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
            e.preventDefault();
            selectVpMention(vpList[vpSelectedIndex.value]);
            return;
          }
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          showVpAutocomplete.value = false;
          return;
        }
      }
      // @ Expert autocomplete keyboard nav
      if (showExpertAutocomplete.value && expertAutocompleteFiltered.value.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          expertSelectedIndex.value = (expertSelectedIndex.value + 1) % expertAutocompleteFiltered.value.length;
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          expertSelectedIndex.value = (expertSelectedIndex.value - 1 + expertAutocompleteFiltered.value.length) % expertAutocompleteFiltered.value.length;
          return;
        }
        if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
          e.preventDefault();
          selectExpertItem(expertAutocompleteFiltered.value[expertSelectedIndex.value]);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          showExpertAutocomplete.value = false;
          return;
        }
      }
      // Slash command autocomplete keyboard nav
      if (showAutocomplete.value && filteredCommands.value.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          selectedIndex.value = (selectedIndex.value + 1) % filteredCommands.value.length;
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          selectedIndex.value = (selectedIndex.value - 1 + filteredCommands.value.length) % filteredCommands.value.length;
          return;
        }
        if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
          e.preventDefault();
          selectCommand(filteredCommands.value[selectedIndex.value]);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          showAutocomplete.value = false;
          return;
        }
      }

    };

    const cancelExecution = () => {
      if (props.cancelFn) {
        props.cancelFn();
      } else {
        store.cancelExecution();
      }
    };

    const replaceDraft = (text) => {
      inputText.value = typeof text === 'string' ? text : '';
      Vue.nextTick(() => {
        autoResize();
        inputRef.value?.focus();
        const length = inputText.value.length;
        inputRef.value?.setSelectionRange(length, length);
      });
    };

    const focusInput = () => Vue.nextTick(() => inputRef.value?.focus());

    return {
      store,
      inputText,
      inputFocused,
      inputRef,
      messageComposerRef,
      inputAreaRef,
      attachmentLimit, attachmentError: attachmentQueue.error,
      attachments,
      uploading,
      sending,
      SESSION_FILE_ACCEPT,
      canSend,
      connectionHint,
      visibleConnectionHint,
      quickSends,
      canQuickSend,
      shortcutPreferences,
      sendQuick,
      isCompacting,
      isStopVisible,
      effectivePlaceholderKey,
      attachmentsAllowed,
      showAutocomplete,
      selectedIndex,
      filteredCommands,
      flatItems,
      groupedCommands,
      autocompleteRef,
      // Props passed through for template access
      sendFn: Vue.toRef(props, 'sendFn'),
      // Expert panel
      expertSelections,
      showExpertAutocomplete,
      expertSelectedIndex,
      expertAutocompleteFiltered,
      expertAutocompleteRef,
      selectExpertItem,
      removeExpertSelection,
      getExpertLabel,
      todoStatusSymbol,
      // Methods
      autoResize,
      handleInput,
      selectCommand,
      onBlur,
      addFiles,
      retryAttachment,
      removeAttachment,
      send,
      handleKeydown,
      cancelExecution,
      // task-334j: VP autocomplete + reply-to
      vpStore,
      inputElementId,
      showVpAutocomplete,
      vpMentionPopupOpen,
      vpMentionPopupId,
      vpMentionActiveOptionId,
      vpSelectedIndex,
      vpMentionQuery,
      mentionVpCandidates,
      selectVpMention,
      // feat-vp-list-ui-polish: imperative API for parents (YeaftPage)
      // to append an `@<vpId> ` token to the draft. Exposed via the
      // setup return so it shows up on the template ref.
      appendMention,
      replaceDraft,
      focusInput,
      // Canvas Context Reference Chips
      canvasRefs,
      canvasSelectionNumbers,
      multiSelection,
      canvasKindBadge,
      canvasRefLocation,
      removeCanvasRef,
      librarySource,
      openLibrarySearch,
      ...library.view,
    };
  }
};
