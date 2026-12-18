import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const FIXTURE = path.resolve('test/fixtures/chat-dom/captured/sidebar-exclusion/model-effort-surfaces.html');

function element({ surface = 'main', inTurn = false, signal = '', rect = null } = {}) {
  return {
    nodeType: 1,
    signal,
    parentElement: null,
    hasAttribute(name) { return name === 'aria-expanded'; },
    getAttribute(name) {
      if (name === 'aria-haspopup') return 'menu';
      if (name === 'aria-expanded') return 'false';
      if (name === 'aria-controls') return '';
      return '';
    },
    closest(selector) {
      if (selector === '[data-turn], [data-message-author-role]') return inTurn ? this : null;
      if (selector === 'form') return null;
      if (surface === 'sidebar' && /data-sidebar-item|sidebar-header|history|accounts-profile-button|scrolled-from-end/.test(selector)) return this;
      if (surface === 'panel' && selector.includes('chatgpt-bridge-panel-root')) return this;
      return null;
    },
    getBoundingClientRect() {
      return rect || { left: 0, right: 100, top: 0, bottom: 40, width: 100, height: 40 };
    },
  };
}

async function loadRuntime({
  roots,
  composer,
  composerRoot,
  documentQueries = {},
  delay = async () => {},
  isVisible = () => true,
  clock = Date,
}) {
  class TestEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  }
  const context = {
    Date: clock,
    Node: { ELEMENT_NODE: 1 },
    KeyboardEvent: TestEvent,
    MouseEvent: TestEvent,
    PointerEvent: TestEvent,
    window: {
      KeyboardEvent: TestEvent,
      MouseEvent: TestEvent,
      PointerEvent: TestEvent,
      getComputedStyle: () => ({ visibility: 'visible', display: 'block', contentVisibility: 'visible', opacity: '1' }),
    },
    document: {
      body: { nodeType: 1 },
      activeElement: null,
      querySelectorAll: documentQueries.querySelectorAll || (() => []),
      getElementById: documentQueries.getElementById || (() => null),
      dispatchEvent: () => true,
    },
    globalThis: null,
    console,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(await fs.readFile(path.resolve('tools/chrome-bridge-extension/content/domUtilities.js'), 'utf8'), context);
  vm.runInContext(await fs.readFile(path.resolve('tools/chrome-bridge-extension/artifactParserCore.js'), 'utf8'), context);
  vm.runInContext(await fs.readFile(path.resolve('tools/chrome-bridge-extension/domParserCore.js'), 'utf8'), context);
  vm.runInContext(await fs.readFile(path.resolve('tools/chrome-bridge-extension/content/intelligenceCommands.js'), 'utf8'), context);
  const commands = context.ChatGptIntelligenceCommands.createIntelligenceCommands({
    DOM_PARSER: context.ChatGptDomParserCore,
    buttonSignalText: (candidate) => candidate.signal,
    delay,
    diagnostic: () => {},
    findComposer: () => composer,
    findComposerRootStrict: () => composerRoot,
    isPrimaryChatSurfaceElement: context.ChatGptDomUtilities.isPrimaryChatSurfaceElement,
    isUsableButton: candidate => isVisible(candidate) && !candidate.disabled && candidate.getAttribute('aria-disabled') !== 'true',
    isVisible,
    normalizeComparable: (value) => String(value || '').toLowerCase().replace(/\s+/g, ''),
    normalizeText: (value) => String(value || '').trim(),
    send: () => {},
    unique: (values) => [...new Set(values)],
    visibleText: (candidate) => candidate.signal,
  });
  return { commands, context, utilities: context.ChatGptDomUtilities };
}

