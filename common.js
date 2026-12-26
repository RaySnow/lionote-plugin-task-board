import { icon } from './icons.js';

const $ = id => document.getElementById(id);
const tr = (zh, en) => /^en(?:[-_]|$)/i.test(document.documentElement.lang) ? en : zh;

// 旧列没有状态字段。仅在渲染和编辑时推断，保留原数据与用户自定义列名。
export function columnStatus(column) {
  if (['todo', 'doing', 'done'].includes(column.status)) return column.status;
  const name = column.title.trim().toLowerCase();
  if (name === '完成' || name === '已完成' || name === 'done') return 'done';
  if (name === '进行中' || name === 'in progress') return 'doing';
  return 'todo';
}
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const ctl = (tag, text = '') => Object.assign(document.createElement(tag), {textContent: text});

function action(parent, label, fn, symbol, style = '') {
  const button = ctl('button', style === 'icon-button' ? '' : label);
  button.type = 'button';
  button.className = style;
  if (symbol) button.prepend(icon(symbol));
  button.title = label;
  button.setAttribute('aria-label', label);
  button.onclick = () => Promise.resolve().then(fn).catch(report);
  parent.append(button);
  return button;
}

function report(error) {
  $('status').setAttribute('role', 'alert');
  $('status').textContent = error?.message || String(error);
}

function select(parent, label, options, value, change) {
  const input = document.createElement('select');
  input.setAttribute('aria-label', label);
  for (const [id, name] of options) input.add(new Option(name, id));
  input.value = value ?? '';
  if (change) input.onchange = () => Promise.resolve().then(() => change(input.value)).catch(report);
  parent.append(input);
  return input;
}

// 菜单独立于可滚动的工具栏。关闭时解绑监听，避免重绘后留下失效的浮层。
let dismiss;
function popover(parent, label, symbol, populate, style = 'icon-button') {
  const trigger = action(parent, label, () => {
    if (trigger.getAttribute('aria-expanded') === 'true') return dismiss();
    dismiss?.();
    const panel = ctl('div');
    panel.className = 'popover';
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-label', label);
    const listeners = new AbortController();
    const options = {signal: listeners.signal};
    dismiss = () => {
      listeners.abort();
      panel.remove();
      trigger.setAttribute('aria-expanded', 'false');
      dismiss = null;
      if (trigger.isConnected) trigger.focus({preventScroll: true});
    };
    populate(panel, dismiss);
    document.body.append(panel);
    trigger.setAttribute('aria-expanded', 'true');
    function position() {
      const rect = trigger.getBoundingClientRect();
      const {width, height} = panel.getBoundingClientRect();
      const below = rect.bottom + 6;
      const above = rect.top - height - 6;
      const top = below + height > innerHeight - 8 && above >= 8 ? above : below;
      panel.style.left = Math.max(8, Math.min(rect.right, innerWidth - 8) - width) + 'px';
      panel.style.top = Math.max(8, Math.min(top, innerHeight - height - 8)) + 'px';
      // 字号增大或可用高度缩小时，确保当前控件仍可见。
      const focus = document.activeElement;
      if (panel.contains(focus)) {
        const item = focus.getBoundingClientRect();
        const bounds = panel.getBoundingClientRect();
        if (item.bottom > bounds.bottom) panel.scrollTop += item.bottom - bounds.bottom + 4;
        else if (item.top < bounds.top) panel.scrollTop -= bounds.top - item.top + 4;
      }
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    observer.observe(trigger);
    listeners.signal.addEventListener('abort', () => observer.disconnect());
    const outside = event => {
      if (!panel.contains(event.target) && !trigger.contains(event.target)) dismiss();
    };
    document.addEventListener('pointerdown', outside, options);
    document.addEventListener('focusin', outside, options);
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        dismiss();
      }
    }, options);
    window.addEventListener('resize', position, options);
    window.addEventListener('lionote-theme', position, options);
    document.addEventListener('scroll', event => {
      if (!panel.contains(event.target)) position();
    }, {...options, capture: true});
    panel.querySelector('button, select')?.focus();
  }, symbol, style);
  trigger.setAttribute('aria-expanded', 'false');
  return trigger;
}

