import ScheduledTaskSettings from './ScheduledTaskSettings.js';
import FolderPickerDialog from './FolderPickerDialog.js';
import folderPickerMixin from './mixins/folder-picker-mixin.js';
/**
 * SessionSettingsModal — unified left-nav / right-pane settings dialog.
 *
 * Replaces the previous standalone SessionMemberEditor. Sections:
 *   - Session        (rename + working directory + announcement + delete)
 *   - Members        (roster checkboxes + ★ default-VP picker)
 *
 * Per the design lock: NOT tabs. Always-visible left nav with a single
 * pane on the right, Mac-System-Settings style. Active nav item uses
 * `var(--accent-blue)` so it's visually distinct from hover (lesson
 * from PR #690 review where hover/active were indistinguishable).
 *
 * All mutations route through the existing `chat.sessionCrudRequest()`
 * action, which has its own pending/timeout handling. Errors surface
 * inline per section.
 *
 * Mount contract: parent passes `group-id` and `initial-section`
 * ('session' | 'members', with legacy announcement/rename/danger
 * aliases mapped to 'session'); listens for
 * `close`. Parent owns visibility and re-mounts when the active group
 * changes (the modal re-derives state from the store on each render).
 */

import {
  clearOverlayPointerGesture,
  shouldDismissFromOverlayClick,
  trackOverlayPointerDown,
  trackOverlayPointerUp,
} from '../utils/overlay-dismiss.js';
import { buildVpDomainSections, isLegacyVp, selectVpCatalog } from '../utils/vp-domains.js';

const SESSION_SETTINGS_SECTION = 'session';
const LEGACY_SESSION_SETTINGS_SECTIONS = new Set(['announcement', 'rename', 'danger']);

function normalizeSettingsSection(section) {
  if (section === 'task' || section === 'members' || section === SESSION_SETTINGS_SECTION) return section;
  if (LEGACY_SESSION_SETTINGS_SECTIONS.has(section)) return SESSION_SETTINGS_SECTION;
  return SESSION_SETTINGS_SECTION;
}

