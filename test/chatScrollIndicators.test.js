import test from 'node:test';
import assert from 'node:assert/strict';
import { setupScrollIndicators } from '../tools/codex-chat-ui/ui-core.js';

test('scrolling reveals only the moving pane and each indicator hides after its last scroll', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let dispatch;
  const root = {
    addEventListener(type, handler, options) {
      // Element scroll events do not bubble.
      if (type === 'scroll' && options.capture) dispatch = target => handler({ target });
    },
  };
  setupScrollIndicators(root);
  const transcript = { dataset: {} };
  const sidebar = { dataset: {} };
  const visible = pane => Object.hasOwn(pane.dataset, 'scrolling');
  dispatch(root);
  dispatch(transcript);
  assert.ok(visible(transcript));
  assert.ok(!visible(sidebar));
  t.mock.timers.tick(250);
  dispatch(sidebar);
  t.mock.timers.tick(250);
  dispatch(transcript);
  t.mock.timers.tick(400);
  assert.ok(visible(transcript));
  assert.ok(!visible(sidebar));
  t.mock.timers.tick(500);
  assert.ok(!visible(transcript));
});