test('captured empty-home Russian fixture keeps localized effort and voice-only idle composer evidence', async () => {
  const html = await fs.readFile(path.resolve('test/fixtures/chat-dom/empty-home-effort-ru.html'), 'utf8');
  assert.match(html, /data-type="unified-composer"/);
  assert.match(html, />Высокий</);
  assert.match(html, /aria-label="Запустить голосовой режим"/);
  assert.match(html, /data-testid="composer-model-picker-slider-simple-view"/);
  assert.match(html, /role="slider"/);
  assert.equal((html.match(/class="effort-tick"/g) || []).length, 3);
  assert.doesNotMatch(html, /data-testid="send-button"/);
});

test('captured sidebar evidence keeps model and effort discovery on the composer surface', async () => {
  const html = await fs.readFile(FIXTURE, 'utf8');
  assert.match(html, /data-sidebar-item="true"/);
  assert.match(html, /data-turn="assistant"/);
  assert.match(html, /id="composer-intelligence"/);
  assert.match(html, /id="chatgpt-bridge-panel-root"/);
  assert.doesNotMatch(html, /Alexander|akoreshnyak|6a5c/i, 'Captured selector evidence must stay sanitized');

  const sidebar = element({ surface: 'sidebar', signal: 'Change model' });
  const messageAction = element({ inTurn: true, signal: 'Change model' });
  const bridgePanel = element({ surface: 'panel', signal: 'ChatGPT Bridge' });
  const composerTrigger = element({ signal: 'Instant', rect: { left: 300, right: 390, top: 700, bottom: 740, width: 90, height: 40 } });
  const composer = element({ rect: { left: 250, right: 900, top: 650, bottom: 750, width: 650, height: 100 } });
  const candidates = [sidebar, messageAction, bridgePanel, composerTrigger];
  const composerRoot = {
    nodeType: 1,
    parentElement: null,
    contains: (candidate) => candidate === composerTrigger || candidate === composer,
    querySelectorAll: () => candidates,
  };
  composer.parentElement = composerRoot;
  composer.closest = (selector) => selector === 'form' ? composerRoot : null;

  const { commands, utilities } = await loadRuntime({ roots: [composerRoot], composer, composerRoot });
  assert.equal(utilities.isPrimaryChatSurfaceElement(sidebar), false);
  assert.equal(utilities.isPrimaryChatSurfaceElement(bridgePanel), false);
  assert.equal(utilities.isPrimaryChatSurfaceElement(composerTrigger), true);

  const discovered = commands.intelligencePickerTriggerCandidates();
  assert.deepEqual(Array.from(discovered, (item) => String(item.signal)), ['Instant']);
  assert.equal(commands.isComposerIntelligenceTriggerCandidate(messageAction, composer, composerRoot), false);
});

test('current Radix intelligence menu is discovered through its composer trigger without the legacy test id', async () => {
  const composer = element({ rect: { left: 250, right: 900, top: 650, bottom: 750, width: 650, height: 100 } });
  const trigger = element({ signal: 'High', rect: { left: 300, right: 390, top: 700, bottom: 740, width: 90, height: 40 } });
  trigger.id = 'radix-effort-trigger';
  trigger.getAttribute = (name) => {
    if (name === 'aria-haspopup') return 'menu';
    if (name === 'aria-expanded') return 'true';
    if (name === 'aria-controls') return '';
    return '';
  };
  const radio = element({ signal: 'High' });
  radio.getAttribute = (name) => name === 'role' ? 'menuitemradio' : name === 'aria-checked' ? 'true' : '';
  const model = element({ signal: 'GPT-5.6 Sol' });
  model.getAttribute = (name) => name === 'role' ? 'menuitem' : name === 'aria-haspopup' ? 'menu' : '';
  model.hasAttribute = (name) => name === 'data-has-submenu';
  const menu = element({ signal: 'Intelligence High GPT-5.6 Sol' });
  menu.getAttribute = (name) => {
    if (name === 'role') return 'menu';
    if (name === 'data-state') return 'open';
    if (name === 'aria-labelledby') return trigger.id;
    return '';
  };
  menu.querySelector = (selector) => selector === '[role="menuitemradio"]' ? radio
    : selector === '[role="menuitem"][data-has-submenu], [role="menuitem"][aria-haspopup="menu"]' ? model
      : null;
  menu.querySelectorAll = (selector) => selector === '[role="menuitemradio"]' ? [radio] : [];
  menu.closest = (selector) => selector === '[role="menu"]' ? menu : null;

  const composerRoot = {
    nodeType: 1,
    parentElement: null,
    contains: (candidate) => candidate === trigger || candidate === composer,
    querySelectorAll: () => [trigger],
  };
  composer.parentElement = composerRoot;
  composer.closest = (selector) => selector === 'form' ? composerRoot : null;

  const { commands } = await loadRuntime({
    roots: [composerRoot],
    composer,
    composerRoot,
    documentQueries: {
      querySelectorAll: (selector) => selector.includes('[role="menu"]') ? [menu] : [],
      getElementById: (id) => id === trigger.id ? trigger : null,
    },
  });

  assert.equal(commands.visibleIntelligencePickerContent(), menu);
});

