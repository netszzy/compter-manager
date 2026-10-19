// 逐字确认框：计划、回滚、一键修复与提权采集共用。只负责输入、错误位与回车提交，
// 按钮何时禁用/如何执行仍由调用方决定。
export function createConfirmBox({ h, id, label, phrase, hint = true, help, extra, onInput, onEnter }) {
  const input = h('input', { class: 'input', id, autocomplete: 'off', spellcheck: 'false' });
  const err = h('div', { class: 'field-error', hidden: true });
  const valid = () => input.value === phrase;
  const clearError = () => { err.hidden = true; err.textContent = ''; };
  input.addEventListener('input', () => {
    clearError();
    if (onInput) onInput(input.value, valid());
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && valid() && onEnter) { e.preventDefault(); onEnter(); }
  });
  const node = h('div', { class: 'confirm-box' },
    h('label', { class: 'field-label', for: id }, label),
    hint ? h('div', { class: 'small sub' }, '请逐字输入：', h('span', { class: 'phrase' }, phrase)) : null,
    h('div', { class: 'field' }, input, err),
    help ? h('div', { class: 'field-help' }, help) : null,
    extra || null);
  return {
    node, input, err, valid, clearError,
    setError(message) { err.hidden = !message; err.textContent = message || ''; },
  };
}
