// Model and effort picker commands for the extension content runtime.
// Loaded as a classic MV3 content script before content.js.
(() => {
  'use strict';

  function createIntelligenceCommands(deps = {}) {
    const {
      DOM_PARSER,
      buttonSignalText,
      delay,
      diagnostic,
      findComposer,
      findComposerRootStrict,
      isPrimaryChatSurfaceElement,
      isUsableButton,
      isVisible,
      normalizeComparable,
      normalizeText,
      scheduleTabObservation,
      send,
      unique,
      visibleText,
    } = deps;
    let modelRevision = 0;

const INTELLIGENCE_UI_TIMING = Object.freeze({
  focusSettleMs: 140,
  pickerOpenWaitMs: 1_300,
  pickerStableMs: 180,
  submenuInitialHoverMs: 260,
  submenuPulseMs: 280,
  submenuOpenWaitMs: 1_500,
  submenuStableMs: 220,
  beforeOptionClickMs: 180,
  selectionSettleMs: 850,
  betweenSelectionsMs: 500,
  verificationRetryMs: 650,
  menuCloseSettleMs: 180,
});

function knownEffortId(value = '') {
  return value.split('\n').map((label) => DOM_PARSER.canonicalEffortId?.(label))
    .find((id) => ['instant', 'low', 'medium', 'high', 'xhigh', 'auto'].includes(id)) || '';
}

function intelligencePickerTriggerForContent(pickerContent) {
  const menu = pickerContent?.closest?.('[role="menu"]')
    || (pickerContent?.getAttribute?.('role') === 'menu' ? pickerContent : null);
  const labelledBy = pickerContent?.getAttribute?.('aria-labelledby')
    || menu?.getAttribute?.('aria-labelledby')
    || '';
  const labelled = labelledBy ? document.getElementById(labelledBy) : null;
  const composer = findComposer();
  const composerRoot = findComposerRootStrict() || composer?.closest?.('form') || composer?.parentElement || null;
  if (labelled
    && labelled.getAttribute?.('aria-expanded') === 'true'
    && isComposerIntelligenceTriggerCandidate(labelled, composer, composerRoot)) return labelled;

  return intelligencePickerTriggerCandidates()
    .find((candidate) => candidate.element.getAttribute?.('aria-expanded') === 'true')
    ?.element || null;
}

function visibleIntelligencePickerContent() {
  const tagged = Array.from(document.querySelectorAll('[data-testid="composer-intelligence-picker-content"]'))
    .find((element) => isVisible(element) && isPrimaryChatSurfaceElement(element));
  if (tagged) return tagged;

  // ChatGPT's Radix menu can be mounted before the product-specific test id is
  // attached (and some deployments omit it entirely). Bind both legacy radio
  // menus and the current effort-slider surface back to the composer trigger.
  return Array.from(document.querySelectorAll('[role="menu"][data-state="open"], [role="menu"]'))
    .filter((element) => isVisible(element) && isPrimaryChatSurfaceElement(element))
    .find((element) => {
      const hasSlider = Boolean(element.querySelector?.(
        '[role="slider"], [data-testid="composer-model-picker-slider-simple-view"]',
      ));
      const hasLegacyOptions = Boolean(
        element.querySelector?.('[role="menuitemradio"]')
        && element.querySelector?.('[role="menuitem"][data-has-submenu], [role="menuitem"][aria-haspopup="menu"]'),
      );
      if (!hasSlider && !hasLegacyOptions) return false;
      return Boolean(intelligencePickerTriggerForContent(element));
    }) || null;
}

function intelligenceOptionFromElement(element, { visibleOnly = true } = {}) {
  const fallbackText = normalizeText(element?.innerText || element?.textContent || element?.getAttribute?.('aria-label') || '');
  const leafTexts = Array.from(element?.querySelectorAll?.('*') || [])
    .filter((node) => !node.children?.length && (!visibleOnly || isVisible(node)))
    .map((node) => normalizeText(node.innerText || node.textContent || ''))
    .filter(Boolean);
  const uniqueLeafTexts = unique(leafTexts);
  const label = uniqueLeafTexts[0] || fallbackText;
  const annotationParts = uniqueLeafTexts.slice(1).filter((text) => normalizeComparable(text) !== normalizeComparable(label));
  const annotation = annotationParts.join(' · ');
  const rawText = uniqueLeafTexts.length ? uniqueLeafTexts.join('\n') : fallbackText;
  return {
    label,
    rawText,
    selected: element?.getAttribute?.('aria-checked') === 'true' || element?.getAttribute?.('data-state') === 'checked',
    ...(annotation ? { annotation } : {}),
  };
}

async function waitForStableVisibleElement(getter, timeoutMs, stableMs = INTELLIGENCE_UI_TIMING.pickerStableMs) {
  let deadline = Date.now() + timeoutMs;
  let lateObservation = false;
  let candidate = null;
  let candidateSince = 0;
  for (;;) {
    const now = Date.now();
    const value = getter();
    if (value) {
      if (value !== candidate) {
        candidate = value;
        candidateSince = now;
        if (now >= deadline && !lateObservation) {
          deadline = now + stableMs;
          lateObservation = true;
        }
      }
      if (now - candidateSince >= stableMs) return value;
    } else {
      candidate = null;
      candidateSince = 0;
    }
    // Chrome can defer a background tab's next timer past the deadline.
    // Recheck the previously observed control before declaring a timeout.
    if (now >= deadline) return null;
    await delay(80);
  }
}

function intelligencePickerCandidateRoots() {
  const roots = [];
  const add = (root) => { if (root && root !== document.body && !roots.includes(root)) roots.push(root); };
  const composer = findComposer();
  let current = findComposerRootStrict() || composer?.parentElement || null;
  for (let depth = 0; current && current !== document.body && depth < 5; depth += 1) {
    add(current);
    current = current.parentElement;
  }
  add(composer?.closest?.('form'));
  return roots;
}

function isComposerIntelligenceTriggerCandidate(element, composer, composerRoot) {
  if (!element || !isPrimaryChatSurfaceElement(element)) return false;
  if (element.closest?.('[data-turn], [data-message-author-role]')) return false;
  if (composerRoot?.contains?.(element)) return true;
  const composerRect = composer?.getBoundingClientRect?.() || null;
  const rect = element.getBoundingClientRect?.() || null;
  if (!composerRect || !rect) return false;
  const verticalDistance = Math.min(
    Math.abs(rect.top - composerRect.bottom),
    Math.abs(rect.bottom - composerRect.top),
    Math.abs(rect.bottom - composerRect.bottom),
  );
  const horizontalOverlap = Math.min(rect.right, composerRect.right) - Math.max(rect.left, composerRect.left);
  return verticalDistance <= 140 && horizontalOverlap >= Math.min(24, Math.max(1, rect.width / 3));
}

function intelligencePickerTriggerCandidates() {
  const composer = findComposer();
  const composerRoot = findComposerRootStrict() || composer?.closest?.('form') || composer?.parentElement || null;
  const seen = new Set();
  const candidates = [];
  for (const root of intelligencePickerCandidateRoots()) {
    for (const element of Array.from(root.querySelectorAll?.('button, [role="button"], [aria-haspopup="menu"]') || [])) {
      if (seen.has(element) || !isUsableButton(element)) continue;
      seen.add(element);
      if (!isComposerIntelligenceTriggerCandidate(element, composer, composerRoot)) continue;
      const signal = `${buttonSignalText(element)} ${element.getAttribute('aria-controls') || ''}`;
      const hasMenu = element.getAttribute('aria-haspopup') === 'menu';
      const descriptor = intelligenceOptionFromElement(element);
      const effortId = knownEffortId(descriptor.label) || knownEffortId(descriptor.rawText);
      let score = 0;
      if (/composer-intelligence-picker-content|intelligence|reasoning-effort/i.test(signal)) score += 100;
      if (effortId) score += 60;
      if (/instant|medium|high|thinking|reasoning|model|gpt|средн|высок|мгнов|быстр|низк|размыш|модель|интеллект/i.test(signal)) score += 35;
      if (hasMenu) score += 20;
      if (element.hasAttribute('aria-expanded')) score += 8;
      if (composerRoot?.contains?.(element)) score += 20;
      if (!hasMenu && score < 35) continue;
      candidates.push({ element, score, signal: normalizeText(signal).slice(0, 240) });
    }
  }
  return candidates.sort((left, right) => right.score - left.score);
}

async function waitForIntelligencePickerTriggerCandidates(timeoutMs = 2_500) {
  const started = Date.now();
  for (;;) {
    const intelligence = intelligencePickerTriggerCandidates().filter((candidate) => candidate.score >= 70);
    if (intelligence.length || Date.now() - started >= timeoutMs) return intelligence;
    await delay(80);
  }
}

function dispatchSinglePointerClick(element, point) {
  const PointerCtor = window.PointerEvent || window.MouseEvent;
  const common = { bubbles: true, cancelable: true, composed: true, ...point };
  try { element.dispatchEvent(new PointerCtor('pointerover', { ...common, pointerType: 'mouse', isPrimary: true, buttons: 0 })); } catch {}
  try { element.dispatchEvent(new MouseEvent('mouseover', { ...common, buttons: 0 })); } catch {}
  try { element.dispatchEvent(new PointerCtor('pointerdown', { ...common, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1 })); } catch {}
  try { element.dispatchEvent(new MouseEvent('mousedown', { ...common, button: 0, buttons: 1 })); } catch {}
  try { element.dispatchEvent(new PointerCtor('pointerup', { ...common, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0 })); } catch {}
  try { element.dispatchEvent(new MouseEvent('mouseup', { ...common, button: 0, buttons: 0 })); } catch {}
  try { element.dispatchEvent(new MouseEvent('click', { ...common, button: 0, buttons: 0, detail: 1 })); } catch {}
}

async function openIntelligencePicker() {
  const existing = visibleIntelligencePickerContent();
  if (existing) {
    diagnostic('intelligence.picker.waiting', { reason: 'existing-picker-stability', timeoutMs: INTELLIGENCE_UI_TIMING.pickerStableMs + 200, stableMs: INTELLIGENCE_UI_TIMING.pickerStableMs });
    await delay(INTELLIGENCE_UI_TIMING.pickerStableMs);
    if (visibleIntelligencePickerContent() === existing) {
      diagnostic('intelligence.picker.opened', { method: 'already-open', elapsedMs: INTELLIGENCE_UI_TIMING.pickerStableMs });
      return existing;
    }
  }
  const candidates = await waitForIntelligencePickerTriggerCandidates();
  const deadline = Date.now() + 7_000;
  diagnostic('intelligence.picker.candidates', {
    count: candidates.length,
    candidates: candidates.slice(0, 12).map((item) => ({ score: item.score, signal: item.signal })),
  });

  for (const [candidateIndex, candidate] of candidates.slice(0, 2).entries()) {
    if (Date.now() >= deadline) break;
    diagnostic('intelligence.picker.candidate.selected', { index: candidateIndex + 1, score: candidate.score, signal: candidate.signal });
    try { candidate.element.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); } catch {}
    try { candidate.element.focus?.({ preventScroll: true }); } catch {}
    await delay(INTELLIGENCE_UI_TIMING.focusSettleMs);
    const rect = candidate.element.getBoundingClientRect?.() || { left: 0, top: 0, width: 0, height: 0 };
    const point = { clientX: rect.left + Math.max(1, rect.width / 2), clientY: rect.top + Math.max(1, rect.height / 2) };
    const activations = [
      // Current ChatGPT/Radix builds no longer react consistently to a
      // hand-built pointer sequence during initial hydration. HTMLElement's
      // activation method still follows the control's React click path and is
      // also the mechanism used below for selecting an intelligence option.
      { name: 'element-click', run: () => candidate.element.click() },
      { name: 'pointer-click', run: () => dispatchSinglePointerClick(candidate.element, point) },
      { name: 'keyboard-enter', run: () => {
        candidate.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
        candidate.element.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      } },
    ];
    for (const [activationIndex, activation] of activations.entries()) {
      // The menu can mount during focus or the pause before a fallback.
      // Activating an expanded trigger again would close it.
      if (visibleIntelligencePickerContent() || candidate.element.getAttribute('aria-expanded') === 'true') {
        return await waitForStableVisibleElement(visibleIntelligencePickerContent, INTELLIGENCE_UI_TIMING.pickerOpenWaitMs);
      }
      if (candidate.element.isConnected === false || !isUsableButton(candidate.element)) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const waitMs = Math.min(INTELLIGENCE_UI_TIMING.pickerOpenWaitMs, remaining);
      const activationStarted = Date.now();
      diagnostic('intelligence.picker.activation', {
        score: candidate.score,
        signal: candidate.signal,
        method: activation.name,
        attempt: activationIndex + 1,
        waitMs,
      });
      try { activation.run(); } catch {}
      diagnostic('intelligence.picker.waiting', { reason: 'open-after-activation', timeoutMs: waitMs, stableMs: INTELLIGENCE_UI_TIMING.pickerStableMs, method: activation.name });
      const content = await waitForStableVisibleElement(
        visibleIntelligencePickerContent,
        waitMs,
        INTELLIGENCE_UI_TIMING.pickerStableMs,
      );
      if (content) {
        diagnostic('intelligence.picker.opened', { score: candidate.score, signal: candidate.signal, method: activation.name, elapsedMs: Date.now() - activationStarted });
        return content;
      }
      diagnostic('intelligence.picker.activation_timeout', { score: candidate.score, signal: candidate.signal, method: activation.name, attempt: activationIndex + 1, elapsedMs: Date.now() - activationStarted });
      if (activationIndex < activations.length - 1) await delay(240);
    }
    if (visibleIntelligencePickerContent() || candidate.element.getAttribute('aria-expanded') === 'true') {
      return await waitForStableVisibleElement(visibleIntelligencePickerContent, INTELLIGENCE_UI_TIMING.pickerOpenWaitMs);
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await delay(INTELLIGENCE_UI_TIMING.menuCloseSettleMs);
  }
  diagnostic('intelligence.picker.not_found', { candidateCount: candidates.length });
  return null;
}

function embeddedModelView(pickerContent) {
  const tagged = pickerContent?.querySelector?.('[data-testid="composer-model-picker-slider-advanced-view"]');
  if (tagged) return tagged;
  if (!pickerContent?.querySelector?.('[role="slider"][aria-valuemin][aria-valuemax]')) return null;
  const view = pickerContent.querySelector('[role="menuitemradio"]')?.closest?.('[data-active]');
  return view && pickerContent.contains(view) ? view : null;
}

function modelSubmenuOpener(pickerContent) {
  const embedded = embeddedModelView(pickerContent);
  const candidates = Array.from(pickerContent?.querySelectorAll?.('[role="menuitem"]') || []).filter(isVisible);
  if (embedded) {
    const controlsOutsideModelView = candidates.filter((element) => (
      !embedded.contains?.(element) && !element.querySelector?.('[role="slider"]')
    ));
    return controlsOutsideModelView.find((element) => (
      element.hasAttribute?.('aria-expanded')
      || /^(?:(?:choose|select)(?: the| a)? model|выбрать модель)$/i.test(element.getAttribute('aria-label') || '')
    )) || (controlsOutsideModelView.length === 1 ? controlsOutsideModelView[0] : null);
  }
  return [...candidates].reverse().find((element) => (
    element.hasAttribute('data-has-submenu')
    || element.getAttribute('aria-haspopup') === 'menu'
    || Boolean(element.getAttribute('aria-controls'))
  )) || null;
}

function effortOptionsRoot(pickerContent) {
  const directGroups = Array.from(pickerContent?.children || [])
    .filter((element) => element.getAttribute?.('role') === 'group'
      && element.querySelector?.('[role="menuitemradio"]'));
  return directGroups[0] || pickerContent;
}

function mountedEmbeddedModelView(pickerContent) {
  const view = embeddedModelView(pickerContent);
  if (!view) return null;
  return view.querySelector?.('[role="menuitemradio"]') ? view : null;
}

function visibleEmbeddedModelView(pickerContent) {
  const view = mountedEmbeddedModelView(pickerContent);
  if (!view) return null;
  const visibleOptions = Array.from(view.querySelectorAll?.('[role="menuitemradio"]') || []).filter(isVisible);
  return visibleOptions.length ? view : null;
}

function effortSliderSurface(pickerContent) {
  const panel = pickerContent?.querySelector?.('[data-testid="composer-model-picker-slider-simple-view"]') || null;
  const slider = panel?.querySelector?.('[role="slider"]')
    || pickerContent?.querySelector?.('[role="slider"][aria-valuemin][aria-valuemax]');
  if (!slider) return null;
  const control = slider.closest?.('[role="menuitem"]') || panel;
  if (!control || !isVisible(control)) return null;
  const root = slider.closest?.('[aria-disabled]') || slider.parentElement || control;
  const toggle = modelSubmenuOpener(pickerContent);
  return { slider, control, root, toggle };
}

function effortSliderTickPoints(surface, count) {
  const root = surface?.root;
  const rootRect = root?.getBoundingClientRect?.() || null;
  if (!rootRect || !Number.isFinite(rootRect.left) || !Number.isFinite(rootRect.width) || rootRect.width <= 0) return [];
  const candidates = Array.from(root.querySelectorAll?.('span') || [])
    .filter((element) => element !== surface.slider && !element.children?.length && isVisible(element))
    .map((element) => element.getBoundingClientRect?.())
    .filter((rect) => rect
      && rect.width > 0 && rect.width <= 12
      && rect.height > 0 && rect.height <= 12
      && rect.left >= rootRect.left && rect.right <= rootRect.right)
    .map((rect) => ({ x: rect.left + (rect.width / 2), y: rect.top + (rect.height / 2) }))
    .sort((left, right) => left.x - right.x);
  const uniquePoints = candidates.filter((point, index, all) => !index || Math.abs(point.x - all[index - 1].x) > 2);
  if (uniquePoints.length === count) return uniquePoints;
  const inset = Math.min(rootRect.width / 4, Math.max(1, rootRect.height / 2));
  const usableWidth = Math.max(0, rootRect.width - (2 * inset));
  return Array.from({ length: count }, (_, index) => ({
    x: rootRect.left + inset + ((usableWidth * index) / (count - 1)),
    y: rootRect.top + (rootRect.height / 2),
  }));
}

function effortSliderOptions(pickerContent) {
  const surface = effortSliderSurface(pickerContent);
  if (!surface) return { surface: null, options: [] };
  const trigger = intelligencePickerTriggerForContent(pickerContent);
  const triggerDescriptor = trigger ? intelligenceOptionFromElement(trigger) : null;
  const toggleDescriptor = surface.toggle ? intelligenceOptionFromElement(surface.toggle) : null;
  const currentLabel = [
    triggerDescriptor?.rawText || triggerDescriptor?.label || '',
    toggleDescriptor?.rawText || toggleDescriptor?.label || '',
  ].filter(Boolean).join('\n');
  const min = surface.slider.getAttribute?.('aria-valuemin');
  const max = surface.slider.getAttribute?.('aria-valuemax');
  const hasRange = min === '0' && (max === '2' || max === '3');
  if ((min || max) && !hasRange) return { surface, options: [] };
  const points = effortSliderTickPoints(surface, hasRange ? Number(max) + 1 : 3);
  const selectedIndex = hasRange ? Number.parseInt(surface.slider.getAttribute('aria-valuenow'), 10) : undefined;
  const resolved = DOM_PARSER.resolveEffortSliderOptions(currentLabel, points.length, selectedIndex);
  const options = resolved.efforts.map((option, index) => ({ ...option, element: surface.root, point: points[index] }));
  return { surface, options };
}

function lockedInstantState() {
  const composer = findComposer();
  if (!composer) return null;
  const composerRoot = findComposerRootStrict() || composer.closest?.('form') || composer.parentElement;
  const selector = '[data-composer-navigation-target="reasoning"]';
  const trigger = intelligencePickerCandidateRoots().some(root =>
    Array.from(root.querySelectorAll?.(selector) || []).some(element =>
      isVisible(element)
      && isComposerIntelligenceTriggerCandidate(element, composer, composerRoot)
      && element.closest?.('[data-composer-model-picker]')
      && Array.from(element.querySelectorAll('use')).some(use =>
        /#codex-icon-model-lock(?:-|$)/.test(use.getAttribute('href') || ''))
      && knownEffortId(intelligenceOptionFromElement(element).rawText) === 'instant'));
  if (!trigger) return null;
  const selectedEffort = { id: 'instant', label: 'Instant', kind: 'effort', selected: true };
  return { efforts: [selectedEffort], models: [], selectedEffort, selectedModel: null,
    modelTrigger: null, effortLocked: true, capturedAt: Date.now() };
}

function observedEffort(picker = null) {
  if (picker) {
    const slider = effortSliderOptions(picker);
    const options = slider.options.length ? slider.options : collectRadioOptions(effortOptionsRoot(picker), 'effort');
    const selected = options.find(option => option.selected);
    if (selected) return { id: selected.id, label: selected.label, kind: 'effort' };
  }
  const [first, second] = intelligencePickerTriggerCandidates();
  if (!first || (second && first.score === second.score)) return null;
  const descriptor = intelligenceOptionFromElement(first.element);
  const label = descriptor.rawText.split('\n').find((line) => knownEffortId(line));
  return label ? { id: knownEffortId(label), label, kind: 'effort' } : null;
}

function readObservedIntelligence() {
  const locked = lockedInstantState();
  if (locked) return { selectedEffort: locked.selectedEffort, selectedModel: null, modelRevision, effortLocked: true };
  const picker = visibleIntelligencePickerContent();
  const modelRoot = picker && (mountedEmbeddedModelView(picker) || visibleModelSubmenu(picker, modelSubmenuOpener(picker)));
  const model = modelRoot && DOM_PARSER.resolveCurrentModel(collectRadioOptions(modelRoot, 'model', { visibleOnly: false })).current;
  return {
    selectedEffort: observedEffort(picker),
    selectedModel: model ? { id: model.id, label: model.label } : null,
    modelRevision,
    effortLocked: false,
  };
}

function observeNativeIntelligence(event) {
  if (!event.isTrusted || (event.type === 'keydown' && !['Enter', ' ', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key))) return;
  const picker = visibleIntelligencePickerContent();
  if (!picker) return;
  const modelRoot = visibleModelSubmenu(picker, modelSubmenuOpener(picker));
  const modelOption = event.target?.closest?.('[role="menuitemradio"]');
  if (modelOption && modelRoot?.contains(modelOption) && modelOption.getAttribute('aria-checked') !== 'true'
    && (event.type === 'click' || ['Enter', ' '].includes(event.key))) {
    // The native menu may unmount on selection before its checked value
    // becomes observable. A real user choice authorizes one readback.
    modelRevision += 1;
  } else if (!picker.contains(event.target)) return;
  scheduleTabObservation?.('intelligence.native', 340);
}

async function selectEffortSliderOption(surface, option) {
  if (!surface || !option?.point) return false;
  const rectFor = (element) => {
    const rect = element?.getBoundingClientRect?.();
    return rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : null;
  };
  diagnostic('effort.slider.selection_geometry', {
    requested: option.id,
    point: option.point,
    root: rectFor(surface.root),
    slider: rectFor(surface.slider),
    control: rectFor(surface.control),
    visibleTicks: Array.from(surface.root?.querySelectorAll?.('span') || [])
      .filter((element) => element !== surface.slider && !element.children?.length && isVisible(element))
      .slice(0, 16).map(rectFor),
  });
  try { surface.root.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); } catch {}
  try { surface.root.focus?.({ preventScroll: true }); } catch {}
  dispatchSinglePointerClick(surface.root, { clientX: option.point.x, clientY: option.point.y });
  const selected = () => observedEffort(visibleIntelligencePickerContent())?.id === option.id;
  if (await waitForStableVisibleElement(() => selected() && surface.root, 400, 80)) return true;

  // Use keyboard navigation only if the pointer did not set the requested
  // value and the same slider is still available.
  if (surface.slider?.isConnected === false || !isVisible(surface.slider)) return false;
  const keyboardTarget = surface.slider || surface.root;
  try { keyboardTarget.focus?.({ preventScroll: true }); } catch {}
  const keys = ['Home', ...Array.from({ length: Math.max(0, Number(option.index) || 0) }, () => 'ArrowRight')];
  for (const key of keys) {
    try { keyboardTarget.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true })); } catch {}
    try { keyboardTarget.dispatchEvent(new KeyboardEvent('keyup', { key, code: key, bubbles: true, cancelable: true })); } catch {}
    // React can batch consecutive arrow events against the same slider value.
    // Let each step commit before sending the next one, especially for High.
    await delay(80);
  }
  return selected();
}