test('empty-home Russian effort pill is recognized as the current slider trigger', async () => {
  const composer = element({ rect: { left: 250, right: 900, top: 650, bottom: 750, width: 650, height: 100 } });
  const trigger = element({ signal: 'Высокий', rect: { left: 700, right: 790, top: 700, bottom: 740, width: 90, height: 40 } });
  trigger.id = 'radix-empty-home-effort';
  trigger.getAttribute = (name) => {
    if (name === 'aria-haspopup') return 'menu';
    if (name === 'aria-expanded') return 'true';
    return '';
  };
  trigger.querySelectorAll = () => [];
  const slider = element();
  const menu = element({ signal: 'Power' });
  menu.getAttribute = (name) => name === 'role' ? 'menu' : '';
  menu.querySelector = (selector) => (
    selector === '[role="slider"], [data-testid="composer-model-picker-slider-simple-view"]' ? slider : null
  );
  menu.closest = (selector) => selector === '[role="menu"]' ? menu : null;

  const composerRoot = {
    nodeType: 1,
    parentElement: null,
    contains: (candidate) => candidate === trigger || candidate === composer,
    querySelectorAll: () => [trigger],
  };
  composer.parentElement = composerRoot;
  composer.closest = (selector) => selector === 'form' ? composerRoot : null;

  const { commands } = await loadRuntime({
    roots: [composerRoot],
    composer,
    composerRoot,
    documentQueries: {
      querySelectorAll: (selector) => selector.includes('[role="menu"]') ? [menu] : [],
      getElementById: () => null,
    },
  });

  const candidates = commands.intelligencePickerTriggerCandidates();
  assert.equal(candidates[0]?.element, trigger);
  assert.equal(commands.visibleIntelligencePickerContent(), menu);
  assert.equal(commands.intelligencePickerTriggerForContent(menu), trigger);
});

test('empty-home English effort pill is recognized without legacy effort test ids', async () => {
  const composer = element({ rect: { left: 250, right: 900, top: 650, bottom: 750, width: 650, height: 100 } });
  const trigger = element({ signal: 'High', rect: { left: 700, right: 790, top: 700, bottom: 740, width: 90, height: 40 } });
  trigger.getAttribute = (name) => {
    if (name === 'aria-haspopup') return 'menu';
    if (name === 'aria-expanded') return 'false';
    return '';
  };
  trigger.querySelectorAll = () => [];

  const composerRoot = {
    nodeType: 1,
    parentElement: null,
    contains: (candidate) => candidate === trigger || candidate === composer,
    querySelectorAll: () => [trigger],
  };
  composer.parentElement = composerRoot;
  composer.closest = (selector) => selector === 'form' ? composerRoot : null;

  const { commands } = await loadRuntime({ roots: [composerRoot], composer, composerRoot });
  const candidates = commands.intelligencePickerTriggerCandidates();
  assert.equal(candidates[0]?.element, trigger);
  assert.ok(candidates[0]?.score >= 70);
});

