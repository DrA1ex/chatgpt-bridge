(() => {
  'use strict';

  const PHASES = Object.freeze({
    claimed: 'Preparing the request',
    reconciling: 'Recovering the request',
    executing: 'Running the request',
    releasing: 'Finishing the request',
    updating: 'Updating the chat',
  });
  const INPUT_EVENTS = [
    'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu',
    'touchstart', 'touchmove', 'touchend', 'wheel', 'dragstart', 'drop',
    'keydown', 'keypress', 'keyup', 'paste',
  ];
  const OVERLAY_BLOCKED_EVENTS = new Set(['wheel', 'dragstart', 'drop', 'paste', 'contextmenu']);
  const styles = `
    :host {
      all: initial; position: fixed; inset: auto 16px 16px auto; z-index: 2147483647;
      width: min(320px, calc(100vw - 32px)); height: auto; margin: 0; padding: 0; border: 0;
      display: block; overflow: visible; background: transparent; color: #242424; color-scheme: light dark;
      font: 12px/1.35 system-ui, sans-serif;
    }
    :host(.notice) { pointer-events: none; }
    section {
      display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 2px 10px;
      box-sizing: border-box; padding: 8px 10px 8px 12px;
      background: #fafafa; border: 1px solid #dedede; border-radius: 12px;
      box-shadow: 0 3px 14px rgb(0 0 0 / 10%);
    }
    strong { grid-column: 1; grid-row: 1; font-weight: 600; }
    strong::before {
      content: ''; display: inline-block; width: 6px; height: 6px; margin-inline-end: 6px;
      border-radius: 50%; background: #a26d26; vertical-align: 2px;
    }
    p { grid-column: 1; grid-row: 2; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #5b5b5b; }
    button {
      grid-column: 2; grid-row: 1 / span 2;
      padding: 6px 8px; min-height: 30px; font: inherit; font-weight: 600; cursor: pointer;
      border: 1px solid #d0d0d0; border-radius: 7px; background: transparent; color: inherit;
    }
    :host(.notice) section { display: block; padding: 10px 12px; }
    :host(.notice) strong::before { content: none; }
    button:hover { background: rgb(125 125 125 / 12%); }
    button:focus-visible { outline: 2px solid #4873d3; outline-offset: 3px; }
    @media (prefers-color-scheme: dark) {
      :host { color: #eee; }
      section { background: #222; border-color: #424242; }
      strong::before { background: #d3a15e; }
      p { color: #bcbcbc; }
      button { border-color: #606060; }
    }
  `;

  function createTabActivity({ readActivity, checkIntervalMs = 4_000 } = {}) {
    let connected = false;
    let activity = null;
    let manualKey = '';
    let revision = 0;
    let check = null;
    let timer = null;
    let noticeTimer = null;
    let notice = null;
    let overlay = null;
    let inputListeners = null;

    function makeCard(title, cssClass = '') {
      const host = document.createElement('div');
      if (cssClass) host.className = cssClass;
      const shadow = host.attachShadow({ mode: 'closed' });
      const sheet = document.createElement('style');
      sheet.textContent = styles;
      const card = document.createElement('section');
      const heading = document.createElement('strong');
      heading.textContent = title;
      card.append(heading);
      shadow.append(sheet, card);
      return { host, card };
    }

    function clearNotice() {
      clearTimeout(noticeTimer);
      notice?.remove();
      notice = null;
    }

    function showNotice(message) {
      clearNotice();
      const { host, card } = makeCard(message, 'notice');
      card.setAttribute('role', 'status');
      document.documentElement.append(host);
      notice = host;
      noticeTimer = setTimeout(clearNotice, 6_000);
    }

    function removeOverlay() {
      inputListeners?.abort();
      inputListeners = null;
      overlay?.host.remove();
      overlay = null;
    }

    function placeOverlay() {
      const { host } = overlay;
      // A native modal makes everything outside it inert, including a sibling popover.
      const parent = Array.from(document.querySelectorAll('dialog:modal')).at(-1) || document.documentElement;
      if (host.parentElement !== parent) parent.append(host);
      if (typeof host.showPopover === 'function' && !host.matches(':popover-open')) {
        try { host.showPopover(); } catch {}
      }
    }

    function interceptInput(event) {
      if (!event.isTrusted) return;
      if (event.type === 'keydown' && event.key === 'Tab') {
        overlay.button.focus({ preventScroll: true });
      } else if (event.composedPath().includes(overlay.host) && !OVERLAY_BLOCKED_EVENTS.has(event.type)
        && (!event.type.startsWith('key') || ['Enter', ' '].includes(event.key))) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    function render() {
      clearNotice();
      if (!overlay) {
        const { host, card } = makeCard('Bridge is using this tab');
        if (typeof host.showPopover === 'function') host.setAttribute('popover', 'manual');
        const detail = document.createElement('p');
        detail.setAttribute('role', 'status');
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Manual input';
        button.setAttribute('aria-label', 'Allow manual input');
        button.addEventListener('click', () => {
          manualKey = activity.key;
          removeOverlay();
          showNotice('Manual input enabled for this operation.');
        });
        card.append(detail, button);
        overlay = { host, button, detail };
        inputListeners = new AbortController();
        const options = { capture: true, signal: inputListeners.signal };
        for (const type of INPUT_EVENTS) {
          globalThis.addEventListener(type, interceptInput, { ...options, passive: false });
          host.addEventListener(type, (event) => event.stopPropagation(), { signal: inputListeners.signal });
        }
        const syncModalPlacement = (event) => {
          if (event.target?.tagName === 'DIALOG') placeOverlay();
        };
        globalThis.addEventListener('toggle', syncModalPlacement, options);
        globalThis.addEventListener('close', syncModalPlacement, options);
      }
      const title = document.title.trim().slice(0, 100);
      const detail = title ? `${PHASES[activity.phase]} · ${title}` : PHASES[activity.phase];
      if (overlay.detail.textContent !== detail) {
        overlay.detail.textContent = detail;
        overlay.detail.title = detail;
      }
      placeOverlay();
    }

    function scheduleCheck() {
      clearTimeout(timer);
      if (connected && activity?.key && !check) timer = setTimeout(refresh, checkIntervalMs);
    }

    function observe(next) {
      if (!connected) return;
      revision += 1;
      if (next?.phase === 'quarantined' && activity?.key) {
        showNotice('Tab protection is off because Bridge could not confirm cleanup.');
      }
      if (next?.key && next.key !== activity?.key) manualKey = '';
      activity = next?.key && Object.hasOwn(PHASES, next.phase) ? next : null;
      if (activity && manualKey !== activity.key) render();
      else removeOverlay();
      scheduleCheck();
    }

    async function refresh() {
      if (!connected || check) return;
      const currentCheck = {};
      check = currentCheck;
      const observedRevision = revision;
      try {
        const { activity: next } = await readActivity();
        if (revision === observedRevision) observe(next);
      } catch {
        if (revision === observedRevision && overlay) {
          removeOverlay();
          showNotice('Tab protection is off because Bridge could not verify the operation.');
        }
      } finally {
        if (check === currentCheck) {
          check = null;
          scheduleCheck();
        }
      }
    }

    function setConnected(value) {
      if (connected === value) return;
      connected = value;
      revision += 1;
      if (connected) {
        void refresh();
      } else {
        check = null;
        if (overlay) {
          removeOverlay();
          showNotice('Tab protection is off because Bridge disconnected.');
        }
      }
      scheduleCheck();
    }

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && connected && activity?.key) void refresh();
    });

    return Object.freeze({ observe, setConnected });
  }

  globalThis.ChatGptTabActivity = Object.freeze({ createTabActivity });
})();