function visibleModelSubmenu(pickerContent, opener = null) {
  const embedded = visibleEmbeddedModelView(pickerContent);
  if (embedded) return embedded;
  const pickerMenu = pickerContent?.closest?.('[role="menu"]') || null;
  const controlledId = opener?.getAttribute?.('aria-controls') || '';
  const controlled = controlledId ? document.getElementById(controlledId) : null;
  if (controlled
    && isVisible(controlled)
    && isPrimaryChatSurfaceElement(controlled)
    && controlled.querySelector('[role="menuitemradio"]')) return controlled;

  const openerId = opener?.id || '';
  const menus = Array.from(document.querySelectorAll('[role="menu"]'))
    .filter((menu) => isVisible(menu)
      && isPrimaryChatSurfaceElement(menu)
      && menu !== pickerMenu
      && !pickerContent?.contains?.(menu)
      && menu.querySelector('[role="menuitemradio"]'));
  if (openerId) {
    const labelled = menus.find((menu) => menu.getAttribute('aria-labelledby') === openerId);
    if (labelled) return labelled;
  }
  return menus.find((menu) => /gpt|chatgpt|\bo\d\b|model|модел/i.test(visibleText(menu))) || menus[0] || null;
}

function modelSubmenuPoint(opener) {
  const rect = opener?.getBoundingClientRect?.() || { left: 0, top: 0, width: 0, height: 0 };
  return { clientX: rect.left + Math.max(1, rect.width / 2), clientY: rect.top + Math.max(1, rect.height / 2) };
}

