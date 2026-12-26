import { icon } from './icons.js';
import { columnStatus, report, tr } from './common.js';

// 宿主以 #RRGGBB 下发颜色。实心按钮和内容区焦点分别按各自底色计算。
function luminance(color) {
  const channels = color.slice(1).match(/../g).map(pair => {
    const channel = parseInt(pair, 16) / 255;
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
  });
  return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
}
function applyAccentContrast() {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const accent = style.getPropertyValue('--ln-accent').trim();
  const paper = style.getPropertyValue('--ln-bg').trim();
  if (!/^#[0-9a-f]{6}$/i.test(accent) || !/^#[0-9a-f]{6}$/i.test(paper)) return;
  const a = luminance(accent), b = luminance(paper);
  const contrast = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  root.style.setProperty('--on-accent', a > .179 ? '#000' : '#fff');
  root.style.setProperty('--focus', contrast >= 3 ? 'var(--ln-accent)' : 'var(--ln-text)');
}
window.addEventListener('lionote-theme', applyAccentContrast);
applyAccentContrast();

let boardRoot;
let disposeDrag;
let scrollState;

function node(tag, className, text = '') {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

function button(className, text, run) {
  const element = node('button', className, text);
  element.type = 'button';
  element.addEventListener('click', () => Promise.resolve().then(run).catch(report));
  return element;
}

export function clearBoard() {
  if (!boardRoot) return;
  // 保存或刷新笔记标题后，恢复同一看板的滚动位置。
  scrollState = {
    left: boardRoot.scrollLeft,
    tops: new Map(Array.from(boardRoot.querySelectorAll('.board-lane'), lane => [lane.dataset.id, lane.scrollTop])),
  };
  disposeDrag();
  boardRoot.remove();
  boardRoot = null;
}

// 触控和键盘用户可以精确指定插入位置，和拖放共用页面的保存逻辑。
function moveDialog(columns, source, card, drop) {
  const dialog = document.createElement('dialog');
  // 沙箱仅允许脚本，使用原生按钮关闭弹窗，避免触发表单提交。
  const body = node('div', 'board-dialog');
  const list = node('select', '');
  const position = node('select', '');
  for (const column of columns) {
    list.add(new Option(column.title, column.id, false, column === source));
  }
  function updatePositions() {
    const target = columns[list.selectedIndex];
    position.replaceChildren();
    for (const [index, item] of target.cards.entries()) {
      if (item === card) continue;
      position.add(new Option(tr('在「' + item.title + '」之前', 'Before “' + item.title + '”'), String(index)));
    }
    position.add(new Option(tr('列末尾', 'End of list'), 'end'));
    position.selectedIndex = target === source ? source.cards.indexOf(card) : position.length - 1;
  }
  list.addEventListener('change', updatePositions);
  updatePositions();
  const destination = node('label', '', tr('目标列', 'Destination list'));
  const order = node('label', '', tr('插入位置', 'Position'));
  destination.append(list);
  order.append(position);
  const footer = document.createElement('footer');
  const confirm = button('', tr('移动', 'Move'), () => dialog.close('move'));
  footer.append(button('', tr('取消', 'Cancel'), () => dialog.close()), confirm);
  const heading = node('h2', '', tr('移动卡片', 'Move card'));
  dialog.setAttribute('aria-label', heading.textContent);
  const subtitle = node('p', 'move-title', card.title);
  confirm.className = 'primary';
  body.append(heading, subtitle, destination, order, footer);
  dialog.append(body);
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (dialog.returnValue !== 'move') return;
    const target = columns[list.selectedIndex];
    const before = position.value === 'end' ? undefined : target.cards[Number(position.value)];
    if (target === source && before === source.cards[source.cards.indexOf(card) + 1]) return;
    Promise.resolve().then(() => drop(card, target, before)).catch(report);
  });
  document.body.append(dialog);
  dialog.showModal();
}

