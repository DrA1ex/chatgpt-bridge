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
      all: initial; position: fixed; inset: 0; z-index: 2147483647;
      box-sizing: border-box; width: auto; height: auto; margin: 0; padding: 20px; border: 0;
      max-width: none; max-height: none;
      display: grid; place-items: center; overflow: hidden; overscroll-behavior: contain; touch-action: none;
      background: rgb(0 0 0 / 24%); color: #20232a; color-scheme: light dark;
      font: 14px/1.5 system-ui, sans-serif;
    }
    :host(.notice) { place-items: end end; pointer-events: none; background: transparent; padding-bottom: 24px; }
    section {
      box-sizing: border-box; width: min(100%, 340px); padding: 20px 24px;
      background: #fff; border: 1px solid #d5d8e0; border-radius: 14px;
      box-shadow: 0 12px 40px rgb(0 0 0 / 24%);
    }
    strong { display: block; font-size: 17px; }
    p { margin: 6px 0 0; overflow-wrap: anywhere; color: #50596a; }
    button {
      margin-top: 16px; padding: 8px 13px; font: inherit; font-weight: 600; cursor: pointer;
      border: 1px solid #b1b8c5; border-radius: 8px; background: transparent; color: inherit;
    }
    button:hover { background: rgb(125 125 125 / 12%); }
    button:focus-visible { outline: 2px solid #4873d3; outline-offset: 3px; }
    @media (prefers-color-scheme: dark) {
      :host { color: #eef0f6; }
      section { background: #242831; border-color: #454b59; }
      p { color: #c3cad7; }
      button { border-color: #686e7c; }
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
        const { host, card } = makeCard('ChatGPT Bridge is using this tab');
        if (typeof host.showPopover === 'function') host.setAttribute('popover', 'manual');
        const detail = document.createElement('p');
        detail.setAttribute('role', 'status');
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Allow manual input';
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
      if (overlay.detail.textContent !== detail) overlay.detail.textContent = detail;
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