function enterModelSubmenuHover(opener) {
  if (!opener) return;
  try { opener.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); } catch {}
  try { opener.focus?.({ preventScroll: true }); } catch {}
  const point = modelSubmenuPoint(opener);
  const PointerCtor = window.PointerEvent || window.MouseEvent;
  for (const type of ['pointerover', 'pointerenter', 'pointermove']) {
    try { opener.dispatchEvent(new PointerCtor(type, { bubbles: true, pointerType: 'mouse', isPrimary: true, ...point })); } catch {}
  }
  for (const type of ['mouseover', 'mouseenter', 'mousemove']) {
    try { opener.dispatchEvent(new MouseEvent(type, { bubbles: true, ...point })); } catch {}
  }
}

function maintainModelSubmenuHover(opener) {
  if (!opener) return;
  const point = modelSubmenuPoint(opener);
  const PointerCtor = window.PointerEvent || window.MouseEvent;
  try { opener.dispatchEvent(new PointerCtor('pointermove', { bubbles: true, pointerType: 'mouse', isPrimary: true, ...point })); } catch {}
  try { opener.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, ...point })); } catch {}
}

async function openModelSubmenu(pickerContent) {
  const opener = modelSubmenuOpener(pickerContent);
  if (!opener) return { submenu: null, opener: null };
  const trigger = intelligenceOptionFromElement(opener).rawText || '';
  diagnostic('model.submenu.search.started', { trigger });
  if (embeddedModelView(pickerContent)) {
    const existingEmbedded = visibleEmbeddedModelView(pickerContent);
    if (existingEmbedded) return { submenu: existingEmbedded, opener };
    diagnostic('model.submenu.activation', { method: 'embedded-view-toggle', trigger });
    try { opener.click(); } catch {}
    const embedded = await waitForStableVisibleElement(
      () => visibleEmbeddedModelView(pickerContent),
      INTELLIGENCE_UI_TIMING.submenuOpenWaitMs,
      INTELLIGENCE_UI_TIMING.submenuStableMs,
    );
    if (embedded) diagnostic('model.submenu.opened', { method: 'embedded-view-toggle', count: embedded.querySelectorAll?.('[role="menuitemradio"]').length || 0 });
    return { submenu: embedded, opener };
  }
  const existing = visibleModelSubmenu(pickerContent, opener);
  if (existing) {
    diagnostic('model.submenu.waiting', { method: 'already-open', timeoutMs: INTELLIGENCE_UI_TIMING.submenuStableMs + 300, stableMs: INTELLIGENCE_UI_TIMING.submenuStableMs });
    const stable = await waitForStableVisibleElement(
      () => visibleModelSubmenu(pickerContent, opener),
      INTELLIGENCE_UI_TIMING.submenuStableMs + 300,
      INTELLIGENCE_UI_TIMING.submenuStableMs,
    );
    if (stable) {
      diagnostic('model.submenu.opened', { method: 'already-open', count: stable.querySelectorAll?.('[role="menuitemradio"]').length || 0 });
      return { submenu: stable, opener };
    }
  }

  diagnostic('model.submenu.hover.started', { trigger });
  enterModelSubmenuHover(opener);
  await delay(INTELLIGENCE_UI_TIMING.submenuInitialHoverMs);
  const started = Date.now();
  diagnostic('model.submenu.waiting', { method: 'hover', timeoutMs: INTELLIGENCE_UI_TIMING.submenuOpenWaitMs, stableMs: INTELLIGENCE_UI_TIMING.submenuStableMs });
  for (;;) {
    const submenu = visibleModelSubmenu(pickerContent, opener);
    if (submenu) {
      const stable = await waitForStableVisibleElement(
        () => visibleModelSubmenu(pickerContent, opener),
        INTELLIGENCE_UI_TIMING.submenuStableMs + 400,
        INTELLIGENCE_UI_TIMING.submenuStableMs,
      );
      if (stable) {
        diagnostic('model.submenu.opened', { method: 'hover', elapsedMs: Date.now() - started, count: stable.querySelectorAll?.('[role="menuitemradio"]').length || 0 });
        return { submenu: stable, opener };
      }
    }
    if (Date.now() - started >= INTELLIGENCE_UI_TIMING.submenuOpenWaitMs) break;
    maintainModelSubmenuHover(opener);
    await delay(INTELLIGENCE_UI_TIMING.submenuPulseMs);
  }

  diagnostic('model.submenu.hover_timeout', { trigger });
  diagnostic('model.submenu.keyboard_retry', { trigger, elapsedMs: Date.now() - started });
  try { opener.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })); } catch {}
  const submenu = await waitForStableVisibleElement(
    () => visibleModelSubmenu(pickerContent, opener),
    900,
    INTELLIGENCE_UI_TIMING.submenuStableMs,
  );
  if (submenu) diagnostic('model.submenu.opened', { method: 'keyboard-arrow-right', count: submenu.querySelectorAll?.('[role="menuitemradio"]').length || 0 });
  return { submenu, opener };
}