function renderTags(tags) {
  const group = node('span', 'card-tags');
  for (const tag of tags.slice(0, 3)) {
    const badge = node('span', 'card-tag', tag);
    badge.title = tag;
    // 只按标签自身分配色调，换列或筛选后保持一致。
    let hash = 0;
    for (const char of tag) hash = (hash * 33 + char.codePointAt(0)) >>> 0;
    badge.dataset.tone = ['blue', 'green', 'violet', 'gold', 'slate'][hash % 5];
    group.append(badge);
  }
  if (tags.length > 3) {
    const extra = node('span', 'card-tag', '+' + (tags.length - 3));
    extra.title = tags.slice(3).join('、');
    group.append(extra);
  }
  return group;
}

function dueDate(due, completed) {
  const date = new Date();
  const today = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-');
  const value = node('span', 'due');
  value.dataset.due = due;
  const [year, month, day] = due.split('-');
  const sameYear = year === today.slice(0, 4);
  let label = tr((sameYear ? '' : year + '年') + Number(month) + '月' + Number(day) + '日',
    sameYear ? due.slice(5) : due);
  if (!completed && due === today) {
    value.classList.add('today');
    label = tr('今天', 'Today');
  } else if (!completed && due < today) {
    value.classList.add('overdue');
    label = tr('逾期 ', 'Overdue ') + label;
  }
  value.title = tr('截止日期 ', 'Due ') + due;
  value.setAttribute('aria-label', label + ' ' + value.title);
  value.append(icon('calendar', 13), label);
  return value;
}

function cardView(card, column, columns, {click, drop, noteLink}) {
  const item = node('div', 'board-item');
  item.dataset.id = card.id;
  const edit = button('board-card', '', () => click(card, column));
  const heading = node('strong', '', card.title);
  heading.title = card.title;
  edit.append(heading);
  if (card.details) {
    const detail = node('small', '', card.details);
    detail.title = card.details;
    edit.append(detail);
  }
  const priority = new Map([
    ['high', tr('高优先级', 'High')],
    ['medium', tr('中优先级', 'Medium')],
    ['low', tr('低优先级', 'Low')],
  ]);
  const meta = node('span', 'card-meta');
  if (Array.isArray(card.tags) && card.tags.length) meta.append(renderTags(card.tags));
  if (priority.has(card.priority)) {
    const level = node('span', 'priority');
    level.dataset.priority = card.priority;
    level.title = priority.get(card.priority);
    level.setAttribute('role', 'img');
    level.setAttribute('aria-label', level.title);
    level.append(icon('flag', 15));
    edit.append(level);
  }
  if (card.due) meta.append(dueDate(card.due, columnStatus(column) === 'done'));
  if (meta.childElementCount) edit.append(meta);
  const move = button('board-move icon-button', '', () => moveDialog(columns, column, card, drop));
  move.append(icon('move', 15));
  move.title = tr('移动卡片', 'Move card');
  move.setAttribute('aria-label', move.title + ' ' + card.title);
  item.append(edit, move);
  const link = noteLink?.(card);
  if (link) {
    // 只通过宿主回调打开笔记，标题作为纯文本显示。
    const open = button('board-card-note', '', () => link.open());
    open.append(icon('note', 15), node('span', '', link.title), icon('arrow', 13));
    open.title = link.title;
    open.setAttribute('role', 'link');
    item.append(open);
  }
  return item;
}

