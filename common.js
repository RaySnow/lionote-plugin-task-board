const $ = id => document.getElementById(id);
const tr = (zh, en) => document.documentElement.lang.startsWith('zh') ? zh : en;
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const ctl = (tag, text) => Object.assign(document.createElement(tag), {textContent: text});

function action(parent, label, fn) {
  const button = ctl('button', label);
  button.type = 'button';
  button.onclick = () => Promise.resolve().then(fn).catch(report);
  parent.append(button);
  return button;
}

function report(error) {
  $('status').textContent = error?.message || String(error);
}

function select(parent, label, options, value, change) {
  const input = document.createElement('select');
  input.setAttribute('aria-label', label);
  for (const [id, name] of options) input.add(new Option(name, id));
  input.value = value ?? '';
  input.onchange = () => Promise.resolve().then(() => change(input.value)).catch(report);
  parent.append(input);
  return input;
}

// 保持原对话框直到异步操作结束。返回 false 或出错时，输入、选择和焦点仍在原处。
function form(title, fields, submit) {
  return new Promise(resolve => {
    const modal = document.createElement('dialog');
    const body = document.createElement('form');
    modal.append(body);
    document.body.append(modal);
    const heading = ctl('h2', title);
    heading.id = uid();
    modal.setAttribute('aria-labelledby', heading.id);
    body.append(heading);
    const inputs = {};
    for (const field of fields) {
      const label = ctl('label', field.label);
      const input = field.options
        ? select(label, field.label, field.options, field.value, () => {})
        : document.createElement(field.type === 'textarea' ? 'textarea' : 'input');
      if (!field.options) {
        input.value = field.value ?? '';
        label.append(input);
      }
      input.required = !!field.required;
      inputs[field.key] = input;
      body.append(label);
    }
    const warning = ctl('p', '');
    warning.setAttribute('role', 'alert');
    warning.hidden = true;
    const footer = ctl('footer', '');
    body.append(warning, footer);
    action(footer, tr('取消', 'Cancel'), () => modal.close());
    const ok = ctl('button', tr('确定', 'OK'));
    ok.type = 'button';
    footer.append(ok);
    let result = null;
    // 防止等待宿主选择笔记时，按 Esc 关闭或重复提交。
    modal.oncancel = event => {
      if (body.inert) event.preventDefault();
    };
    // 宿主只允许脚本，显式处理确认键，避免触发沙箱禁止的原生表单提交。
    body.onsubmit = event => event.preventDefault();
    body.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing && event.target.tagName === 'INPUT') {
        event.preventDefault();
        ok.click();
      }
    };
    ok.onclick = async () => {
      if (body.inert) return;
      warning.hidden = true;
      for (const input of Object.values(inputs)) {
        if (input.required && !input.value.trim()) {
          warning.textContent = tr('请填写内容，不能只输入空格。', 'Enter a value other than spaces.');
          warning.hidden = false;
          input.focus();
          return;
        }
      }
      const values = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value]));
      const focus = document.activeElement;
      body.inert = true;
      try {
        if (submit && await submit(values) === false) return;
        result = values;
        modal.close();
      } catch (error) {
        warning.textContent = error?.message || String(error);
        warning.hidden = false;
      } finally {
        body.inert = false;
        if (modal.open) focus?.focus();
      }
    };
    modal.onclose = () => {
      modal.remove();
      resolve(result);
    };
    modal.showModal();
  });
}

export { $, action, form, report, select, tr, uid };