function collectRadioOptions(root, kind, { visibleOnly = true } = {}) {
  if (!root?.querySelectorAll) return [];
  const seen = new Set();
  const elements = [];
  const descriptors = [];
  const candidates = Array.from(root.querySelectorAll('[role="menuitemradio"]'));
  for (const element of visibleOnly ? candidates.filter(isVisible) : candidates) {
    const descriptor = intelligenceOptionFromElement(element, { visibleOnly });
    const key = normalizeComparable(descriptor.rawText || descriptor.label);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    elements.push(element);
    descriptors.push(descriptor);
  }
  return DOM_PARSER.normalizeIntelligenceOptions(kind, descriptors)
    .map((option, index) => ({ ...option, element: elements[index] }));
}
async function waitForStableRadioOptions(rootGetter, kind, timeoutMs = 1_200) {
  const started = Date.now();
  diagnostic('intelligence.options.wait.started', { kind, timeoutMs });
  let lastSignature = '';
  let stableSince = 0;
  for (;;) {
    const root = typeof rootGetter === 'function' ? rootGetter() : rootGetter;
    const options = collectRadioOptions(root, kind);
    const signature = options.map((option) => `${option.id}|${option.label}|${option.selected ? 1 : 0}`).join('\n');
    if (options.length && signature === lastSignature) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince >= INTELLIGENCE_UI_TIMING.submenuStableMs) {
        diagnostic('intelligence.options.stable', { kind, count: options.length, elapsedMs: Date.now() - started });
        return options;
      }
    } else {
      lastSignature = signature;
      stableSince = options.length ? Date.now() : 0;
    }
    if (Date.now() - started >= timeoutMs) {
      diagnostic('intelligence.options.timeout', { kind, count: options.length, elapsedMs: Date.now() - started });
      return options;
    }
    await delay(90);
  }
}