function enableDrag(root, lanes, cards, drop) {
  let handle;
  let pointerId;
  let suppressClick = false;
  let source;
  let lane;
  let slot;
  let hint;
  let frame;
  let ghost;
  let offsetX, offsetY;
  let x, y;

  function resetTarget() {
    lane?.classList.remove('is-target');
    slot?.remove();
    lane = null;
    cancelAnimationFrame(frame);
  }

  function finish() {
    resetTarget();
    ghost?.remove();
    ghost = null;
    slot = hint = null;
    root.classList.remove('dragging');
    source?.classList.remove('is-dragging');
    if (handle?.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    document.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('blur', finish);
    handle = null;
    pointerId = null;
    source = null;
  }

  function onKeyDown(event) {
    if (event.key === 'Escape') finish();
  }

  function insertionPoint(target, pointerY) {
    for (const item of target.children) {
      if (item === source || !cards.has(item)) continue;
      const rect = item.getBoundingClientRect();
      if (pointerY < rect.top + rect.height / 2) return item;
    }
    return null;
  }

  // 捕获指针后事件目标始终是原卡片，按坐标寻找滚动后的实际落点。
  function laneAt(px, py) {
    const hit = document.elementFromPoint(px, py);
    const target = hit?.closest('.board-lane') ?? hit?.closest('.board-column')?.querySelector('.board-lane');
    return lanes.has(target) ? target : null;
  }

  function originalPosition(target, before) {
    return source.parentElement === target && source.nextElementSibling === before;
  }

  function showSlot(target) {
    if (target !== lane) {
      resetTarget();
      lane = target;
      if (!lane) return;
      lane.classList.add('is-target');
      slot.replaceChildren();
      if (!lane.querySelector('.board-item')) slot.append(hint);
    }
    if (!lane) return;
    const next = insertionPoint(lane, y);
    if (originalPosition(lane, next)) {
      slot.remove();
    } else if (!slot.parentElement || slot.nextElementSibling !== next) {
      lane.insertBefore(slot, next);
    }
    // 浮卡经过空列提示时，保留虚线和底色，避免两层文字叠在一起。
    if (hint.parentElement) {
      const label = hint.getBoundingClientRect();
      const card = ghost.getBoundingClientRect();
      hint.classList.toggle('covered', card.left < label.right && card.right > label.left &&
        card.top < label.bottom && card.bottom > label.top);
    }
  }

  function preview() {
    ghost.style.transform = 'translate3d(' + (x - offsetX) + 'px,' + (y - offsetY) + 'px,0)';
    showSlot(laneAt(x, y));
    // 横滚穿过列间空隙时继续滚动，空隙本身不接收卡片。
    const boardRect = root.getBoundingClientRect();
    if (x < boardRect.left || x >= boardRect.right || y < boardRect.top || y >= boardRect.bottom) return;
    const dx = edgeSpeed(x, boardRect.left, boardRect.right);
    const laneRect = lane?.getBoundingClientRect();
    const dy = laneRect ? edgeSpeed(y, laneRect.top, laneRect.bottom) : 0;
    if (!dx && !dy) return;
    frame = requestAnimationFrame(() => {
      const left = root.scrollLeft, top = lane?.scrollTop;
      if (dx) root.scrollLeft += dx;
      if (dy) lane.scrollTop += dy;
      if (left !== root.scrollLeft || top !== lane?.scrollTop) preview();
    });
  }

  // 触屏保留原生滚动，通过“移动卡片”按钮排序。
  root.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || handle) return;
    suppressClick = false;
    const edit = event.target.closest('.board-card');
    if (!edit || event.pointerType === 'touch' || root.closest('[inert]')) return;
    handle = edit;
    pointerId = event.pointerId;
    x = event.clientX;
    y = event.clientY;
    handle.setPointerCapture(pointerId);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', finish);
  });
  root.addEventListener('pointermove', event => {
    if (event.pointerId !== pointerId) return;
    if (!source) {
      if (Math.hypot(event.clientX - x, event.clientY - y) < 5) return;
      source = handle.closest('.board-item');
      const rect = source.getBoundingClientRect();
      offsetX = x - rect.left;
      offsetY = y - rect.top;
      ghost = source.cloneNode(true);
      ghost.querySelector('.board-move').remove();
      ghost.className = 'drag-preview';
      ghost.style.width = rect.width + 'px';
      ghost.inert = true;
      ghost.setAttribute('aria-hidden', 'true');
      document.body.append(ghost);
      slot = node('div', 'drop-slot');
      slot.style.height = rect.height + 'px';
      slot.setAttribute('aria-hidden', 'true');
      hint = node('span', '', tr('松开放置', 'Drop here'));
      hint.prepend(icon('drop', 17));
      root.classList.add('dragging');
      source.classList.add('is-dragging');
      suppressClick = true;
    }
    x = event.clientX;
    y = event.clientY;
    cancelAnimationFrame(frame);
    preview();
  });
  root.addEventListener('lostpointercapture', event => {
    if (event.pointerId === pointerId) finish();
  });
  root.addEventListener('pointercancel', event => {
    if (event.pointerId === pointerId) finish();
  });
  root.addEventListener('click', event => {
    if (suppressClick && event.detail) event.stopPropagation();
  }, true);
  root.addEventListener('pointerup', event => {
    if (event.pointerId !== pointerId) return;
    const target = laneAt(event.clientX, event.clientY);
    if (!source || !target || root.closest('[inert]')) return finish();
    const before = insertionPoint(target, event.clientY);
    const card = cards.get(source);
    const column = lanes.get(target);
    const unchanged = originalPosition(target, before);
    finish();
    // 先清理拖动反馈，交给页面保存后重绘，失败时由页面展示草稿。
    if (!unchanged) Promise.resolve().then(() => drop(card, column, cards.get(before))).catch(report);
  });
  return finish;
}

