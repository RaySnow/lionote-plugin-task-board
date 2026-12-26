import { report, tr } from './common.js';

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
  for (const [index, column] of columns.entries()) {
    list.add(new Option(column.title, String(index), false, column === source));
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
  body.append(heading, destination, order, footer);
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

function cardView(card, column, columns, {click, drop, noteLink}) {
  const item = node('div', 'board-item');
  const edit = button('board-card', '', () => click(card, column));
  edit.append(node('strong', '', card.title));
  if (card.details) edit.append(node('small', '', card.details));
  const move = button('board-move', '↔', () => moveDialog(columns, column, card, drop));
  move.title = tr('移动卡片', 'Move card');
  move.setAttribute('aria-label', move.title + ' ' + card.title);
  item.append(edit, move);
  const link = noteLink?.(card);
  if (link) {
    // 只通过宿主回调打开笔记，标题作为纯文本显示。
    const open = button('board-card-note', link.title, () => link.open());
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
  let marker;
  let frame;
  let x, y;

  function resetTarget() {
    lane?.classList.remove('is-target', 'at-end');
    marker?.classList.remove('insert-before');
    lane = marker = null;
    cancelAnimationFrame(frame);
  }

  function finish() {
    resetTarget();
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
      if (item === source) continue;
      const rect = item.getBoundingClientRect();
      if (pointerY < rect.top + rect.height / 2) return item;
    }
    return null;
  }

  // 捕获指针后事件目标始终是原卡片，按坐标寻找滚动后的实际落点。
  function laneAt(px, py) {
    const target = document.elementFromPoint(px, py)?.closest('.board-lane');
    return lanes.has(target) ? target : null;
  }

  function preview() {
    const target = laneAt(x, y);
    if (target !== lane) {
      resetTarget();
      lane = target;
      lane?.classList.add('is-target');
    }
    if (!lane) return;
    const next = insertionPoint(lane, y);
    if (next !== marker) {
      marker?.classList.remove('insert-before');
      marker = next;
      marker?.classList.add('insert-before');
    }
    lane.classList.toggle('at-end', !marker);
    const boardRect = root.getBoundingClientRect();
    const laneRect = lane.getBoundingClientRect();
    const dx = edgeSpeed(x, boardRect.left, boardRect.right);
    const dy = edgeSpeed(y, laneRect.top, laneRect.bottom);
    if (dx || dy) {
      root.scrollLeft += dx;
      lane.scrollTop += dy;
      frame = requestAnimationFrame(preview);
    }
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
    const unchanged = source.parentElement === target && source.nextElementSibling === before;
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
    header.append(node('strong', '', column.title), actions);
    const lane = node('div', 'board-lane');
    lane.dataset.id = column.id;
    lane.setAttribute('aria-label', column.title);
    lane.setAttribute('role', 'group');
    lane.dataset.empty = tr('暂无卡片', 'No cards');
    lanes.set(lane, column);
    for (const card of column.cards) {
      const item = cardView(card, column, columns, callbacks);
      cards.set(item, card);
      lane.append(item);
    }
    section.append(header, lane);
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