function hasVisibleIntelligenceMenu() {
  if (visibleIntelligencePickerContent()) return true;
  return Array.from(document.querySelectorAll('[role="menu"]')).some((menu) => (
    isVisible(menu)
    && isPrimaryChatSurfaceElement(menu)
    && Boolean(menu.querySelector?.('[role="menuitemradio"]'))
  ));
}

async function closeIntelligenceMenus(beforeActive = null) {
  if (hasVisibleIntelligenceMenu()) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await delay(90);
    if (hasVisibleIntelligenceMenu()) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await delay(INTELLIGENCE_UI_TIMING.menuCloseSettleMs);
    }
  }
  try { beforeActive?.focus?.({ preventScroll: true }); } catch {}
}

async function readIntelligenceState({ includeModels = true, allowPartial = false } = {}) {
  const locked = lockedInstantState();
  if (locked) return locked;
  diagnostic('intelligence.state.read.started', { includeModels });
  const beforeActive = document.activeElement;
  let pickerContent = await openIntelligencePicker();
  if (!pickerContent) throw new Error('DOM_SCHEMA_CHANGED: intelligence picker content was not found.');

  try {
    const sliderEfforts = effortSliderOptions(pickerContent);
    const effortsWithElements = sliderEfforts.options.length
      ? sliderEfforts.options
      : collectRadioOptions(effortOptionsRoot(pickerContent), 'effort');
    if (!effortsWithElements.length) throw new Error('DOM_SCHEMA_CHANGED: intelligence effort options were not found.');
    const opener = modelSubmenuOpener(pickerContent);
    const triggerDescriptor = opener && !sliderEfforts.surface ? intelligenceOptionFromElement(opener) : null;
    let modelsWithElements = [];
    if (includeModels) {
      const mountedEmbedded = mountedEmbeddedModelView(pickerContent);
      if (mountedEmbedded) {
        modelsWithElements = collectRadioOptions(mountedEmbedded, 'model', { visibleOnly: false });
        if (modelsWithElements.length) {
          diagnostic('model.embedded.mounted_read', {
            count: modelsWithElements.length,
            active: mountedEmbedded.getAttribute?.('data-active') || '',
            inert: mountedEmbedded.hasAttribute?.('inert') || false,
          });
        }
      }

      if (!modelsWithElements.length && opener) {
        const opened = await openModelSubmenu(pickerContent);
        if (opened.submenu) {
          const submenuResolver = () => visibleModelSubmenu(pickerContent, opener) || opened.submenu;
          modelsWithElements = await waitForStableRadioOptions(submenuResolver, 'model');
          if (!modelsWithElements.length) {
            diagnostic('model.submenu.empty_retry', {
              trigger: triggerDescriptor?.rawText || '',
              action: 'read-only-hover-and-rescan',
            });
            // Give a late Radix/React mount one extra read-only window. Do not
            // activate or click the submenu opener again in this state read.
            maintainModelSubmenuHover(opener);
            await delay(INTELLIGENCE_UI_TIMING.verificationRetryMs);
            modelsWithElements = await waitForStableRadioOptions(submenuResolver, 'model');
          }
        }
      }
      if (!modelsWithElements.length && !allowPartial) throw new Error('DOM_SCHEMA_CHANGED: transient model submenu was not found or contained no models.');
    }

    const efforts = effortsWithElements.map(({ element, point, ...option }) => option);
    const rawModels = modelsWithElements.map(({ element, ...option }) => option);
    const modelState = DOM_PARSER.resolveCurrentModel(rawModels, triggerDescriptor);
    const selectedEffort = efforts.find((option) => option.selected) || null;
    diagnostic('intelligence.state.read', {
      efforts: efforts.map((option) => ({ id: option.id, label: option.label, selected: option.selected })),
      models: modelState.models.map((option) => ({ id: option.id, label: option.label, selected: option.selected, checked: option.checked })),
      selectedEffort: selectedEffort?.id || '',
      selectedModel: modelState.current?.label || '',
      modelTrigger: triggerDescriptor?.rawText || '',
    });
    return {
      efforts,
      models: modelState.models,
      selectedEffort,
      selectedModel: modelState.current,
      modelTrigger: modelState.trigger,
      capturedAt: Date.now(),
    };
  } finally {
    await closeIntelligenceMenus(beforeActive);
  }
}