test('current slider picker finds the embedded model-view toggle without submenu attributes', async () => {
  const composer = element();
  const composerRoot = { nodeType: 1, parentElement: null, contains: () => true, querySelectorAll: () => [] };
  const advancedView = element();
  const powerControl = element({ signal: 'Power' });
  powerControl.hasAttribute = () => false;
  powerControl.querySelector = (selector) => selector === '[role="slider"]' ? element() : null;
  const viewToggle = element({ signal: 'High' });
  viewToggle.hasAttribute = (name) => name === 'aria-expanded';
  viewToggle.getAttribute = (name) => name === 'aria-expanded' ? 'false' : '';
  viewToggle.querySelector = () => null;
  const picker = element();
  picker.querySelector = (selector) => selector === '[data-testid="composer-model-picker-slider-advanced-view"]' ? advancedView : null;
  picker.querySelectorAll = (selector) => selector === '[role="menuitem"]' ? [powerControl, viewToggle] : [];

  const { commands } = await loadRuntime({ roots: [composerRoot], composer, composerRoot });
  assert.equal(commands.modelSubmenuOpener(picker), viewToggle);

  const reset = element({ signal: 'Сбросить настройки' });
  viewToggle.hasAttribute = () => false;
  viewToggle.getAttribute = (name) => name === 'aria-label' ? 'Выбрать модель' : '';
  reset.querySelector = () => null;
  picker.querySelectorAll = (selector) => selector === '[role="menuitem"]' ? [powerControl, viewToggle, reset] : [];
  assert.equal(commands.modelSubmenuOpener(picker), viewToggle);
});

test('High slider selection waits for each keyboard step to commit', async () => {
  let renderedIndex = 0;
  let pendingIndex = null;
  const slider = element();
  slider.dispatchEvent = (event) => {
    if (event.type !== 'keydown') return true;
    if (event.key === 'Home') pendingIndex = 0;
    if (event.key === 'ArrowRight') pendingIndex = Math.min(2, renderedIndex + 1);
    return true;
  };
  const root = element();
  root.querySelectorAll = () => [];
  const { commands } = await loadRuntime({
    roots: [],
    composer: element(),
    composerRoot: element(),
    delay: async () => { if (pendingIndex !== null) { renderedIndex = pendingIndex; pendingIndex = null; } },
  });
  await commands.selectEffortSliderOption({ root, slider, control: root }, {
    id: 'high', index: 2, point: { x: 90, y: 12 },
  });
  assert.equal(renderedIndex, 2);
});

test('startup discovery waits for the intelligence control instead of opening an earlier attachment menu', async () => {
  const composer = element({ rect: { left: 250, right: 900, top: 650, bottom: 750, width: 650, height: 100 } });
  const attachment = element({ signal: 'Add files', rect: { left: 250, right: 290, top: 700, bottom: 740, width: 40, height: 40 } });
  const effort = element({ signal: 'High', rect: { left: 300, right: 390, top: 700, bottom: 740, width: 90, height: 40 } });
  let scans = 0;
  const composerRoot = {
    nodeType: 1,
    parentElement: null,
    contains: (candidate) => [composer, attachment, effort].includes(candidate),
    querySelectorAll: () => (++scans < 2 ? [attachment] : [attachment, effort]),
  };
  composer.parentElement = composerRoot;
  composer.closest = (selector) => selector === 'form' ? composerRoot : null;

  const { commands } = await loadRuntime({ roots: [composerRoot], composer, composerRoot });
  const candidates = await commands.waitForIntelligencePickerTriggerCandidates(500);

  assert.equal(candidates[0].element, effort);
  assert.ok(scans >= 2);
});