export default {
  name: 'SessionSettingsModal',
  components: { FolderPickerDialog, ScheduledTaskSettings },
  mixins: [folderPickerMixin],
  emits: ['close', 'open-vp-library'],
  provide() { return { cosmosSettingsPlanet: Vue.computed(() => this.planetTheme) }; },
  props: {
    groupId: { type: String, required: true },
    agentId: { type: String, default: null },
    planetTheme: { type: String, default: null },
    initialSection: {
      type: String,
      default: SESSION_SETTINGS_SECTION,
      validator: v => [SESSION_SETTINGS_SECTION, 'task', 'announcement', 'members', 'rename', 'danger'].includes(v),
    },
    initialEditVpId: { type: String, default: '' },
  },
  data() {
    return {
      taskBusy: false,
      section: this.initialEditVpId ? 'members' : normalizeSettingsSection(this.initialSection),
      // Announcement editor draft (lazy-init from store on first edit).
      announcementDraft: '',
      announcementBusy: false,
      announcementError: '',
      // Rename draft.
      renameDraft: '',
      renameBusy: false,
      renameError: '',
      // Project directory draft.
      workDirDraft: '',
      workDirBusy: false,
      workDirError: '',
      // Members busy flag — gates concurrent toggles.
      membersBusy: false,
      membersError: '',
      highlightedVpId: this.initialEditVpId || '',
      showLegacyVps: false,
      vpSnapshotTimer: null,
      // Delete confirm flag.
      deleteConfirmText: '',
      deleteBusy: false,
      deleteError: '',
    };
  },
  computed: {
    folderPickerAgentId() { return this.targetAgentId; },
    defaultWorkDir() {
      return this.chat?.agents?.find(agent => agent.id === this.targetAgentId)?.workDir || '';
    },
    chat() {
      try { return window.Pinia?.useChatStore?.() || null; } catch (_) { return null; }
    },
    vpStore() {
      try { return window.Pinia?.useVpStore?.() || null; } catch (_) { return null; }
    },
    sessionsStore() {
      try { return window.Pinia?.useSessionsStore?.() || null; } catch (_) { return null; }
    },
    group() {
      const gs = this.sessionsStore;
      const agentId = this.agentId || this.chat?.currentAgent || null;
      return gs && typeof gs.sessionById === 'function' ? gs.sessionById(this.groupId, agentId) : null;
    },
    targetAgentId() {
      return this.agentId || this.group?.agentId || this.chat?.currentAgent || null;
    },
    groupDisplayName() {
      const g = this.group;
      if (!g) return '';
      if (g.id === 'grp_default' && (g.name === 'Default' || !g.name)) {
        return this.$t('yeaft.session.defaultName') || g.name || g.id;
      }
      return g.name || g.id;
    },
    announcement() {
      return this.group && typeof this.group.announcement === 'string' ? this.group.announcement : '';
    },
    workDir() {
      return this.group && typeof this.group.workDir === 'string' ? this.group.workDir : '';
    },
    roster() {
      return this.group && Array.isArray(this.group.roster) ? this.group.roster : [];
    },
    defaultVpId() {
      return this.group ? (this.group.defaultVpId || null) : null;
    },
    vpSnapshot() {
      const store = this.vpStore;
      return store?.snapshotForAgent ? store.snapshotForAgent(this.targetAgentId) : store;
    },
    vpLibraryReady() {
      const s = this.vpSnapshot;
      return !!(s && s.snapshotStatus === 'ready'
        && s.snapshotAgentId === this.targetAgentId
        && s.lastVpSnapshotAgentId === this.targetAgentId);
    },
    vpList() {
      if (!this.vpLibraryReady) return [];
      return this.vpStore?.vpListForAgent?.(this.targetAgentId) || this.vpStore?.vpList || [];
    },
    vpDomainSections() {
      return buildVpDomainSections(selectVpCatalog(this.vpList, {
        includeIds: [...this.roster, this.highlightedVpId].filter(Boolean), showLegacy: this.showLegacyVps,
      }));
    },
    hasLegacyVps() { return this.vpList.some(isLegacyVp); },
    hasLegacyMembers() {
      return this.roster.some(vpId => isLegacyVp({ vpId })
        || this.vpList.some(vp => vp.vpId === vpId && isLegacyVp(vp)));
    },
    vpLibraryError() {
      const s = this.vpSnapshot;
      return s?.snapshotStatus === 'error' && s.snapshotAgentId === this.targetAgentId;
    },
    vpLibraryEmpty() {
      const s = this.vpSnapshot;
      if (!s || !this.vpLibraryReady) return false;
      if (s.emptyLibrary === true) return true;
      return !!(s.lastSnapshotAt && s.lastSnapshotAt > 0 && (s.vpOrder?.length || 0) === 0);
    },
    deleteConfirmReady() {
      return this.deleteConfirmText.trim() === this.groupDisplayName;
    },
    showCompatibility() {
      return !!(this.group && (this.group.task || !this.group.sceneId));
    },
    sections() {
      return [
        ...(this.group?.task ? [{ id: 'task', label: this.$t('scheduledTasks.task') }] : []),
        { id: SESSION_SETTINGS_SECTION, label: this.$t('yeaft.session.settings.nav.session') },
        ...(this.showCompatibility ? [{
          id: 'members',
          label: this.$t(this.group.task ? 'yeaft.session.settings.nav.members' : 'yeaft.session.settings.nav.compatibility'),
        }] : []),
      ];
    },
  },
  watch: {
    showCompatibility(visible) {
      if (!visible && this.group && this.section === 'members') this.section = SESSION_SETTINGS_SECTION;
      if (visible && this.section === 'members') this.subscribeVps();
    },
    section(next) {
      // Seed the relevant draft when entering a section so the user sees
      // the current value rather than a stale or empty input.
      if (next === SESSION_SETTINGS_SECTION) {
        this.announcementDraft = this.announcement;
        this.renameDraft = this.groupDisplayName;
        this.workDirDraft = this.workDir;
      }
      if (next === 'members') this.subscribeVps();
      // Clear unrelated errors so they don't haunt other sections.
      this.announcementError = '';
      this.renameError = '';
      this.workDirError = '';
      this.membersError = '';
      this.deleteError = '';
      this.deleteConfirmText = '';
    },
    targetAgentId() {
      this.showLegacyVps = false;
      this.subscribeVps();
      this.announcementDraft = this.announcement;
      this.renameDraft = this.groupDisplayName;
      this.workDirDraft = this.workDir;
    },
    initialEditVpId(next) {
      this.highlightedVpId = next || '';
      if (next) this.section = 'members';
    },
    initialSection(next) {
      if (!this.initialEditVpId) this.section = normalizeSettingsSection(next);
    },
    groupId() {
      // Reset state when parent re-targets a different group while
      // open. Note: don't rely on the section() watcher to reseed
      // drafts — it doesn't fire when section is already equal to
      // initialSection. Seed directly here so the user never sees a
      // momentary empty input.
      this.section = this.initialEditVpId ? 'members' : normalizeSettingsSection(this.initialSection);
      this.highlightedVpId = this.initialEditVpId || '';
      this.announcementDraft = this.announcement;
      this.renameDraft = this.groupDisplayName;
      this.workDirDraft = this.workDir;
      this.deleteConfirmText = '';
      this.announcementError = '';
      this.renameError = '';
      this.workDirError = '';
      this.membersError = '';
      this.deleteError = '';
    },
    // I3: auto-close when the group disappears (deleted from another
    // tab, archived by agent, etc.) so the user isn't stuck on a stale
    // shell with a blank title and disabled buttons.
    group(next, prev) {
      if (prev && !next && !this.deleteBusy) {
        this.requestClose();
      }
    },
  },
  mounted() {
    window.addEventListener('keydown', this.onEsc);
    this.subscribeVps();
    // Seed initial draft for whatever the entry section is.
    if (this.section === SESSION_SETTINGS_SECTION) {
      this.announcementDraft = this.announcement;
      this.renameDraft = this.groupDisplayName;
      this.workDirDraft = this.workDir;
    }
  },
  beforeUnmount() {
    window.removeEventListener('keydown', this.onEsc);
    if (this.vpSnapshotTimer) clearTimeout(this.vpSnapshotTimer);
  },
  methods: {
    subscribeVps({ force = false } = {}) {
      if (!this.showCompatibility) return;
      if (this.vpSnapshotTimer) clearTimeout(this.vpSnapshotTimer);
      this.vpSnapshotTimer = null;
      if (!force && this.vpLibraryReady) return;
      const target = this.targetAgentId;
      const vp = this.vpStore;
      if (!target || !vp) return;
      const requestId = `vp_snapshot_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      vp.beginSnapshot?.(target, requestId, { target: true });
      if (!this.chat?.sendWsMessage
        || this.chat.sendWsMessage({ type: 'yeaft_vp_subscribe', agentId: target, requestId }) === false) {
        vp.failSnapshot?.(target, requestId, 'WebSocket is not connected.');
        return;
      }
      this.vpSnapshotTimer = setTimeout(() => {
        this.vpSnapshotTimer = null;
        const scope = vp.snapshotForAgent?.(target);
        if (scope?.snapshotStatus === 'loading' && scope.snapshotRequestId === requestId) {
          vp.failSnapshot?.(target, requestId, 'VP library request timed out.');
        }
      }, 10_000);
    },
    folderPickerInitialDir() { return this.workDirDraft || this.workDir || this.defaultWorkDir; },
    folderPickerSetWorkDir(path) { this.workDirDraft = path; },
    trackOverlayPointerDown,
    trackOverlayPointerUp,
    clearOverlayPointerGesture,

    onEsc(e) {
      if (e.defaultPrevented || e.key !== 'Escape' || this.folderPickerOpen) return;
      // Don't close mid-busy operation.
      if (this.taskBusy || this.announcementBusy || this.renameBusy || this.workDirBusy || this.membersBusy || this.deleteBusy) return;
      this.requestClose();
    },
    onOverlayClick(event) {
      if (!shouldDismissFromOverlayClick(event)) return;
      if (this.taskBusy || this.announcementBusy || this.renameBusy || this.workDirBusy || this.membersBusy || this.deleteBusy) return;
      this.requestClose();
    },
    requestClose() { this.$emit('close'); },
    selectSection(id) {
      if (id !== this.section) this.section = id;
    },
    // ── Announcement ───────────────────────────────────────
    async saveAnnouncement() {
      if (this.announcementBusy || !this.chat) return;
      this.announcementBusy = true;
      this.announcementError = '';
      try {
        const res = await this.chat.sessionCrudRequest('update', {
          sessionId: this.groupId,
          patch: { announcement: this.announcementDraft },
        }, { agentId: this.targetAgentId });
        if (!res || !res.ok) {
          const code = (res && res.error && res.error.code) || 'unknown';
          const message = (res && res.error && res.error.message) || code;
          this.announcementError = this.$t('yeaft.session.announcement.saveFailed', { error: message });
        }
      } finally {
        this.announcementBusy = false;
      }
    },
    // ── Rename ─────────────────────────────────────────────
    async saveRename() {
      const next = (this.renameDraft || '').trim();
      if (!next || this.renameBusy || !this.chat) return;
      this.renameBusy = true;
      this.renameError = '';
      try {
        const res = await this.chat.sessionCrudRequest('rename', {
          sessionId: this.groupId,
          name: next,
        }, { agentId: this.targetAgentId });
        if (!res || !res.ok) {
          const code = (res && res.error && res.error.code) || 'unknown';
          const message = (res && res.error && res.error.message) || code;
          this.renameError = this.$t('yeaft.session.error.unknown', { message });
        }
      } finally {
        this.renameBusy = false;
      }
    },
    // ── Project directory ──────────────────────────────────
    async saveWorkDir() {
      if (this.workDirBusy || !this.chat) return;
      const next = (this.workDirDraft || '').trim();
      this.workDirBusy = true;
      this.workDirError = '';
      try {
        const res = await this.chat.sessionCrudRequest('update', {
          sessionId: this.groupId,
          patch: { workDir: next },
        }, { agentId: this.targetAgentId });
        if (!res || !res.ok) {
          const code = (res && res.error && res.error.code) || 'unknown';
          const message = (res && res.error && res.error.message) || code;
          this.workDirError = this.$t('yeaft.session.settings.workDir.saveFailed', { error: message });
        } else if (typeof res.session?.workDir === 'string') {
          // The Agent normalizes relative paths; reflect the persisted value so
          // the Save button returns to its clean state immediately.
          this.workDirDraft = res.session.workDir;
        }
      } finally {
        this.workDirBusy = false;
      }
    },
    // ── Members ────────────────────────────────────────────
    isMember(vpId) { return this.roster.includes(vpId); },
    vpLabelFor(vpId) {
      const fn = this.vpStore?.vpLabel;
      return this.vpLibraryReady && typeof fn === 'function' ? fn(vpId, this.targetAgentId) : vpId;
    },
    vpDescriptionFor(vpId) {
      const fn = this.vpStore?.vpDescription;
      return this.vpLibraryReady && typeof fn === 'function' ? fn(vpId, this.targetAgentId) : '';
    },
    vpTextColorFor(vpId) {
      const fn = this.vpStore?.vpTextColor;
      return typeof fn === 'function' ? fn(vpId) : 'var(--vp-avatar-rat-fg)';
    },
    async toggleMember(vpId, checked) {
      if (this.membersBusy || !this.chat) return;
      this.membersBusy = true;
      this.membersError = '';
      try {
        const op = checked ? 'add_member' : 'remove_member';
        const res = await this.chat.sessionCrudRequest(op, { sessionId: this.groupId, vpId }, { agentId: this.targetAgentId });
        if (!res || !res.ok) {
          const code = (res && res.error && res.error.code) || 'unknown';
          const message = (res && res.error && res.error.message) || code;
          this.membersError = this.$t('yeaft.session.members.actionFailed', { error: message });
        } else if (op === 'add_member' && !this.defaultVpId) {
          // First-add convenience: promote to default automatically.
          // Surface failures inline like the primary toggle — silent
          // retries hide bugs in the agent's roster mutator.
          const defRes = await this.chat.sessionCrudRequest('set_default_vp', {
            sessionId: this.groupId, vpId,
          }, { agentId: this.targetAgentId });
          if (defRes && !defRes.ok) {
            const code2 = (defRes.error && defRes.error.code) || 'unknown';
            const message2 = (defRes.error && defRes.error.message) || code2;
            this.membersError = this.$t('yeaft.session.members.actionFailed', { error: message2 });
          }
        }
      } finally {
        this.membersBusy = false;
      }
    },
    async setDefault(vpId) {
      if (this.membersBusy || !this.chat || this.defaultVpId === vpId) return;
      this.membersBusy = true;
      this.membersError = '';
      try {
        const res = await this.chat.sessionCrudRequest('set_default_vp', {
          sessionId: this.groupId, vpId,
        }, { agentId: this.targetAgentId });
        if (!res || !res.ok) {
          const code = (res && res.error && res.error.code) || 'unknown';
          const message = (res && res.error && res.error.message) || code;
          this.membersError = this.$t('yeaft.session.members.actionFailed', { error: message });
        }
      } finally {
        this.membersBusy = false;
      }
    },
    // ── Delete session ──────────────────────────────────────
    async confirmDelete() {
      if (!this.deleteConfirmReady || this.deleteBusy || !this.chat) return;
      this.deleteBusy = true;
      this.deleteError = '';
      try {
        const res = await this.chat.sessionCrudRequest('delete', { sessionId: this.groupId }, { agentId: this.targetAgentId });
        if (!res || !res.ok) {
          const code = (res && res.error && res.error.code) || 'unknown';
          const message = (res && res.error && res.error.message) || code;
          this.deleteError = this.$t('yeaft.session.error.unknown', { message });
          return;
        }
        // Success — close so the parent re-renders against the new
        // active group (the store rotates on delete).
        this.requestClose();
      } finally {
        this.deleteBusy = false;
      }
    },
  },
  template: `
    <Teleport to="body">
    <div
      class="group-settings-overlay"
      :class="{ 'task-settings-overlay': !!group?.task, 'cosmos-settings-surface': planetTheme }"
      :data-planet-theme="planetTheme"
      @pointerdown="trackOverlayPointerDown"
      @pointerup="trackOverlayPointerUp"
      @pointercancel="clearOverlayPointerGesture"
      @click="onOverlayClick"
      role="dialog"
      aria-modal="true"
      :aria-label="$t('yeaft.session.settings.title', { name: groupDisplayName })"
    >
      <div class="group-settings-modal" :class="{ 'task-settings-modal': !!group?.task, 'task-settings-active': section === 'task' && !!group?.task }">
        <header class="group-settings-header">
          <div v-if="group?.task" class="task-settings-heading">
            <p class="scheduled-task-help">{{ $t('scheduledTasks.configuration') }}</p>
            <h2>{{ groupDisplayName }}</h2>
          </div>
          <span v-else class="group-settings-title">
            {{ $t('yeaft.session.settings.title', { name: groupDisplayName }) }}
          </span>
          <button
            class="group-settings-close"
            type="button"
            @click="requestClose"
            :disabled="taskBusy || announcementBusy || renameBusy || workDirBusy || membersBusy || deleteBusy"
            :aria-label="$t('yeaft.session.settings.close')"
          ><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="m6 6 12 12M18 6 6 18"/></svg></button>
        </header>

        <div class="group-settings-body">
          <!-- Left nav -->
          <nav :class="group?.task ? 'session-tab-bar task-settings-nav' : 'group-settings-nav'" role="tablist" :aria-orientation="group?.task ? 'horizontal' : 'vertical'">
            <button
              v-for="s in sections"
              :key="s.id"
              type="button"
              :class="group?.task ? ['session-tab', { active: section === s.id }] : ['group-settings-nav-item', { 'is-active': section === s.id }]"
              role="tab"
              :aria-selected="section === s.id"
              :aria-controls="'session-settings-pane-' + s.id"
              :id="'session-settings-tab-' + s.id"
              :disabled="taskBusy"
              @click="selectSection(s.id)"
            >{{ s.label }}</button>
          </nav>

          <!-- Right pane -->
          <section class="group-settings-pane" role="tabpanel" :id="'session-settings-pane-' + section" :aria-labelledby="'session-settings-tab-' + section">
            <ScheduledTaskSettings v-if="section === 'task' && group?.task" :key="targetAgentId + ':' + groupId" :task="group.task" :agent-id="targetAgentId" :session-id="groupId" @busy="taskBusy = $event" />
            <!-- Session management -->
            <div v-if="section === 'session'" class="group-settings-section group-settings-section-session">
              <section class="group-settings-card">
                <h3 class="group-settings-heading">{{ $t('yeaft.session.settings.rename.heading') }}</h3>
                <label class="group-settings-field-label">{{ $t('yeaft.session.settings.rename.label') }}</label>
                <input
                  type="text"
                  class="group-settings-input"
                  v-model="renameDraft"
                  :disabled="renameBusy"
                  @keydown.enter="saveRename"
                />
                <p v-if="renameError" class="group-settings-error" role="alert">{{ renameError }}</p>
                <div class="group-settings-actions">
                  <button
                    type="button"
                    class="group-settings-primary"
                    :disabled="renameBusy || !renameDraft.trim() || renameDraft.trim() === groupDisplayName"
                    @click="saveRename"
                  >{{ renameBusy ? $t('yeaft.session.settings.rename.saving') : $t('yeaft.session.settings.rename.save') }}</button>
                </div>
              </section>

              <section class="group-settings-card">
                <h3 class="group-settings-heading">{{ $t('yeaft.session.settings.workDir.heading') }}</h3>
                <p class="group-settings-help">{{ $t('yeaft.session.settings.workDir.help') }}</p>
                <label class="group-settings-field-label" for="session-settings-workdir">{{ $t('yeaft.session.settings.workDir.label') }}</label>
                <input
                  id="session-settings-workdir"
                  type="text"
                  class="group-settings-input"
                  v-model="workDirDraft"
                  :placeholder="$t('yeaft.session.settings.workDir.placeholder')"
                  :disabled="workDirBusy"
                  @keydown.enter="saveWorkDir"
                />
                <p v-if="workDirError" class="group-settings-error" role="alert">{{ workDirError }}</p>
                <div class="group-settings-actions">
                  <button class="btn-secondary" type="button" @click="openFolderPicker" :disabled="workDirBusy || !folderPickerAgentId">{{ $t('modal.newConv.browse') }}</button>
                  <button
                    type="button"
                    class="group-settings-primary"
                    :disabled="workDirBusy || workDirDraft.trim() === workDir"
                    @click="saveWorkDir"
                  >{{ workDirBusy ? $t('yeaft.session.settings.workDir.saving') : $t('yeaft.session.settings.workDir.save') }}</button>
                </div>
              </section>

              <section class="group-settings-card">
                <h3 class="group-settings-heading">{{ $t('yeaft.session.settings.announcement.heading') }}</h3>
                <textarea
                  class="group-settings-textarea"
                  v-model="announcementDraft"
                  :placeholder="$t('yeaft.session.announcement.placeholder')"
                  :disabled="announcementBusy"
                  rows="8"
                ></textarea>
                <p v-if="announcementError" class="group-settings-error" role="alert">{{ announcementError }}</p>
                <div class="group-settings-actions">
                  <button
                    type="button"
                    class="group-settings-primary"
                    :disabled="announcementBusy || announcementDraft === announcement"
                    @click="saveAnnouncement"
                  >{{ announcementBusy ? $t('yeaft.session.announcement.saving') : $t('common.save') }}</button>
                </div>
              </section>

              <section class="group-settings-card group-settings-section-delete">
                <h3 class="group-settings-heading">{{ $t('yeaft.session.settings.danger.heading') }}</h3>
                <p class="group-settings-help">{{ $t('yeaft.session.settings.danger.deleteHelp') }}</p>
                <label class="group-settings-field-label">
                  {{ $t('yeaft.session.deleteConfirm', { name: groupDisplayName }) }}
                </label>
                <input
                  type="text"
                  class="group-settings-input"
                  v-model="deleteConfirmText"
                  :placeholder="groupDisplayName"
                  :disabled="deleteBusy"
                />
                <p v-if="deleteError" class="group-settings-error" role="alert">{{ deleteError }}</p>
                <div class="group-settings-actions">
                  <button
                    type="button"
                    class="group-settings-delete-btn"
                    :disabled="!deleteConfirmReady || deleteBusy"
                    @click="confirmDelete"
                  >{{ deleteBusy ? $t('yeaft.session.deletingEllipsis') : $t('yeaft.session.settings.danger.deleteBtn') }}</button>
                </div>
              </section>
            </div>

            <!-- Members -->
            <div v-else-if="section === 'members' && showCompatibility" class="group-settings-section">
              <div class="group-settings-section-header">
                <h3 class="group-settings-heading" id="session-settings-members-heading">{{ $t('yeaft.session.settings.members.heading') }}</h3>
                <button
                  type="button"
                  class="group-settings-link-btn"
                  :title="$t('yeaft.session.members.openLibraryHint')"
                  @click="$emit('open-vp-library')"
                >{{ $t('yeaft.session.members.openLibrary') }}</button>
              </div>
              <p class="group-settings-help">{{ $t('yeaft.session.members.defaultHint') }}</p>
              <p v-if="hasLegacyMembers" class="vp-catalog-help">{{ $t('yeaft.vp.catalog.legacyMembers') }}</p>
              <div v-if="vpLibraryError" class="group-settings-empty" role="alert">
                <span>{{ $t('yeaft.session.create.rosterError') }}</span>
                <button type="button" class="btn-secondary" @click="subscribeVps({ force: true })">{{ $t('yeaft.session.create.rosterRetry') }}</button>
              </div>
              <div v-else-if="!vpLibraryReady" class="group-settings-empty">
                {{ $t('yeaft.session.members.loading') }}
              </div>
              <div v-else-if="vpList.length === 0 && roster.length === 0 && vpLibraryEmpty" class="group-settings-empty">
                {{ $t('yeaft.session.members.empty') }}
              </div>
              <div v-else class="group-settings-roster" role="group" aria-labelledby="session-settings-members-heading">
                <section
                  v-for="domain in vpDomainSections"
                  :key="domain.id"
                  class="session-settings-roster-domain-section"
                  :aria-labelledby="'session-settings-vp-domain-' + domain.id"
                >
                  <h4
                    class="vp-domain-heading session-settings-roster-domain"
                    :id="'session-settings-vp-domain-' + domain.id"
                  >
                    <span>{{ $t(domain.labelKey) }}</span>
                  </h4>
                  <ul class="session-settings-roster-domain-list">
                    <li
                      v-for="vp in domain.vps"
                      :key="vp.vpId"
                      class="group-settings-roster-item"
                      :class="{ 'is-selected': isMember(vp.vpId), 'is-default': defaultVpId === vp.vpId, 'is-edit-target': highlightedVpId === vp.vpId }"
                    >
                      <label class="group-settings-roster-row">
                        <input
                          type="checkbox"
                          :value="vp.vpId"
                          :checked="isMember(vp.vpId)"
                          :disabled="membersBusy"
                          @change="toggleMember(vp.vpId, $event.target.checked)"
                        />
                        <span class="session-settings-roster-copy">
                          <span class="session-settings-roster-name" :style="{ color: vpTextColorFor(vp.vpId) }">{{ vpLabelFor(vp.vpId) }}</span>
                          <span v-if="vpDescriptionFor(vp.vpId)" class="session-settings-roster-description">{{ vpDescriptionFor(vp.vpId) }}</span>
                        </span>
                      </label>
                      <button
                        v-if="isMember(vp.vpId)"
                        type="button"
                        class="group-settings-default-star"
                        :class="{ 'is-on': defaultVpId === vp.vpId }"
                        :title="$t('yeaft.session.create.defaultVpHint')"
                        :aria-label="$t('yeaft.session.create.defaultVpHint')"
                        :aria-pressed="defaultVpId === vp.vpId"
                        :disabled="membersBusy || defaultVpId === vp.vpId"
                        @click.stop="setDefault(vp.vpId)"
                      ><span aria-hidden="true">{{ defaultVpId === vp.vpId ? '★' : '☆' }}</span></button>
                    </li>
                  </ul>
                </section>
              </div>
              <button
                v-if="vpLibraryReady && hasLegacyVps"
                type="button"
                class="btn-ghost vp-catalog-legacy-toggle"
                :aria-expanded="showLegacyVps"
                :disabled="membersBusy"
                @click="showLegacyVps = !showLegacyVps"
              >{{ $t(showLegacyVps ? 'yeaft.vp.catalog.hideLegacy' : 'yeaft.vp.catalog.showLegacy') }}</button>
              <p v-if="membersError" class="group-settings-error" role="alert">{{ membersError }}</p>
            </div>

          </section>
        </div>
      </div>
    </div>
      <FolderPickerDialog v-if="folderPickerOpen" :state="folderPickerState"
          @navigate="loadFolderPickerDir" @edit-path="folderPickerEditPath"
          @confirm="confirmFolderPicker" @close="closeFolderPicker" />
    </Teleport>
  `,
};
