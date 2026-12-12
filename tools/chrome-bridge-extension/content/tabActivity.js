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
      width: auto; height: auto; max-width: none; max-height: none; margin: 0; padding: 0; border: 0;
      display: block; overflow: visible; background: rgb(0 0 0 / 40%); color: #242424; color-scheme: light dark;
      pointer-events: auto; overscroll-behavior: contain; touch-action: none;
      font: 12px/1.35 system-ui, sans-serif;
    }
    :host(.manual), :host(.notice) { background: transparent; pointer-events: none; }
    :host(.notice) { inset: auto 16px 16px auto; width: min(320px, calc(100% - 32px)); }
    section {
      box-sizing: border-box;
      background: #fafafa; border: 1px solid #dedede; border-radius: 12px;
      box-shadow: 0 3px 14px rgb(0 0 0 / 10%);
    }
    .activity {
      position: absolute; inset: auto 16px 16px auto; display: flex; align-items: center;
      border-radius: 9px; pointer-events: auto;
    }
    :host(:not(.manual)) .activity:is(:hover, :focus-within) { width: min(360px, calc(100% - 32px)); }
    .details {
      display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 2px 10px;
      flex: 1; min-width: 0; padding: 8px 0 8px 12px;
    }
    .activity:not(:is(:hover, :focus-within)) .details {
      position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%);
    }
    strong { grid-column: 1; grid-row: 1; font-weight: 600; }
    p { grid-column: 1; grid-row: 2; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #5b5b5b; }
    button {
      padding: 6px 8px; min-height: 30px; font: inherit; font-weight: 600; cursor: pointer;
      border: 1px solid #d0d0d0; border-radius: 7px; background: transparent; color: inherit;
    }
    .details button { grid-column: 2; grid-row: 1 / span 2; }
    .activity-control {
      display: grid; place-items: center; flex: none; width: 46px; height: 36px; border: 0; padding: 0;
    }
    .spinner {
      width: 13px; height: 13px; border: 2px solid rgb(125 125 125 / 30%);
      border-top-color: currentColor; border-radius: 50%; animation: spin 850ms linear infinite;
    }
    @keyframes spin { to { transform: rotate(1turn); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
    .open-lock {
      display: none; position: relative; width: 12px; height: 8px; margin-top: 7px;
      border: 1.5px solid currentColor; border-radius: 2px;
    }
    .open-lock::before {
      content: ''; position: absolute; right: -1.5px; bottom: 100%; width: 6px; height: 6px;
      border: 1.5px solid currentColor; border-bottom: 0; border-radius: 6px 6px 0 0;
      transform: rotate(30deg); transform-origin: bottom right;
    }
    :host(.manual) .details, :host(.manual) .spinner { display: none; }
    :host(.manual) .open-lock { display: block; }
    :host(.notice) section { padding: 10px 12px; font-weight: 600; }
    button:hover { background: rgb(125 125 125 / 12%); }
    button:focus-visible { outline: 2px solid #4873d3; outline-offset: -2px; }
    @media (prefers-color-scheme: dark) {
      :host { color: #eee; }
      section { background: #222; border-color: #424242; }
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

    function makeCard() {
      const host = document.createElement('div');
      // The window capture listener uses the composed path to distinguish the card from the scrim.
      const shadow = host.attachShadow({ mode: 'open' });
      const sheet = document.createElement('style');
      sheet.textContent = styles;
      const card = document.createElement('section');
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
      const { host, card } = makeCard();
      host.className = 'notice';
      card.setAttribute('role', 'status');
      card.textContent = message;
      document.documentElement.append(host);
      notice = host;
      noticeTimer = setTimeout(clearNotice, 6_000);
    }

    function removeOverlay(message) {
      if (!overlay) return;
      inputListeners.abort();
      inputListeners = null;
      overlay.host.remove();
      overlay = null;
      if (message && manualKey !== activity.key) showNotice(message);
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
      if (!event.isTrusted || manualKey === activity.key) return;
      if (event.type === 'keydown' && event.key === 'Tab') {
        overlay.button.focus({ preventScroll: true });
      } else if (event.composedPath().includes(overlay.card) && !OVERLAY_BLOCKED_EVENTS.has(event.type)
        && (!event.type.startsWith('key') || ['Enter', ' '].includes(event.key))) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    function render() {
      clearNotice();
      if (!overlay) {
        const { host, card } = makeCard();
        if (typeof host.showPopover === 'function') host.setAttribute('popover', 'manual');
        card.className = 'activity';
        const details = document.createElement('div');
        details.className = 'details';
        const heading = document.createElement('strong');
        heading.textContent = 'Bridge is using this tab';
        const detail = document.createElement('p');
        detail.setAttribute('role', 'status');
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Manual input';
        button.setAttribute('aria-label', 'Allow manual input');
        details.append(heading, detail, button);

        const control = document.createElement('button');
        control.type = 'button';
        control.className = 'activity-control';
        const spinner = document.createElement('span');
        spinner.className = 'spinner';
        spinner.setAttribute('aria-hidden', 'true');
        const lock = document.createElement('span');
        lock.className = 'open-lock';
        lock.setAttribute('aria-hidden', 'true');
        control.append(spinner, lock);
        button.addEventListener('click', () => {
          manualKey = activity.key;
          render();
          control.focus({ preventScroll: true });
        });
        control.addEventListener('click', (event) => {
          if (manualKey !== activity.key) {
            button.focus({ preventScroll: true });
            return;
          }
          manualKey = '';
          render();
          if (event.detail > 0) control.blur();
        });
        card.append(details, control);
        overlay = { host, card, button, control, detail };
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
      const manual = manualKey === activity.key;
      overlay.host.classList.toggle('manual', manual);
      const label = manual ? 'Lock tab again' : 'Show Bridge activity';
      if (overlay.control.getAttribute('aria-label') !== label) {
        overlay.control.setAttribute('aria-label', label);
        overlay.control.title = manual ? label : '';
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
      if (activity) render();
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
        if (revision === observedRevision) {
          removeOverlay('Tab protection is off because Bridge could not verify the operation.');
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
        removeOverlay('Tab protection is off because Bridge disconnected.');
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
