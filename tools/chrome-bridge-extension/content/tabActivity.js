(() => {
  'use strict';

  const PHASES = Object.freeze({
    claimed: 'Preparing the request',
    reconciling: 'Recovering the request',
    executing: 'Running the request',
    releasing: 'Finishing the request',
    updating: 'Updating the chat',
    loop: 'Loop active',
  });
  const LOOP_PHASES = Object.freeze({
    submitting: 'Preparing message',
    turn: 'Checking reply',
    waiting: 'Between steps',
    verifying_checkpoint: 'Checking files',
    opening_tab: 'Opening chat',
    recovering: 'Recovering reply',
  });
  const LABELS = Object.freeze({
    claimed: 'Preparing', reconciling: 'Recovering', executing: 'Running',
    releasing: 'Finishing', updating: 'Updating chat', loop: 'Active',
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
      display: block; overflow: visible; background: linear-gradient(135deg, rgb(9 27 33 / 17%), rgb(8 19 25 / 25%)); color-scheme: light dark;
      pointer-events: auto; overscroll-behavior: contain; touch-action: none;
      font: 12px/1.4 system-ui, sans-serif; color: #172321;
      --surface: #fff; --edge: #15292a1f; --muted: #566461; --accent: #087c68;
      --action: #e8f5f0; --action-hover: #d3eee5; --action-text: #075e50;
    }
    :host(.manual), :host(.notice) { background: transparent; pointer-events: none; }
    :host(.notice) { inset: auto 16px 16px auto; width: min(320px, calc(100% - 32px)); }
    section, .details {
      box-sizing: border-box; background: var(--surface); border: 1px solid var(--edge);
      border-radius: 15px; box-shadow: 0 8px 26px rgb(4 17 20 / 14%), 0 2px 6px rgb(4 17 20 / 9%);
    }
    .activity {
      position: absolute; right: 52px; bottom: 10px; width: 146px; height: 46px;
      display: flex; align-items: center; pointer-events: auto; cursor: default; user-select: none;
      font-variant-numeric: tabular-nums;
    }
    .preview { min-width: 0; padding-right: 8px; }
    .preview span { display: block; color: var(--muted); font-size: 11px; }
    .details {
      position: absolute; bottom: calc(100% + 8px); right: -1px; width: min(264px, calc(100vw - 64px));
      display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 3px 6px; padding: 12px;
      opacity: 0; pointer-events: none; transform: translateY(4px);
      transition: opacity 140ms ease, transform 140ms ease;
    }
    .details::after { content: ''; position: absolute; inset: 100% 0 auto; height: 10px; }
    .activity:is(:hover, :focus-within) .details {
      opacity: 1; pointer-events: auto; transform: translateY(0);
    }
    strong, p, .preview span {
      display: block; grid-column: 1 / -1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    strong { font-size: 13px; font-weight: 600; }
    p { margin: 0; color: var(--muted); }
    button {
      appearance: none; font: inherit; font-weight: 600; cursor: pointer; border: 0;
      border-radius: 10px; background: var(--action); color: var(--action-text);
      transition: background-color 120ms;
    }
    .details button { padding: 8px 4px; margin-top: 7px; }
    .details button[aria-pressed="true"] { background: transparent; box-shadow: inset 0 0 0 1px var(--edge); }
    @media (max-width: 310px) {
      .activity { right: 8px; }
      .details { width: calc(100vw - 16px); }
    }
    button:hover { background: var(--action-hover); }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
    .spinner {
      box-sizing: border-box; width: 16px; height: 16px; margin: 0 10px; flex: none;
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
    :host(.manual) .activity { width: 44px; height: 44px; }
    :host(.manual) .activity > :not(.relock) { display: none; }
    .activity.waiting .spinner {
      animation: none; border-color: var(--accent); border-style: dotted;
    }
    :host(.notice) section { padding: 12px 14px; font-weight: 600; }
    @keyframes spin { to { transform: rotate(1turn); } }
    @media (prefers-reduced-motion: reduce) {
      .spinner { animation: none; }
      button, .details { transition: none; }
    }
    @media (prefers-color-scheme: dark) {
      :host {
        color: #f4f8f7; --surface: #202827; --edge: #ffffff24; --muted: #b6c4c1; --accent: #63dec1;
        --action: #21463f; --action-hover: #315d54; --action-text: #a4f5dc;
      }
    }
  `;

  function transcriptScroller(turn) {
    for (let node = turn?.parentElement; node; node = node.parentElement) {
      if (node.scrollHeight > node.clientHeight && node.clientHeight > 0
        && (node === document.scrollingElement || /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY))) {
        return node;
      }
    }
    return null;
  }

  function createTabActivity({
    readActivity, checkIntervalMs = 4_000, subscribeTabObservation, getLastTurn, findComposerRoot,
  } = {}) {
    let connected = false;
    let activity = null;
    let manualKey = '';
    let following = true;
    let frame = null;
    let unsubscribe = null;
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
      unsubscribe?.();
      unsubscribe = null;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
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

    function getScroller() {
      // Wheel events can arrive much faster than the shared observer. Reuse
      // the transcript until ChatGPT replaces or hides its scrolling surface.
      const current = overlay.scroller;
      if (current?.isConnected && current.clientHeight > 0) return current;
      overlay.scroller = transcriptScroller(getLastTurn?.());
      return overlay.scroller;
    }

    function positionCard() {
      const { card, details, control } = overlay;
      const composer = findComposerRoot?.()?.getBoundingClientRect();
      const bounds = card.getBoundingClientRect();
      const available = composer ? bounds.right - composer.right - 8 : Infinity;
      const minSpace = control.hidden ? 222 : bounds.width;
      const height = globalThis.innerHeight;
      const lift = available < minSpace && composer.bottom > height - 180
        ? Math.min(height - composer.top + 8, height - 180) : 0;
      card.style.bottom = Math.max(10, lift) + 'px';
      details.style.maxWidth = available >= minSpace && available < 264 ? available + 'px' : '';
    }

    function scheduleLayout() {
      if (frame !== null || !overlay || document.hidden || !getLastTurn) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        positionCard();
        if (!overlay.control.hidden || !following || activity.phase === 'updating' || document.querySelector('dialog:modal')) return;
        const scroller = getScroller();
        if (scroller && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 1) {
          scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
        }
      });
    }

    function updateFollowLabel() {
      overlay.follow.textContent = following ? 'Pause scroll' : 'Follow latest';
      overlay.follow.setAttribute('aria-pressed', String(following));
      overlay.status.textContent = following ? overlay.label : 'Scroll paused';
    }

    function scrollTranscript(event) {
      if (event.ctrlKey || !event.deltaY || document.querySelector('dialog:modal')) return;
      const scroller = getScroller();
      if (!scroller) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroller.clientHeight : 1;
      scroller.scrollTop += event.deltaY * unit;
      if (following && event.deltaY < 0) {
        following = false;
        updateFollowLabel();
      }
    }

    function interceptInput(event) {
      if (!event.isTrusted || manualKey === activity.key) return;
      if (event.type === 'wheel') {
        scrollTranscript(event);
      } else if (event.type === 'keydown' && event.key === 'Tab') {
        const path = event.composedPath();
        const next = path.includes(overlay.button) || (event.shiftKey && !path.includes(overlay.follow))
          ? overlay.follow : overlay.button;
        next.focus({ preventScroll: true });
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
        const follow = document.createElement('button');
        follow.type = 'button';
        follow.setAttribute('aria-label', 'Auto-scroll to latest message');
        follow.addEventListener('click', (event) => {
          following = !following;
          updateFollowLabel();
          if (following) scheduleLayout();
          if (event.detail) follow.blur();
        });
        details.append(heading, detail, button, follow);

        const preview = document.createElement('div');
        preview.className = 'preview';
        const summary = document.createElement('strong');
        const status = document.createElement('span');
        preview.append(summary, status);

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
        card.append(details, spinner, control, preview);
        overlay = { host, card, button, control, details, detail, follow, summary, status };
        inputListeners = new AbortController();
        const options = { capture: true, signal: inputListeners.signal };
        for (const type of INPUT_EVENTS) {
          globalThis.addEventListener(type, interceptInput, { ...options, passive: false });
          host.addEventListener(type, (event) => event.stopPropagation(), { signal: inputListeners.signal });
        }
        const syncModalPlacement = (event) => {
          if (event.target?.tagName !== 'DIALOG') return;
          placeOverlay();
          scheduleLayout();
        };
        globalThis.addEventListener('toggle', syncModalPlacement, options);
        globalThis.addEventListener('close', syncModalPlacement, options);
        globalThis.addEventListener('resize', scheduleLayout, options);
        unsubscribe = subscribeTabObservation?.(scheduleLayout);
      }
      const manual = manualKey === activity.key;
      overlay.host.classList.toggle('manual', manual);
      overlay.control.hidden = !manual;
      const { phase, loop } = activity;
      const step = loop?.iteration ? ' ' + loop.iteration + (loop.maxIterations ? ' / ' + loop.maxIterations : '') : '';
      const label = phase === 'loop' ? LOOP_PHASES[loop?.phase] || LABELS.loop : LABELS[phase];
      overlay.label = label;
      overlay.card.classList.toggle('waiting', phase === 'loop' && loop?.phase === 'waiting');
      overlay.summary.textContent = loop ? 'Loop' + step : 'Bridge';
      updateFollowLabel();
      const title = document.title.trim().slice(0, 100);
      const detail = loop ? title || PHASES.loop : [PHASES[phase], title].filter(Boolean).join(' · ');
      if (overlay.detail.textContent !== detail) {
        overlay.detail.textContent = detail;
        overlay.detail.title = detail;
      }
      placeOverlay();
      scheduleLayout();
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
      if (next?.key && next.key !== activity?.key) {
        manualKey = '';
        following = true;
      }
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