async function trySelectIntelligenceOption(label, kind, request) {
  const desired = normalizeComparable(label);
  if (!desired) return { matched: false, clicked: false, alreadySelected: false };
  const locked = lockedInstantState();
  if (locked) {
    const matched = kind === 'effort' && desired === 'instant';
    return { matched, clicked: false, alreadySelected: matched,
      ...(matched ? { option: locked.selectedEffort } : {}), intelligence: locked };
  }
  diagnostic(`${kind}.selection.started`, { requestId: request?.requestId, kind, label });
  const beforeActive = document.activeElement;
  let pickerContent = await openIntelligencePicker();
  if (!pickerContent) {
    diagnostic(`${kind}.picker_not_found`, { requestId: request?.requestId, label });
    return { matched: false, clicked: false, alreadySelected: false };
  }

  let options = [];
  let modelOptionsRoot = null;
  try {
    if (kind === 'model') {
      const opened = await openModelSubmenu(pickerContent);
      modelOptionsRoot = () => visibleModelSubmenu(pickerContent, opened.opener) || opened.submenu;
      options = await waitForStableRadioOptions(modelOptionsRoot, 'model');
      if (!options.length) {
        diagnostic('model.selection.options_retry', { requestId: request?.requestId, label, reason: 'embedded-view-transition' });
        await closeIntelligenceMenus(beforeActive);
        await delay(INTELLIGENCE_UI_TIMING.verificationRetryMs);
        pickerContent = await openIntelligencePicker();
        const retried = pickerContent ? await openModelSubmenu(pickerContent) : { submenu: null, opener: null };
        modelOptionsRoot = () => visibleModelSubmenu(pickerContent, retried.opener) || retried.submenu;
        options = await waitForStableRadioOptions(modelOptionsRoot, 'model');
      }
    } else {
      const sliderEfforts = effortSliderOptions(pickerContent);
      options = sliderEfforts.options.length
        ? sliderEfforts.options
        : await waitForStableRadioOptions(effortOptionsRoot(pickerContent), 'effort', 900);
    }
    const candidate = options.find((option) => normalizeComparable(option.id) === desired || normalizeComparable(option.label) === desired)
      || options.find((option) => DOM_PARSER.intelligenceOptionMatches(option, label));
    if (!candidate) {
      diagnostic(`${kind}.option_not_found_scoped`, {
        requestId: request?.requestId,
        label,
        available: options.map((option) => ({ id: option.id, label: option.label, rawText: option.rawText })),
      });
      return { matched: false, clicked: false, alreadySelected: false };
    }
    if (candidate.selected) {
      diagnostic(`${kind}.selection.already_selected`, {
        requestId: request?.requestId,
        kind,
        label,
        matchedId: candidate.id,
        matchedLabel: candidate.label,
      });
      return { matched: true, clicked: false, alreadySelected: true, option: candidate,
        intelligence: readObservedIntelligence() };
    }

    await delay(INTELLIGENCE_UI_TIMING.beforeOptionClickMs);
    // The menu can re-render or finish applying a previous selection during the delay.
    let slider = null;
    if (modelOptionsRoot) {
      options = collectRadioOptions(modelOptionsRoot(), 'model');
    } else {
      const currentPicker = visibleIntelligencePickerContent();
      if (!currentPicker) return { matched: false, clicked: false, alreadySelected: false };
      slider = effortSliderOptions(currentPicker);
      options = slider.options.length ? slider.options : collectRadioOptions(effortOptionsRoot(currentPicker), 'effort');
    }
    const match = options.find(option => option.id === candidate.id);
    if (!match || match.element?.isConnected === false || match.element?.getAttribute?.('aria-disabled') === 'true') {
      return { matched: false, clicked: false, alreadySelected: false };
    }
    if (match.selected) {
      return { matched: true, clicked: false, alreadySelected: true, option: match, intelligence: readObservedIntelligence() };
    }
    diagnostic(`${kind}.selection.click`, {
      requestId: request?.requestId,
      kind,
      label,
      matchedId: match.id,
      matchedLabel: match.label,
    });
    if (match.point) await selectEffortSliderOption(slider.surface, match);
    else {
      match.element.click();
      await waitForStableVisibleElement(() => {
        const observed = readObservedIntelligence();
        const current = kind === 'model' ? observed.selectedModel : observed.selectedEffort;
        return current?.id === match.id && visibleIntelligencePickerContent();
      }, INTELLIGENCE_UI_TIMING.selectionSettleMs, 80);
    }
    diagnostic(`${kind}.selection.clicked`, {
      requestId: request?.requestId,
      kind,
      label,
      matchedId: match.id,
      matchedLabel: match.label,
      settleMs: INTELLIGENCE_UI_TIMING.selectionSettleMs,
    });
    return { matched: true, clicked: true, alreadySelected: false, option: match, intelligence: readObservedIntelligence() };
  } finally {
    await closeIntelligenceMenus(beforeActive);
  }
}
async function handleModelsList(payload) {
  try {
    const state = await readIntelligenceState({ includeModels: true, allowPartial: payload.allowPartial === true });
    send({ type: 'models.snapshot', commandId: payload.commandId, models: state.models, current: state.selectedModel, intelligence: state });
  } catch (err) {
    send({ type: 'command.error', commandId: payload.commandId, message: err.message || String(err) });
  }
}

async function handleEffortsList(payload) {
  try {
    const state = await readIntelligenceState({ includeModels: false });
    send({ type: 'efforts.snapshot', commandId: payload.commandId, efforts: state.efforts, current: state.selectedEffort, intelligence: state });
  } catch (err) {
    send({ type: 'command.error', commandId: payload.commandId, message: err.message || String(err) });
  }
}
    return Object.freeze({
      INTELLIGENCE_UI_TIMING,
      readIntelligenceState,
      lockedInstantState,
      readObservedIntelligence,
      observeNativeIntelligence,
      trySelectIntelligenceOption,
      handleModelsList,
      handleEffortsList,
      intelligencePickerTriggerCandidates,
      isComposerIntelligenceTriggerCandidate,
      intelligencePickerTriggerForContent,
      modelSubmenuOpener,
      effortSliderOptions,
      selectEffortSliderOption,
      visibleIntelligencePickerContent,
      waitForIntelligencePickerTriggerCandidates,
      openIntelligencePicker,
      openModelSubmenu,
    });
  }

  globalThis.ChatGptIntelligenceCommands = Object.freeze({ createIntelligenceCommands });
})();