async function checkRadixPickerActivation({ background = false, opensDuringPause = false } = {}) {
  const composer = element({ rect: { left: 250, right: 900, top: 650, bottom: 750, width: 650, height: 100 } });
  const trigger = element({ signal: 'High', rect: { left: 300, right: 390, top: 700, bottom: 740, width: 90, height: 40 } });
  trigger.id = 'radix-effort-trigger';
  let opened = false;
  let clicked = false;
  let syntheticActivations = 0;
  let now = 100;
  trigger.getAttribute = (name) => {
    if (name === 'aria-haspopup') return 'menu';
    if (name === 'aria-expanded') return opened ? 'true' : 'false';
    return '';
  };
  trigger.click = () => { clicked = true; opened = !background && !opensDuringPause; };
  trigger.dispatchEvent = () => { syntheticActivations += 1; };
  const radio = element({ signal: 'High' });
  const model = element({ signal: 'GPT-5.6 Sol' });
  const menu = element({ signal: 'High GPT-5.6 Sol' });
  menu.getAttribute = (name) => name === 'aria-labelledby' ? trigger.id : '';
  menu.querySelector = (selector) => selector === '[role="menuitemradio"]' ? radio
    : selector === '[role="menuitem"][data-has-submenu], [role="menuitem"][aria-haspopup="menu"]' ? model
      : null;

  const composerRoot = {
    nodeType: 1,
    parentElement: null,
    contains: (candidate) => candidate === trigger || candidate === composer,
    querySelectorAll: () => [trigger],
  };
  composer.parentElement = composerRoot;
  composer.closest = (selector) => selector === 'form' ? composerRoot : null;

  const { commands } = await loadRuntime({
    roots: [composerRoot],
    composer,
    composerRoot,
    ...(background || opensDuringPause ? {
      clock: { now: () => now },
      delay: async ms => {
        now += background ? 1_400 : ms;
        if (clicked && (background || ms === 240)) opened = true;
      },
    } : {}),
    documentQueries: {
      querySelectorAll: (selector) => selector.includes('[role="menu"]') && opened ? [menu] : [],
      getElementById: (id) => id === trigger.id ? trigger : null,
    },
  });

  assert.equal(await commands.openIntelligencePicker(), menu);
  assert.equal(opened, true);
  assert.equal(syntheticActivations, 0);
}

test('current Radix trigger opens through HTMLElement click before synthetic pointer fallbacks', async () => {
  await checkRadixPickerActivation();
});

test('intelligence picker confirms an observed menu when the background tab delivers its next timer late', async () => {
  await checkRadixPickerActivation({ background: true });
});

test('a late picker opening during backoff prevents a second activation', async () => {
  await checkRadixPickerActivation({ opensDuringPause: true });
});

test('a lone attachment menu cannot be activated as an intelligence picker after timeout', async () => {
  let now = 0;
  const attachment = element({ signal: 'Add files' });
  let attempts = 0;
  attachment.click = () => { attempts++; };
  attachment.dispatchEvent = () => { attempts++; };
  const composerRoot = { contains: () => true, querySelectorAll: () => [attachment] };
  const { commands } = await loadRuntime({
    composer: element(), composerRoot, clock: { now: () => now },
    delay: async ms => { now += ms; },
  });
  assert.equal(await commands.openIntelligencePicker(), null);
  assert.equal(attempts, 0);
});

