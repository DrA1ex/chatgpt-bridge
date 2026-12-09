export function setupNumberMode(input, onChange = () => {}) {
  const field = input.closest('[data-number-mode]');
  const wrap = input.closest('.loop-num-wrap');
  const buttons = [...field.querySelectorAll('[data-limit-mode]')];
  const badges = [...field.querySelectorAll('[data-limit-badge]')];
  let mode = buttons.find(button => button.getAttribute('aria-pressed') === 'true').dataset.limitMode;
  let available = true;

  function render(enabled = available) {
    available = enabled;
    wrap.hidden = mode !== 'limit';
    input.disabled = !available || wrap.hidden;
    for (const button of buttons) button.setAttribute('aria-pressed', String(mode === button.dataset.limitMode));
    for (const badge of badges) badge.hidden = mode !== badge.dataset.limitBadge;
  }

  function set(nextMode, limit) {
    mode = nextMode;
    if (limit !== undefined) input.value = limit;
    render();
  }

  for (const button of buttons) button.addEventListener('click', () => {
    set(button.dataset.limitMode);
    onChange();
    if (!input.disabled) input.focus();
  });
  render();
  return { set, render, get mode() { return mode; }, get value() { return mode === 'limit' ? input.valueAsNumber : 0; } };
}
