import { resolveDialog, useDialogState } from '../utils/dialog.js';

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'a[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export default {
  name: 'AppDialog',
  setup() {
    const state = useDialogState();
    const dialog = Vue.ref(null);
    const input = Vue.ref(null);
    let previousFocus = null;
    let previousFocusContainer = null;
    let previousFallbackFocus = null;
    let previousPreferFallbackFocus = false;
    let hasSavedFocus = false;
    let backgroundElements = [];

    const canRestoreFocus = element => Boolean(
      element?.isConnected
      && !element.disabled
      && !element.matches?.(':disabled')
      && !element.closest?.('[inert], [hidden], [aria-hidden="true"]')
    );

    const tryFocus = element => {
      if (!canRestoreFocus(element)) return false;
      element.focus?.();
      return document.activeElement === element;
    };

    const restoreFocus = (target, container, fallbackFocus, preferFallback = false) => {
      const hasRealTarget = Boolean(target && target !== document.body && target !== document.documentElement);
      if (!preferFallback && hasRealTarget && tryFocus(target)) return;
      if (!preferFallback && canRestoreFocus(container)) {
        for (const candidate of container.querySelectorAll?.(FOCUSABLE_SELECTOR) || []) {
          if (tryFocus(candidate)) return;
        }
        if (container.tabIndex >= 0 || container.hasAttribute?.('tabindex')) {
          if (tryFocus(container)) return;
        }
      }
      if (typeof fallbackFocus === 'function') {
        const resolved = fallbackFocus();
        const candidates = Array.isArray(resolved) ? resolved : [resolved];
        for (const candidate of candidates) {
          if (tryFocus(candidate)) return;
        }
      }
    };

    const clearSavedFocus = () => {
      previousFocus = null;
      previousFocusContainer = null;
      previousFallbackFocus = null;
      previousPreferFallbackFocus = false;
      hasSavedFocus = false;
    };

    const saveFocusOrigin = () => {
      if (hasSavedFocus) {
        if (!previousFallbackFocus && typeof state.fallbackFocus === 'function') {
          previousFallbackFocus = state.fallbackFocus;
        }
        return;
      }
      previousFocus = document.activeElement;
      previousFocusContainer = previousFocus?.closest?.('[role="dialog"], .cosmos-hover-card, .modal, .settings-dialog, .agent-settings-dialog') || null;
      previousFallbackFocus = typeof state.fallbackFocus === 'function' ? state.fallbackFocus : null;
      previousPreferFallbackFocus = state.preferFallbackFocus === true;
      hasSavedFocus = true;
    };

    const setBackgroundInert = inert => {
      if (inert) {
        const overlay = dialog.value?.closest('.app-dialog-overlay');
        if (!overlay) return;
        backgroundElements.forEach(element => { element.inert = false; });
        backgroundElements = Array.from(document.body.children).filter(element => (
          element !== overlay
          && !element.classList.contains('app-dialog-overlay')
        ));
        backgroundElements.forEach(element => { element.inert = true; });
        return;
      }
      backgroundElements.forEach(element => { element.inert = false; });
      backgroundElements = [];
    };

    const focusPrimaryControl = () => {
      Vue.nextTick(() => {
        if (!state.open) return;
        if (state.type === 'prompt') input.value?.focus?.();
        else dialog.value?.querySelector('.app-dialog-confirm')?.focus?.();
      });
    };

    Vue.watch(() => state.open, (open, wasOpen) => {
      if (open && !wasOpen) {
        saveFocusOrigin();
        Vue.nextTick(() => {
          if (state.open) setBackgroundInert(true);
        });
      } else if (!open && wasOpen) {
        setBackgroundInert(false);
        Vue.nextTick(() => {
          // Keep the original opener/container intact if another dialog opened in the chain.
          if (state.open || !hasSavedFocus) return;
          const target = previousFocus;
          const container = previousFocusContainer;
          const fallbackFocus = previousFallbackFocus;
          const preferFallback = previousPreferFallbackFocus;
          clearSavedFocus();
          restoreFocus(target, container, fallbackFocus, preferFallback);
        });
      }
    });
    Vue.watch(() => state.id, focusPrimaryControl);

    const cancel = () => {
      if (state.type === 'alert') resolveDialog(true);
      else resolveDialog(false);
    };
    const confirm = () => resolveDialog(true, state.value);
    const trapFocus = event => {
      const controls = Array.from(dialog.value?.querySelectorAll(FOCUSABLE_SELECTOR) || []);
      if (controls.length === 0) {
        event.preventDefault();
        dialog.value?.focus?.();
        return;
      }
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    const onKeydown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      } else if (event.key === 'Tab') {
        trapFocus(event);
      }
    };
    const onDocumentKeydown = event => {
      if (state.open) onKeydown(event);
    };

    Vue.onMounted(() => document.addEventListener('keydown', onDocumentKeydown));
    Vue.onBeforeUnmount(() => {
      document.removeEventListener('keydown', onDocumentKeydown);
      setBackgroundInert(false);
      clearSavedFocus();
    });

    return { state, dialog, input, cancel, confirm, onKeydown };
  },
  template: `
    <Teleport to="body">
      <div v-if="state.open" class="modal-overlay app-dialog-overlay" :class="{ 'cosmos-settings-surface': state.planetTheme }" :data-planet-theme="state.planetTheme" @click.self="cancel">
        <section ref="dialog" class="modal app-dialog" role="dialog" aria-modal="true" tabindex="-1" :aria-labelledby="'app-dialog-title-' + state.id" :aria-describedby="'app-dialog-message-' + state.id">
          <header class="app-dialog-header">
            <h2 :id="'app-dialog-title-' + state.id">{{ state.title || 'Yeaft' }}</h2>
          </header>
          <div class="app-dialog-body">
            <p :id="'app-dialog-message-' + state.id">{{ state.message }}</p>
            <input
              v-if="state.type === 'prompt'"
              ref="input"
              v-model="state.value"
              class="app-dialog-input"
              type="text"
              @keydown.enter.prevent="confirm"
            >
          </div>
          <footer class="app-dialog-footer">
            <button v-if="state.type !== 'alert'" type="button" class="btn btn-secondary" @click="cancel">
              {{ state.cancelLabel || $t('common.cancel') }}
            </button>
            <button type="button" class="btn btn-primary app-dialog-confirm" :class="{ 'app-dialog-destructive': state.destructive }" @click="confirm">
              {{ state.confirmLabel || $t('common.confirm') }}
            </button>
          </footer>
        </section>
      </div>
    </Teleport>
  `,
};