async function assertReadsMountedInactiveModelView({ tagged, currentIndex, maxIndex = 2, expectedEffort, verifyPointer = false, lateSelection = false }) {
  const composer = element({ rect: { left: 250, right: 900, top: 650, bottom: 750, width: 650, height: 100 } });
  const trigger = element({ signal: 'Высокий', rect: { left: 700, right: 790, top: 700, bottom: 740, width: 90, height: 40 } });
  trigger.id = 'radix-intelligence-trigger';
  trigger.innerText = 'Высокий';
  trigger.textContent = 'Высокий';
  trigger.getAttribute = (name) => {
    if (name === 'aria-haspopup') return 'menu';
    if (name === 'aria-expanded') return 'true';
    return '';
  };

  const toggle = element({ signal: 'Высокий' });
  toggle.innerText = 'Высокий';
  toggle.textContent = 'Высокий';
  toggle.hasAttribute = (name) => tagged && name === 'aria-expanded';
  toggle.getAttribute = (name) => {
    if (name === 'aria-label') return 'Выбрать модель';
    return tagged && name === 'aria-expanded' ? 'false' : '';
  };
  let toggleClicks = 0;
  toggle.click = () => { toggleClicks += 1; };
  toggle.querySelector = () => null;

  function radio(label, selected, annotation = '') {
    const item = element({ signal: label });
    item.hidden = true;
    item.innerText = [label, annotation].filter(Boolean).join('\n');
    item.textContent = item.innerText;
    item.children = [label, annotation].filter(Boolean).map((textContent) => ({ textContent, hidden: true }));
    item.querySelectorAll = () => item.children;
    item.closest = (selector) => selector === '[data-active]' ? advanced : null;
    item.getAttribute = (name) => {
      if (name === 'aria-checked') return selected ? 'true' : 'false';
      if (name === 'data-state') return selected ? 'checked' : 'unchecked';
      return '';
    };
    return item;
  }

  const sol = radio('GPT-5.6 Sol', true);
  const legacy = radio('GPT-5.5', false, 'Будет недоступна с 23 декабря');
  const advanced = element();
  advanced.hidden = true;
  advanced.hasAttribute = (name) => name === 'inert';
  advanced.getAttribute = (name) => name === 'data-active' ? 'false' : '';
  advanced.querySelector = (selector) => selector === '[role="menuitemradio"]' ? sol : null;
  advanced.querySelectorAll = (selector) => selector === '[role="menuitemradio"]' ? [sol, legacy] : [];

  const slider = element();
  slider.hidden = !tagged;
  slider.getAttribute = (name) => {
    if (name === 'aria-valuenow') return String(currentIndex);
    if (name === 'aria-valuemin') return tagged ? '' : '0';
    if (name === 'aria-valuemax') return tagged ? '' : String(maxIndex);
    if (name === 'role') return 'slider';
    return '';
  };
  slider.closest = (selector) => selector === '[aria-disabled]' ? sliderRoot
    : selector === '[role="menuitem"]' ? sliderControl
      : null;
  const ticks = [0, 1, 2].map((index) => {
    const tick = element({ rect: {
      left: 10 + (index * 40), right: 14 + (index * 40),
      top: 10, bottom: 14, width: 4, height: 4,
    } });
    tick.children = [];
    return tick;
  });
  const sliderRoot = element({ rect: { left: 0, right: 100, top: 0, bottom: 24, width: 100, height: 24 } });
  sliderRoot.querySelectorAll = (selector) => selector === 'span' ? ticks : [];
  let sliderClicks = 0;
  sliderRoot.dispatchEvent = (event) => {
    if (event.type === 'click') {
      sliderClicks += 1;
      currentIndex = 2;
    }
    return true;
  };
  slider.dispatchEvent = () => assert.fail('The confirmed pointer selection must not send keyboard events');
  const sliderControl = element({ signal: 'Power' });
  sliderControl.querySelector = (selector) => selector === '[role="slider"]' ? slider : null;
  const simple = element();
  simple.querySelector = (selector) => selector === '[role="slider"]' ? slider : null;

  const picker = element({ signal: 'Высокий Power GPT-5.6 Sol GPT-5.5' });
  picker.children = [];
  picker.contains = (candidate) => candidate === advanced;
  picker.getAttribute = (name) => name === 'role' ? 'group' : '';
  picker.querySelector = (selector) => {
    if (selector === '[data-testid="composer-model-picker-slider-advanced-view"]') return tagged ? advanced : null;
    if (selector === '[data-testid="composer-model-picker-slider-simple-view"]') return tagged ? simple : null;
    if (selector === '[role="slider"][aria-valuemin][aria-valuemax]') return slider;
    if (selector === '[role="menuitemradio"]') return sol;
    return null;
  };
  picker.querySelectorAll = (selector) => {
    if (selector === '[role="menuitem"]') return [toggle, sliderControl];
    if (selector === '[role="menuitemradio"]') return [sol, legacy];
    return [];
  };
  picker.closest = (selector) => selector === '[role="menu"]' ? menu : null;

  const menu = element({ signal: picker.signal });
  menu.contains = picker.contains;
  menu.querySelectorAll = picker.querySelectorAll;
  menu.getAttribute = (name) => {
    if (name === 'role') return 'menu';
    if (name === 'aria-labelledby') return trigger.id;
    return '';
  };
  menu.querySelector = (selector) => {
    if (selector.includes('[role="slider"]')) return slider;
    return picker.querySelector(selector);
  };

  const composerRoot = {
    nodeType: 1,
    parentElement: null,
    contains: (candidate) => candidate === trigger || candidate === composer,
    querySelectorAll: () => [trigger],
  };
  composer.parentElement = composerRoot;
  composer.closest = (selector) => selector === 'form' ? composerRoot : null;

  let selecting = false;
  let waitCount = 0;
  const { commands } = await loadRuntime({
    roots: [composerRoot],
    composer,
    composerRoot,
    delay: async () => {
      if (selecting && ++waitCount === 2) currentIndex = 2;
    },
    isVisible: (candidate) => !candidate?.hidden,
    documentQueries: {
      querySelectorAll: (selector) => {
        if (selector === '[data-testid="composer-intelligence-picker-content"]') return tagged ? [picker] : [];
        if (selector.includes('[role="menu"]')) return [menu];
        return [];
      },
      getElementById: (id) => id === trigger.id ? trigger : null,
    },
  });

  const state = await commands.readIntelligenceState({ includeModels: true });
  assert.deepEqual(Array.from(state.models, (model) => model.label), ['GPT-5.6 Sol', 'GPT-5.5']);
  assert.equal(state.models[1].annotation, 'Будет недоступна с 23 декабря');
  assert.equal(state.selectedModel?.label, 'GPT-5.6 Sol');
  const expectedOptions = ['instant', 'medium', 'high', 'xhigh'].slice(0, maxIndex + 1);
  assert.deepEqual(Array.from(state.efforts, (effort) => effort.id), expectedOptions);
  assert.equal(state.selectedEffort?.id, expectedEffort);
  assert.equal(toggleClicks, 0, 'read-only model discovery must not open an already mounted inactive advanced view');
  if (lateSelection) {
    selecting = true;
    const result = await commands.trySelectIntelligenceOption('high', 'effort', {});
    assert.equal(result.alreadySelected, true);
    assert.equal(sliderClicks, 0);
  }
  if (verifyPointer) {
    const option = commands.effortSliderOptions(menu).options.find(entry => entry.id === 'high');
    assert.equal(await commands.selectEffortSliderOption({ root: sliderRoot, slider, control: sliderControl }, option), true);
    assert.equal(sliderClicks, 1);
    assert.equal(commands.readObservedIntelligence().selectedEffort.id, 'high');
  }
}