function edgeSpeed(value, start, end) {
  const edge = Math.min(36, (end - start) / 4);
  if (value < start + edge) return -8;
  if (value > end - edge) return 8;
  return 0;
}

export function renderBoard(columns, callbacks) {
  clearBoard();
  boardRoot = document.createElement('div');
  boardRoot.id = 'board';
  const lanes = new Map();
  const cards = new Map();
  for (const column of columns) {
    const section = node('section', 'board-column');
    const header = node('header', 'board-header');
    const actions = node('span', 'board-actions');
    callbacks.header?.(actions, column);
    for (const control of actions.querySelectorAll('button[title]')) {
      control.setAttribute('aria-label', control.title);
    }
    const title = node('strong', '', column.title);
    title.title = column.title;
    section.dataset.status = columnStatus(column);
    const status = icon({todo: 'circle', doing: 'progress', done: 'done'}[section.dataset.status], 15);
    status.classList.add('list-state');
    const visible = callbacks.matches ? column.cards.filter(callbacks.matches) : column.cards;
    const count = node('span', 'board-count', callbacks.matches
      ? visible.length + '/' + column.cards.length : String(visible.length));
    header.append(status, title, count, actions);
    section.setAttribute('aria-label', column.title);
    const lane = node('div', 'board-lane');
    lane.dataset.id = column.id;
    lane.setAttribute('aria-label', column.title);
    lane.setAttribute('role', 'group');
    lane.dataset.empty = callbacks.matches ? tr('无匹配卡片', 'No matching cards') : tr('暂无卡片', 'No cards');
    lanes.set(lane, column);
    for (const card of visible) {
      const item = cardView(card, column, columns, callbacks);
      cards.set(item, card);
      lane.append(item);
    }
    section.append(header, lane);
    if (callbacks.add && !column.cards.length && !callbacks.matches) {
      const add = button('quick-add', tr('添加卡片', 'Add card'), () => callbacks.add(column));
      add.prepend(icon('plus'));
      add.title = tr('添加卡片到 ', 'Add card to ') + column.title;
      add.setAttribute('aria-label', add.title);
      lane.append(add);
    }
    boardRoot.append(section);
  }
  disposeDrag = enableDrag(boardRoot, lanes, cards, callbacks.drop);
  document.getElementById('content').replaceChildren(boardRoot);
  if (scrollState && columns.some(column => scrollState.tops.has(column.id))) {
    boardRoot.scrollLeft = scrollState.left;
    for (const lane of lanes.keys()) lane.scrollTop = scrollState.tops.get(lane.dataset.id) ?? 0;
  }
  scrollState = null;
}
