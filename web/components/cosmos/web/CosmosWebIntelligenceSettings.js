function desktopPermission() {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

export default {
  name: 'CosmosWebIntelligenceSettings',
  props: {
    settings: { type: Object, required: true },
    agents: { type: Array, default: () => [] },
    projects: { type: Array, default: () => [] },
    busy: Boolean,
  },
  emits: ['save'],
  data() {
    return {
      draft: { ...this.settings },
      projectConsent: false,
      permission: desktopPermission(),
      permissionPending: false,
      timeZoneError: false,
      localZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  },
  computed: {
    project() { return this.projects.find((project) => project.id === this.draft.projectId); },
    editableDescription() { return typeof this.draft.projectSummary === 'string'; },
    needsConsent() {
      return Boolean(this.draft.projectId && (this.draft.projectId !== this.settings.projectId
        || this.draft.agentId !== this.settings.agentId || this.draft.projectSummary !== this.settings.projectSummary));
    },
    agentMissing() { return this.draft.agentId && !this.agents.some((agent) => agent.id === this.draft.agentId); },
  },
  watch: {
    settings(next, old) {
      // Watchlist/refresh responses also carry settings; don't discard edits on those reads.
      if (Object.keys(next).every((key) => next[key] === old[key])) return;
      this.draft = { ...next };
      this.projectConsent = false;
      this.timeZoneError = false;
    },
  },
  methods: {
    changeProject() {
      this.projectConsent = false;
      if (this.editableDescription) this.draft.projectSummary = this.draft.projectId === this.settings.projectId
        ? this.settings.projectSummary : (this.project?.summary || '').slice(0, 800);
    },
    async requestPermission() {
      if (desktopPermission() !== 'default' || this.permissionPending) return;
      this.permissionPending = true;
      try { this.permission = await Notification.requestPermission(); }
      catch { this.permission = desktopPermission(); }
      finally { this.permissionPending = false; }
    },
    submit() {
      if (this.busy || (this.needsConsent && (!this.project || !this.projectConsent))) return;
      const timeZone = this.draft.timeZone.trim();
      try { if (timeZone) new Intl.DateTimeFormat(undefined, { timeZone }); }
      catch {
        this.timeZoneError = true;
        this.$refs.timeZone.focus();
        return;
      }
      this.timeZoneError = false;
      this.$emit('save', { ...this.draft, timeZone, focus: this.draft.focus.trim() });
    },
  },
  template: `
    <form class="cw-intel-settings" @submit.prevent="submit">
      <fieldset>
        <legend>{{ $t('cosmos.web.intelligence.schedule') }}</legend>
        <p class="cw-intel-note">{{ $t('cosmos.web.intelligence.usage') }}</p>
        <label class="cw-intel-check"><input type="checkbox" v-model="draft.enabled"
          @change="draft.enabled && !draft.timeZone && (draft.timeZone = localZone || 'UTC')"> {{ $t('cosmos.web.intelligence.enabled') }}</label>
        <div class="cw-intel-fields">
          <label class="cw-intel-field">
            <span>{{ $t('cosmos.web.intelligence.time') }}</span>
            <input v-model="draft.time" class="cw-input" type="time" required>
          </label>
          <label class="cw-intel-field">
            <span>{{ $t('cosmos.web.intelligence.timeZone') }}</span>
            <input ref="timeZone" v-model="draft.timeZone" class="cw-input" list="cw-intel-time-zones" maxlength="100" :required="draft.enabled"
              :placeholder="$t('cosmos.web.intelligence.timeZoneDefault')" :aria-invalid="timeZoneError || undefined"
              :aria-describedby="timeZoneError ? 'cw-intel-time-zone-error' : undefined" @input="timeZoneError = false">
            <datalist id="cw-intel-time-zones">
              <option value="UTC"></option><option v-if="localZone && localZone !== 'UTC'" :value="localZone"></option>
            </datalist>
          </label>
        </div>
        <p v-if="timeZoneError" id="cw-intel-time-zone-error" class="cw-intel-error" role="alert">{{ $t('cosmos.web.intelligence.timeZoneError') }}</p>
        <label class="cw-intel-check"><input type="checkbox" v-model="draft.weekly"> {{ $t('cosmos.web.intelligence.weekly') }}</label>
        <label class="cw-intel-check"><input type="checkbox" v-model="draft.monthly"> {{ $t('cosmos.web.intelligence.monthly') }}</label>
        <label class="cw-intel-field">
          <span>{{ $t('cosmos.web.intelligence.retention') }}</span>
          <select v-model="draft.retentionDays" class="cw-select">
            <option v-for="days in [30, 60, 90]" :key="days" :value="days">{{ $t('cosmos.web.intelligence.days', { days }) }}</option>
          </select>
        </label>
      </fieldset>
      <fieldset>
        <legend>{{ $t('cosmos.web.intelligence.editorial') }}</legend>
        <div class="cw-intel-fields">
          <label class="cw-intel-field">
            <span>{{ $t('cosmos.web.intelligence.agent') }}</span>
            <select v-model="draft.agentId" @change="projectConsent = false" class="cw-select" :required="draft.enabled">
              <option value="">{{ $t('cosmos.web.intelligence.noAgent') }}</option>
              <option v-if="agentMissing" :value="draft.agentId" disabled>{{ $t('cosmos.web.intelligence.unavailableAgent') }}</option>
              <option v-for="agent in agents" :key="agent.id" :value="agent.id">{{ agent.name }}</option>
            </select>
          </label>
          <label class="cw-intel-field">
            <span>{{ $t('cosmos.web.intelligence.language') }}</span>
            <select v-model="draft.language" class="cw-select"><option value="en">English</option><option value="zh-CN">简体中文</option></select>
          </label>
        </div>
        <label class="cw-intel-field">
          <span>{{ $t('cosmos.web.intelligence.focus') }}</span>
          <textarea v-model="draft.focus" maxlength="600" rows="3" :placeholder="$t('cosmos.web.intelligence.focusPlaceholder')"></textarea>
        </label>
        <label class="cw-intel-field">
          <span>{{ $t('cosmos.web.intelligence.project') }}</span>
          <select v-model="draft.projectId" class="cw-select" @change="changeProject">
            <option value="">{{ $t('cosmos.web.intelligence.noProject') }}</option>
            <option v-if="draft.projectId && !project" :value="draft.projectId" disabled>{{ $t('cosmos.web.intelligence.unavailableProject') }}</option>
            <option v-for="item in projects" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select>
        </label>
        <div v-if="project" class="cw-intel-project">
          <p class="cw-intel-meta">{{ $t('cosmos.web.intelligence.projectSent') }}</p>
          <strong>{{ project.name.slice(0, 120) }}</strong>
          <label v-if="editableDescription" class="cw-intel-field">
            <span>{{ $t('cosmos.web.intelligence.projectDescription') }}</span>
            <textarea v-model="draft.projectSummary" maxlength="800" rows="3" @input="projectConsent = false"></textarea>
          </label>
          <p v-else-if="project.summary">{{ project.summary.slice(0, 800) }}</p>
          <label v-if="needsConsent" class="cw-intel-check">
            <input v-model="projectConsent" type="checkbox" required> {{ $t('cosmos.web.intelligence.projectConsent') }}
          </label>
        </div>
      </fieldset>
      <fieldset>
        <legend>{{ $t('cosmos.web.intelligence.notifications') }}</legend>
        <label class="cw-intel-check"><input type="checkbox" v-model="draft.notify" @change="!draft.notify && (draft.desktop = false)"> {{ $t('cosmos.web.intelligence.notify') }}</label>
        <label class="cw-intel-check"><input type="checkbox" v-model="draft.desktop" :disabled="!draft.notify"> {{ $t('cosmos.web.intelligence.desktop') }}</label>
        <p v-if="draft.desktop" class="cw-intel-note" role="status">{{ $t('cosmos.web.intelligence.permission.' + permission) }}</p>
        <button v-if="draft.desktop && permission === 'default'" type="button" class="cw-btn cw-btn-subtle"
          :disabled="permissionPending" @click="requestPermission">{{ $t('cosmos.web.intelligence.allowDesktop') }}</button>
        <label class="cw-intel-check"><input type="checkbox" v-model="draft.alerts"> {{ $t('cosmos.web.intelligence.settingAlerts') }}</label>
      </fieldset>
      <button type="submit" class="cw-btn cw-btn-primary" :disabled="busy">{{ $t('cosmos.web.intelligence.save') }}</button>
    </form>`,
};