test('model listing reads mounted inactive advanced-view options without opening it', async () => {
  await assertReadsMountedInactiveModelView({ tagged: true, currentIndex: 2, expectedEffort: 'high' });
});

test('a late effort selection is observed without clicking the slider again', async () => {
  await assertReadsMountedInactiveModelView({ tagged: false, currentIndex: 1, expectedEffort: 'medium', lateSelection: true });
});

test('the composer picker reads the ARIA effort and mounted models without test IDs', async () => {
  await assertReadsMountedInactiveModelView({ tagged: false, currentIndex: 1, expectedEffort: 'medium' });
});

test('a four-position ARIA range exposes Extra High without test IDs', async () => {
  await assertReadsMountedInactiveModelView({ tagged: false, currentIndex: 3, maxIndex: 3, expectedEffort: 'xhigh' });
});

test('one confirmed pointer selection updates the observed effort without a keyboard replay', async () => {
  await assertReadsMountedInactiveModelView({ tagged: false, currentIndex: 1, expectedEffort: 'medium', verifyPointer: true });
});

test('locked Instant ignores stale medium effort and never activates picker', async () => {
  const composer = element();
  const trigger = element({ signal: 'Instant' });
  let locked = true;
  let clicks = 0;
  trigger.textContent = 'Instant';
  trigger.disabled = true;
  trigger.click = () => { clicks += 1; };
  trigger.getAttribute = name => ({
    'aria-haspopup': 'menu',
    'data-composer-navigation-target': 'reasoning',
    'data-selected-reasoning-effort': 'medium',
  }[name] || '');
  trigger.closest = selector => selector === '[data-composer-model-picker]' ? trigger : null;
  trigger.querySelectorAll = selector => selector === 'use' && locked
    ? [{ getAttribute: name => name === 'href' ? '/icons.svg#codex-icon-model-lock-light-16' : '' }] : [];
  const decoy = element({ surface: 'sidebar', signal: 'Instant' });
  decoy.getAttribute = trigger.getAttribute;
  decoy.closest = selector => selector === '[data-composer-model-picker]' ? decoy : (
    /data-sidebar-item|sidebar-header|history/.test(selector) ? decoy : null
  );
  decoy.querySelectorAll = () => [{ getAttribute: () => '/icons.svg#codex-icon-model-lock-light-16' }];
  const composerRoot = {
    nodeType: 1, parentElement: null,
    contains: candidate => [composer, trigger].includes(candidate),
    querySelectorAll: () => [decoy, trigger],
  };
  composer.parentElement = composerRoot;
  const { commands, context } = await loadRuntime({ roots: [composerRoot], composer, composerRoot });
  const state = await commands.readIntelligenceState();
  assert.equal(state.effortLocked, true);
  assert.equal(state.selectedEffort.id, 'instant');
  assert.deepEqual(Array.from(state.efforts, option => option.id), ['instant']);
  assert.equal(commands.readObservedIntelligence().selectedEffort.id, 'instant');
  const instant = await commands.trySelectIntelligenceOption('instant', 'effort', {});
  assert.equal(instant.alreadySelected, true);
  assert.equal(instant.clicked, false);
  assert.equal((await commands.trySelectIntelligenceOption('high', 'effort', {})).matched, false);
  assert.equal(clicks, 0);
  vm.runInContext(await fs.readFile('tools/chrome-bridge-extension/content/requestPreparation.js', 'utf8'), context);
  const preparation = context.ChatGptRequestPreparation.createRequestPreparation({
    lockedInstantState: commands.lockedInstantState,
    trySelectIntelligenceOption: () => assert.fail('must not try to open or change a locked picker'),
    readIntelligenceState: () => assert.fail('must not open the picker to verify Instant'),
  });
  const request = { requestId: 'locked-test' };
  const applied = await preparation.applyModelOptions({ effort: 'Instant' }, request);
  assert.equal(applied.effortApplied, true);
  assert.equal(applied.intelligence.selectedEffort.id, 'instant');
  for (const options of [{}, { effort: 'high' }, { model: 'gpt-test', effort: 'instant' }]) {
    await assert.rejects(preparation.applyModelOptions(options, request), {
      code: 'INSTANT_ONLY', provenNotExecuted: true,
    });
  }
  locked = false;
  assert.equal(commands.lockedInstantState(), null);
  assert.equal(await preparation.applyModelOptions({}, request), undefined);
});
