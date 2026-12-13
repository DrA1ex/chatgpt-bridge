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
      display: block; overflow: visible; background: rgb(12 18 26 / 34%); color-scheme: light dark;
      pointer-events: auto; overscroll-behavior: contain; touch-action: none;
      font: 12px/1.4 system-ui, sans-serif; color: #172321;
      --surface: #fff; --edge: #15292a1f; --muted: #566461; --accent: #087c68;
      --action: #e8f5f0; --action-hover: #d3eee5; --action-text: #075e50;
    }
    :host(.manual), :host(.notice) { background: transparent; pointer-events: none; }
    :host(.notice) { inset: auto 16px 16px auto; width: min(320px, calc(100% - 32px)); }
    section {
      box-sizing: border-box; background: var(--surface); border: 1px solid var(--edge);
      border-radius: 15px; box-shadow: 0 8px 26px rgb(4 17 20 / 14%), 0 2px 6px rgb(4 17 20 / 9%);
    }
    .activity {
      position: absolute; inset: auto 16px 16px auto; display: flex; align-items: center;
      pointer-events: auto; cursor: default; user-select: none;
    }
    .activity:is(:hover, :focus-within) .details {
      width: min(320px, calc(100vw - 90px)); padding: 11px 0 11px 14px;
      animation: reveal 150ms ease-out;
    }
    .details {
      display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 2px 12px;
      min-width: 0;
    }
    .activity:not(:is(:hover, :focus-within)) .details {
      position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%);
    }
    strong, p { grid-column: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    strong { font-size: 13px; font-weight: 600; }
    p { margin: 0; color: var(--muted); }
    button {
      appearance: none; font: inherit; font-weight: 600; cursor: pointer; border: 0;
      border-radius: 10px; background: var(--action); color: var(--action-text);
      transition: background-color 120ms;
    }
    .details button { grid-column: 2; grid-row: 1 / span 2; padding: 8px 11px; }
    @media (max-width: 380px) {
      .details { grid-template-columns: minmax(0, 1fr); }
      .details button { grid-column: 1; grid-row: 3; margin-top: 6px; justify-self: start; }
    }
    button:hover { background: var(--action-hover); }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
    .spinner {
      box-sizing: border-box; width: 18px; height: 18px; margin: 12px;
      border: 2.5px solid var(--action-hover); border-top-color: var(--accent);
      border-right-color: var(--accent); border-radius: 50%; animation: spin 900ms linear infinite;
    }
    .relock {
      width: 42px; height: 42px; padding: 0; border-radius: inherit; background: transparent;
      color: var(--accent);
    }
    .open-lock {
      display: inline-block; position: relative; width: 13px; height: 10px; margin-top: 8px;
      border: 2px solid currentColor; border-radius: 4px;
    }
    .open-lock::before {
      content: ''; position: absolute; right: -2px; bottom: 100%; width: 8px; height: 8px;
      border: 2px solid currentColor; border-bottom: 0; border-radius: 7px 7px 0 0;
      transform: rotate(30deg); transform-origin: bottom right;
    }
    :host(.manual) .details, :host(.manual) .spinner { display: none; }
    :host(.notice) section { padding: 12px 14px; font-weight: 600; }
    @keyframes spin { to { transform: rotate(1turn); } }
    @keyframes reveal { from { opacity: 0; transform: translateX(4px); } }
    @media (prefers-reduced-motion: reduce) {
      .spinner, .activity:is(:hover, :focus-within) .details { animation: none; }
      button { transition: none; }
    }
    @media (prefers-color-scheme: dark) {
      :host {
        color: #f4f8f7; --surface: #202827; --edge: #ffffff24; --muted: #b6c4c1; --accent: #63dec1;
        --action: #21463f; --action-hover: #315d54; --action-text: #a4f5dc;
      }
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

        const spinner = document.createElement('span');
        spinner.className = 'spinner';
        spinner.setAttribute('aria-hidden', 'true');

        const control = document.createElement('button');
        control.type = 'button';
        control.className = 'relock';
        control.title = 'Lock tab again';
        control.setAttribute('aria-label', control.title);
        const lock = document.createElement('span');
        lock.className = 'open-lock';
        lock.setAttribute('aria-hidden', 'true');
        control.append(lock);
        button.addEventListener('click', () => {
          manualKey = activity.key;
          render();
          control.focus({ preventScroll: true });
        });
        control.addEventListener('click', (event) => {
          if (manualKey !== activity.key) return;
          manualKey = '';
          render();
          if (!event.detail) button.focus({ preventScroll: true });
        });
        card.append(details, spinner, control);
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
      overlay.control.hidden = !manual;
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