// 保持原对话框直到异步操作结束。返回 false 或出错时，输入、选择和焦点仍在原处。
function form(title, fields, submit, {extra, remove, description, danger, closeOnly, confirmLabel} = {}) {
  return new Promise(resolve => {
    const modal = ctl('dialog');
    const body = ctl('form');
    modal.append(body);
    const heading = ctl('h2', title);
    heading.id = uid();
    modal.setAttribute('aria-labelledby', heading.id);
    body.append(heading);
    if (description) body.append(ctl('p', description));
    const inputs = {};
    function appendField(parent, field) {
      const label = ctl('label', field.label);
      const input = field.options
        ? select(label, field.label, field.options, field.value)
        : ctl(field.type === 'textarea' ? 'textarea' : 'input');
      if (!field.options) {
        if (field.type === 'date') {
          input.type = 'date';
          input.max = '9999-12-31';
        }
        input.placeholder = field.placeholder ?? '';
        input.value = field.value ?? '';
        label.append(input);
      }
      input.required = !!field.required;
      inputs[field.key] = input;
      parent.append(label);
    }
    for (const field of fields) {
      if (Array.isArray(field)) {
        const row = ctl('div');
        row.className = 'field-row';
        for (const item of field) appendField(row, item);
        body.append(row);
      } else appendField(body, field);
    }

    const warning = ctl('p');
    warning.setAttribute('role', 'alert');
    warning.hidden = true;
    const footer = ctl('footer');
    let result = null;
    function warn(text) {
      warning.textContent = text;
      warning.hidden = false;
    }
    const pending = ctl('div', tr('处理中…', 'Working…'));
    pending.hidden = true;
    pending.setAttribute('role', 'status');
    async function run(operation) {
      if (body.inert) return;
      warning.hidden = true;
      const focus = document.activeElement;
      body.inert = true;
      const timer = setTimeout(() => { pending.hidden = false; }, 400);
      let nextFocus;
      try {
        nextFocus = await operation();
      } catch (error) {
        warn(error?.message || String(error));
      } finally {
        clearTimeout(timer);
        pending.hidden = true;
        body.inert = false;
        if (modal.open) {
          if (nextFocus instanceof HTMLElement && body.contains(nextFocus)) nextFocus.focus();
          else if (body.contains(focus)) focus.focus();
          else body.querySelector('input, textarea, select, button')?.focus();
        }
      }
    }

    extra?.(body, run);
    // 操作期间表单 inert，进度提示留在表单之外供读屏软件播报。
    modal.prepend(pending);
    body.append(warning, footer);
    if (remove) {
      action(footer, tr('删除卡片', 'Delete card'), () => run(async () => {
        if (await remove()) modal.close();
      }), 'trash', 'danger');
    }
    const cancel = action(footer, closeOnly ? tr('关闭', 'Close') : tr('取消', 'Cancel'), () => modal.close());
    const label = confirmLabel ?? (danger ? tr('删除', 'Delete') : tr('确定', 'OK'));
    const ok = closeOnly ? null : action(footer, label, () => {
      for (const input of Object.values(inputs)) {
        if (input.required && !input.value.trim()) {
          warn(tr('请填写内容，不能只输入空格。', 'Enter a value other than spaces.'));
          input.focus();
          return;
        }
        if (!input.reportValidity()) return;
      }
      const values = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value]));
      return run(async () => {
        if (submit && await submit(values) === false) return;
        result = values;
        modal.close();
      });
    }, danger ? 'trash' : 'check', danger ? 'danger' : 'primary');

    modal.oncancel = event => {
      if (body.inert) event.preventDefault();
    };
    // 宿主只允许脚本，显式处理确认键，避免触发表单提交。
    body.onsubmit = event => event.preventDefault();
    body.onkeydown = event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const modified = event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
      // 输入法选词交给浏览器。按钮只接受明确激活，避免组合键或长按穿透到删除确认。
      if (event.isComposing || event.keyCode === 229 || event.repeat) {
        if (event.target.type === 'button') event.preventDefault();
        return;
      }
      if (event.target.type === 'button') {
        if (modified) event.preventDefault();
        return;
      }
      if (danger || !ok || event.key !== 'Enter' || event.altKey || event.shiftKey) return;
      if (event.target.type === 'text' ||
          (event.target.type === 'textarea' && (event.ctrlKey || event.metaKey))) {
        event.preventDefault();
        ok.click();
      }
    };
    modal.onclose = () => {
      modal.remove();
      resolve(result);
    };
    document.body.append(modal);
    modal.showModal();
    if (danger) cancel.focus({preventScroll: true});
    const first = Object.values(inputs)[0];
    if (first?.type === 'text') first.select();
  });
}

export { $, action, ctl, form, popover, report, select, tr, uid };
