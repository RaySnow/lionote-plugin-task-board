import { clearBoard, renderBoard } from './board.js';
import { $, action, columnStatus, ctl, form, popover, report, select, tr, uid } from './common.js';
import { bookIcon, icon } from './icons.js';

const maxTitleBatch = 200;
const maxBytes = 4 * 1024 * 1024;
let state;
let activeId;
let pendingSave = null;
let noteTitles = new Map();
let busy = false;
const current = () => state.boards.find(board => board.id === activeId);
const hasText = value => typeof value === 'string' && value.trim().length > 0;
const message = error => error?.message || String(error);

// 只校验看板需要的结构，沿用原对象以保留旧数据中的扩展字段。
function validItems(items, ids = new Set()) {
  return Array.isArray(items) && items.every(item => {
    if (!hasText(item?.id) || !hasText(item.title) || ids.has(item.id)) return false;
    ids.add(item.id);
    return true;
  });
}

async function readState() {
  const saved = await lionote.call('storage.read');
  if (saved === null) return { version: 1, boards: [] };
  if (saved?.version !== 1 || !validItems(saved.boards)) {
    throw Error(tr('看板格式不受支持', 'Unsupported board format'));
  }
  for (const board of saved.boards) {
    // 卡片可跨列移动，因此编号需在整个看板内唯一。
    const ids = new Set();
    if (!validItems(board.columns) || !board.columns.every(column =>
      validItems(column.cards, ids) && column.cards.every(card =>
        (card.details == null || typeof card.details === 'string') &&
        (card.noteId == null || typeof card.noteId === 'string') &&
        (card.priority == null || ['', 'high', 'medium', 'low'].includes(card.priority)) &&
        (card.due == null || card.due === '' || (typeof card.due === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(card.due))) &&
        (card.tags == null || (Array.isArray(card.tags) && card.tags.every(tag => typeof tag === 'string')))
      )
    )) throw Error(tr('看板格式不受支持', 'Unsupported board format'));
  }
  return saved;
}

function linkedIds() {
  const ids = new Set();
  for (const board of state.boards) {
    for (const column of board.columns) {
      for (const card of column.cards) {
        if (hasText(card.noteId)) ids.add(card.noteId);
      }
    }
  }
  return [...ids];
}

async function refreshNoteTitles() {
  // 标题不写入看板。每次仅展示本轮查到的关联，失败也不能沿用旧授权。
  noteTitles.clear();
  const ids = linkedIds();
  const titles = new Map();
  try {
    for (let offset = 0; offset < ids.length; offset += maxTitleBatch) {
      const batch = ids.slice(offset, offset + maxTitleBatch);
      const response = await lionote.call('notes.linkTitles', batch);
      if (!response || typeof response !== 'object' || Array.isArray(response)) {
        throw Error(tr('笔记标题格式无效', 'Invalid note titles'));
      }
      for (const id of batch) {
        if (Object.hasOwn(response, id) && typeof response[id] === 'string') titles.set(id, response[id]);
      }
    }
    noteTitles = titles;
  } catch (error) {
    report(tr('无法刷新笔记标题。', 'Could not refresh note titles.') + ' ' + message(error));
  }
}

async function runBusy(operation, progress = tr('正在加载…', 'Loading…')) {
  if (busy) return;
  busy = true;
  $('toolbar').inert = true;
  $('content').inert = true;
  const status = $('status');
  status.setAttribute('role', 'status');
  status.textContent = '';
  const timer = setTimeout(() => { status.textContent = progress; }, 400);
  try {
    await operation();
  } finally {
    clearTimeout(timer);
    if (status.textContent === progress) status.textContent = '';
    busy = false;
    $('toolbar').inert = false;
    render();
  }
}

async function load() {
  await runBusy(async () => {
    // 即便读出无效数据，宿主也可能已推进版本。开始重读后禁止再写旧快照。
    if (pendingSave) {
      pendingSave.reloadRequired = true;
      noteTitles.clear();
    }
    try {
      state = await readState();
      activeId = state.activeBoardId;
      clearFilters();
      pendingSave = null;
    } catch (error) {
      const prefix = pendingSave
        ? tr('读取最新版失败，已保留看板草稿。', 'Could not load the latest board data. Your draft is still here.')
        : tr('读取看板失败。', 'Could not load boards.');
      report(prefix + ' ' + message(error));
      return;
    }
    await refreshNoteTitles();
  }, tr('正在读取看板…', 'Loading boards…'));
}

function fits(data) {
  return new TextEncoder().encode(JSON.stringify(data)).byteLength <= maxBytes;
}

// 沿用宿主上次成功读取或写入的版本，切换失败仍可浏览当前窗口的看板。
async function switchBoard(id) {
  if (busy || pendingSave || id === activeId) return;
  activeId = id;
  clearFilters();
  await runBusy(async () => {
    const draft = {...state, activeBoardId: id};
    try {
      if (!fits(draft)) throw Error(tr('看板数据超过 4 MiB。', 'Board data exceeds 4 MiB.'));
      await lionote.call('storage.write', draft);
      state = draft;
    } catch (error) {
      report(tr('未能记住上次选择的看板。', 'Could not remember the selected board.') + ' ' + message(error));
    }
  }, tr('正在保存…', 'Saving…'));
  $('toolbar').querySelector('select')?.focus();
}

async function save(update, {nextId = activeId, summary} = {}) {
  if (busy || pendingSave) return;
  const draft = structuredClone(state);
  update(draft.boards, draft.boards.find(board => board.id === activeId));
  // 按整份 JSON 的 UTF-8 字节数检查。超限时留在表单中，可直接缩减内容。
  if (!draft.boards.some(board => board.id === nextId)) nextId = draft.boards[0]?.id;
  if (nextId) draft.activeBoardId = nextId;
  else delete draft.activeBoardId;
  // 旧看板可能已占满空间，优先保留内容。
  if (!fits(draft)) {
    delete draft.activeBoardId;
    if (!fits(draft)) {
      throw Error(tr('看板数据超过 4 MiB，请减少内容后再保存。', 'Board data exceeds 4 MiB. Reduce the content and save again.'));
    }
  }
  if (nextId !== activeId) clearFilters();
  pendingSave = { draft, nextId, summary, reloadRequired: false };
  await saveDraft();
}

async function saveDraft() {
  if (!pendingSave || pendingSave.reloadRequired) return;
  await runBusy(async () => {
    try {
      await lionote.call('storage.write', pendingSave.draft);
    } catch (error) {
      // 正式安装可能只给出通用失败。重试直接写原快照，不能先读再覆盖别处的修改。
      pendingSave.reloadRequired = error?.code === 'OPERATION_REJECTED' &&
        ['插件数据已更新，请重新读取', '插件数据已更新，请重新加载'].includes(message(error));
      report(pendingSave.reloadRequired
        ? tr('看板数据已有更新，已保留草稿。', 'Board data has changed. Your draft is still here.')
        : tr('保存失败，已保留看板草稿。', 'Save failed. Your board draft is still here.') + ' ' + message(error));
      return;
    }
    state = pendingSave.draft;
    activeId = pendingSave.nextId;
    pendingSave = null;
    await refreshNoteTitles();
  }, tr('正在保存…', 'Saving…'));
}

async function openNote(id) {
  if (pendingSave || !noteTitles.has(id)) return;
  await runBusy(async () => {
    try {
      await lionote.call('notes.open', id);
    } catch (error) {
      // 笔记可能已锁定或撤销关联，同一编号的所有卡片都应隐藏旧标题。
      noteTitles.delete(id);
      report(tr('无法打开关联笔记。', 'Could not open the linked note.') + ' ' + message(error));
    }
  });
}

function nameField(value) {
  return {key: 'name', label: tr('名称', 'Name'), value, required: true};
}

function listStatuses() {
  return [
    ['todo', tr('待做', 'To do')],
    ['doing', tr('进行中', 'In progress')],
    ['done', tr('完成', 'Done')],
  ];
}

function editBoard(board) {
  return form(tr('看板名称', 'Board name'), [nameField(board?.title)], ({name}) => {
    const id = board?.id ?? uid();
    return save((boards, selected) => {
      if (board) selected.title = name.trim();
      else {
        const columns = listStatuses().map(([status, title]) => ({id: uid(), title, status, cards: []}));
        boards.push({id, title: name.trim(), columns});
      }
    }, {nextId: id, summary: name});
  });
}

function editColumn(column) {
  const heading = column ? tr('编辑列', 'Edit list') : tr('添加列', 'Add list');
  return form(heading, [
    nameField(column?.title),
    {key: 'status', label: tr('列状态', 'List status'), options: listStatuses(),
      value: column ? columnStatus(column) : 'todo'},
  ], ({name, status}) => save((_, board) => {
    const title = name.trim();
    if (column) {
      Object.assign(board.columns.find(item => item.id === column.id), {title, status});
      return;
    }
    const firstDone = board.columns.findIndex(item => columnStatus(item) === 'done');
    const index = status === 'done' || firstDone < 0 ? board.columns.length : firstDone;
    board.columns.splice(index, 0, {id: uid(), title, status, cards: []});
  }, {summary: [name, listStatuses().find(([id]) => id === status)[1]].join('\n')}));
}

async function move(card, destination, before) {
  if (before?.id === card.id) return;
  await save((_, board) => {
    const source = board.columns.find(column => column.cards.some(item => item.id === card.id));
    const [item] = source.cards.splice(source.cards.findIndex(candidate => candidate.id === card.id), 1);
    const target = board.columns.find(column => column.id === destination.id).cards;
    const index = before ? target.findIndex(candidate => candidate.id === before.id) : -1;
    target.splice(index < 0 ? target.length : index, 0, item);
  }, {summary: cardSummary(card, destination)});
}

function priorities() {
  return [['high', tr('高', 'High')], ['medium', tr('中', 'Medium')], ['low', tr('低', 'Low')]];
}

function confirmDelete(title, description) {
  return form(title, [], null, {description, danger: true});
}

function cardSummary(card, column) {
  const priority = priorities().find(([id]) => id === card.priority)?.[1];
  const tags = Array.isArray(card.tags) ? card.tags.join(', ') : card.tags;
  return [
    tr('看板', 'Board') + ': ' + current().title,
    tr('所在列', 'List') + ': ' + column.title,
    tr('标题', 'Title') + ': ' + card.title,
    tr('优先级', 'Priority') + ': ' + (priority || tr('无', 'None')),
    tr('截止日期', 'Due date') + ': ' + (card.due || ''),
    tr('标签', 'Tags') + ': ' + (tags || ''),
    tr('关联笔记编号', 'Linked note ID') + ': ' + (card.noteId || ''),
    tr('说明', 'Details') + ':',
    card.details ?? '',
  ].join('\n');
}

function viewDraft() {
  // 沙箱不需要剪贴板授权。只展示本次变动，不把整份数据或缓存的笔记标题带出去。
  function extra(parent) {
    const label = ctl('label', tr('草稿内容', 'Draft contents'));
    const text = ctl('textarea');
    text.readOnly = true;
    text.rows = 10;
    text.value = pendingSave.summary;
    label.append(text);
    parent.append(label);
    action(parent, tr('全选草稿', 'Select entire draft'), () => {
      text.focus();
      text.select();
    });
  }
  return form(tr('查看草稿', 'View draft'), [], null, {
    extra, closeOnly: true,
    description: tr('请在放弃草稿前选中所需内容，按 Ctrl+C 复制。', 'Select what you need and press Ctrl+C to copy before discarding.'),
  });
}

async function discardDraft() {
  const confirmed = await form(tr('放弃草稿？', 'Discard draft?'), [], null, {
    description: tr('读取成功后将丢失当前未保存的修改。请先复制需要的草稿内容。',
      'Loading the latest data will discard your unsaved changes. Copy what you need first.'),
    danger: true, confirmLabel: tr('放弃草稿', 'Discard draft'),
  });
  if (confirmed) await load();
}

function editCard(column, card) {
  let noteId = card?.noteId ?? null;
  let noteTitle = noteTitles.get(noteId);
  function noteField(parent, run) {
    const row = ctl('div');
    row.className = 'note-actions';
    parent.append(row);
    function update() {
      row.replaceChildren();
      if (noteId) {
        const title = noteTitle?.trim() || tr('已关联笔记', 'Linked note');
        row.append(icon('note'), ctl('span', title));
        return action(row, tr('取消关联', 'Unlink'), () => {
          noteId = null;
          update().focus();
        }, 'close');
      }
      return action(row, tr('关联笔记', 'Link note'), () => run(async () => {
        const picked = await lionote.call('notes.pick');
        if (picked === null) return;
        if (!hasText(picked)) throw Error(tr('无法识别所选笔记。', 'Invalid note selection.'));
        // 预览仅属于本次编辑。保存后仍要按最新授权重新读取。
        const response = await lionote.call('notes.linkTitles', [picked]);
        noteTitle = response && Object.hasOwn(response, picked) && typeof response[picked] === 'string'
          ? response[picked] : '';
        noteId = picked;
        return update();
      }), 'note');
    }
    update();
  }

  async function remove() {
    if (!await confirmDelete(tr('删除这张卡片？', 'Delete this card?'), card.title)) return false;
    await save((_, board) => {
      const source = board.columns.find(item => item.id === column.id);
      source.cards.splice(source.cards.findIndex(item => item.id === card.id), 1);
    }, {summary: cardSummary(card, column)});
    return true;
  }

  return form(card ? tr('编辑卡片', 'Edit card') : tr('添加卡片', 'Add card'), [
    {key: 'title', label: tr('标题', 'Title'), value: card?.title, required: true},
    {key: 'details', label: tr('说明', 'Details'), type: 'textarea', value: card?.details},
    [
      {key: 'column', label: tr('所在列', 'List'), options: current().columns.map(c => [c.id, c.title]), value: column.id},
      {key: 'priority', label: tr('优先级', 'Priority'), options: [['', tr('无', 'None')], ...priorities()], value: card?.priority},
      {key: 'due', label: tr('截止日期', 'Due date'), type: 'date', value: card?.due},
    ],
    {key: 'tags', label: tr('标签', 'Tags'), value: card?.tags?.join(', '),
      placeholder: tr('多个标签用逗号分隔', 'Separate tags with commas')},
  ], values => {
    const {title, details, priority, due} = values;
    const tags = card?.tags && values.tags === card.tags.join(', ')
      ? card.tags
      : [...new Set(values.tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean))];
    const destination = current().columns.find(item => item.id === values.column);
    const summary = cardSummary({...values, noteId}, destination);
    return save((_, board) => {
      const source = board.columns.find(item => item.id === column.id);
      const index = source.cards.findIndex(item => item.id === card?.id);
      if (index >= 0) source.cards.splice(index, 1);
      const target = board.columns.find(item => item.id === values.column);
      const position = target === source && index >= 0 ? index : target.cards.length;
      target.cards.splice(position, 0, {
        ...card, id: card?.id ?? uid(), title: title.trim(), details, noteId, priority, due, tags,
      });
    }, {summary});
  }, {extra: noteField, remove: card && remove});
}

function columnHeader(element, column) {
  action(element, tr('添加卡片', 'Add card'), () => editCard(column), 'plus', 'icon-button');
  popover(element, tr('列操作', 'List actions'), 'more', (panel, close) => {
    action(panel, tr('重命名列', 'Rename list'), () => {
      close();
      return editColumn(column);
    }, 'edit');
    const index = current().columns.indexOf(column);
    function moveColumn(offset) {
      close();
      return save((_, board) => {
        const [item] = board.columns.splice(index, 1);
        board.columns.splice(index + offset, 0, item);
      }, {summary: column.title + ' → ' + (index + offset + 1)});
    }
    if (index > 0) action(panel, tr('向左移动', 'Move left'), () => moveColumn(-1), 'left');
    if (index < current().columns.length - 1) {
      action(panel, tr('向右移动', 'Move right'), () => moveColumn(1), 'right');
    }
    if (!column.cards.length && current().columns.length > 1) {
      action(panel, tr('删除空列', 'Delete empty list'), async () => {
        close();
        if (await confirmDelete(tr('删除这个空列？', 'Delete empty list?'), column.title)) {
          await save((_, board) => board.columns.splice(board.columns.findIndex(item => item.id === column.id), 1),
            {summary: tr('删除空列', 'Delete empty list') + ': ' + column.title});
        }
      }, 'trash', 'danger');
    }
  });
}

function boardMenu(panel, close, board) {
  action(panel, tr('添加列', 'Add list'), () => {
    close();
    return editColumn(null);
  }, 'columns');
  action(panel, tr('新建看板', 'New board'), () => {
    close();
    return editBoard(null);
  }, 'plus');
  action(panel, tr('重命名看板', 'Rename board'), () => {
    close();
    return editBoard(board);
  }, 'edit');
  if (linkedIds().length) {
    action(panel, tr('刷新笔记标题', 'Refresh note titles'), () => {
      close();
      return runBusy(refreshNoteTitles);
    }, 'refresh');
  }
  action(panel, tr('删除看板', 'Delete board'), async () => {
    close();
    if (await confirmDelete(tr('删除这个看板及其中的卡片？', 'Delete this board and all its cards?'), board.title)) {
      await save(items => items.splice(items.findIndex(item => item.id === board.id), 1),
        {summary: tr('删除看板', 'Delete board') + ': ' + board.title});
    }
  }, 'trash', 'danger');
}

let query = '';
let priorityFilter = '';
let tagFilter = '';

function clearFilters() {
  query = priorityFilter = tagFilter = '';
}

function matches(card) {
  if (priorityFilter && priorityFilter !== card.priority) return false;
  if (tagFilter && !card.tags?.includes(tagFilter)) return false;
  if (!query) return true;
  return [card.title, card.details, noteTitles.get(card.noteId), ...(card.tags ?? [])]
    .some(text => text?.toLowerCase().includes(query));
}

function boardProgress(columns) {
  let total = 0;
  let completed = 0;
  for (const column of columns) {
    total += column.cards.length;
    if (columnStatus(column) === 'done') completed += column.cards.length;
  }
  const progress = ctl('span');
  progress.className = 'board-progress';
  const meter = ctl('span');
  meter.setAttribute('aria-hidden', 'true');
  const segments = Math.min(total, 12);
  const filled = total ? Math.round(segments * completed / total) : 0;
  for (let index = 0; index < segments; index++) {
    const segment = ctl('i');
    if (index < filled) segment.className = 'complete';
    meter.append(segment);
  }
  progress.title = tr('已完成 ' + completed + ' 张，共 ' + total + ' 张', completed + ' of ' + total + ' cards completed');
  progress.setAttribute('role', 'img');
  progress.setAttribute('aria-label', progress.title);
  progress.append(meter, completed + ' / ' + total);
  return progress;
}

function toolbar(bar, boards, board) {
  const picker = ctl('div');
  picker.className = 'board-picker';
  picker.append(bookIcon());
  const boardSelect = select(picker, tr('选择看板', 'Select board'),
    boards.map(item => [item.id, item.title]), board.id, switchBoard);
  boardSelect.title = board.title;
  picker.append(boardProgress(board.columns));

  const actions = ctl('div');
  actions.className = 'toolbar-actions';
  bar.append(picker, actions);
  const box = ctl('div');
  box.className = 'search-box';
  const search = ctl('input');
  search.type = 'search';
  search.placeholder = tr('搜索卡片', 'Search cards');
  search.setAttribute('aria-label', search.placeholder);
  search.value = query;
  const expand = action(actions, search.placeholder, () => showSearch(true), 'search', 'icon-button');
  box.id = 'search-box';
  expand.setAttribute('aria-controls', box.id);
  box.append(icon('search', 14), search);
  action(box, tr('收起搜索', 'Close search'), () => showSearch(false), 'close', 'icon-button');
  actions.append(box);
  function toggleSearchControls(open) {
    expand.hidden = open;
    expand.setAttribute('aria-expanded', String(open));
    box.hidden = !open;
  }
  function showSearch(open) {
    toggleSearchControls(open);
    if (open) return search.focus();
    if (search.value) {
      search.value = query = '';
      update();
    }
    expand.focus();
  }
  search.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      showSearch(false);
    }
  });

  const tags = new Set();
  for (const column of board.columns) {
    for (const card of column.cards) {
      for (const tag of card.tags ?? []) tags.add(tag);
    }
  }
  if (!tags.has(tagFilter)) tagFilter = '';
  const filter = popover(actions, tr('筛选', 'Filter'), 'filter', (panel, close) => {
    function field(label, options, value, apply) {
      const wrapper = ctl('label', label);
      select(wrapper, label, options, value, selection => {
        apply(selection);
        update();
      });
      panel.append(wrapper);
    }
    field(tr('优先级', 'Priority'), [['', tr('全部优先级', 'All priorities')], ...priorities()],
      priorityFilter, value => { priorityFilter = value; });
    field(tr('标签', 'Tag'), [['', tr('全部标签', 'All tags')], ...[...tags].sort().map(tag => [tag, tag])],
      tagFilter, value => { tagFilter = value; });
    action(panel, tr('完成', 'Done'), close, 'check', 'primary');
  }, '');
  const count = ctl('span');
  count.className = 'filter-count';
  count.setAttribute('aria-hidden', 'true');
  filter.append(count);
  const reset = action(actions, tr('清空筛选', 'Clear filters'), () => {
    clearFilters();
    search.value = '';
    update();
    (box.hidden ? filter : search).focus();
  }, 'close', 'icon-button');
  popover(actions, tr('更多操作', 'More actions'), 'more', (panel, close) => boardMenu(panel, close, board));

  function updateControls() {
    const total = Number(!!priorityFilter) + Number(!!tagFilter);
    count.hidden = !total;
    count.textContent = String(total);
    filter.classList.toggle('active', total > 0);
    filter.setAttribute('aria-pressed', String(total > 0));
    reset.hidden = !(query || priorityFilter || tagFilter);
  }
  function update() {
    updateControls();
    draw(board);
  }
  search.oninput = () => {
    query = search.value.trim().toLowerCase();
    update();
  };
  updateControls();
  toggleSearchControls(Boolean(query));
}

function emptyState(content) {
  const empty = ctl('div');
  empty.className = 'empty-state';
  empty.append(icon('board', 42),
    ctl('h2', tr('创建第一个看板', 'Create your first board')),
    ctl('p', tr('从待做、进行中、完成三列开始，添加卡片并关联笔记。',
      'Start with To do, In progress and Done. Add cards and link your notes.')));
  action(empty, tr('新建看板', 'New board'), () => editBoard(null), 'plus', 'primary');
  content.append(empty);
}

let renderedLanguage;
function render() {
  renderedLanguage = document.documentElement.lang;
  clearBoard();
  const bar = $('toolbar');
  const content = $('content');
  bar.replaceChildren();
  content.replaceChildren();
  content.inert = pendingSave !== null;
  if (!state) {
    action(bar, tr('重试读取', 'Retry load'), load);
    return;
  }
  if (!current()) {
    activeId = state.boards[0]?.id;
    clearFilters();
  }
  const boards = pendingSave?.draft.boards ?? state.boards;
  const board = boards.find(item => item.id === (pendingSave ? pendingSave.nextId : activeId)) ?? boards[0];
  if (pendingSave) {
    action(bar, tr('查看草稿', 'View draft'), viewDraft);
    if (!pendingSave.reloadRequired) action(bar, tr('重试保存', 'Retry save'), saveDraft);
    action(bar, tr('放弃草稿并读取最新版', 'Discard draft and load latest'), discardDraft);
    if (board) {
      const heading = document.createElement('h2');
      heading.textContent = board.title;
      bar.append(heading);
    }
  } else if (board) {
    toolbar(bar, boards, board);
  } else {
    emptyState(content);
  }
  if (board) draw(board);
}

function draw(board) {
  renderBoard(board.columns, {
    matches: !pendingSave && (query || priorityFilter || tagFilter) ? matches : null,
    click: (card, column) => editCard(column, card),
    drop: move,
    add: column => editCard(column),
    header: columnHeader,
    noteLink(card) {
      if (!noteTitles.has(card.noteId)) return null;
      return {
        title: noteTitles.get(card.noteId).trim() || tr('无标题笔记', 'Untitled note'),
        open: () => openNote(card.noteId),
      };
    },
  });
}

// 宿主可在页面打开后切换语言。编辑时等对话框关闭，避免丢失未保存的输入。
function updateLanguage() {
  if (state && !busy && renderedLanguage !== document.documentElement.lang && !document.querySelector('dialog[open]')) {
    render();
  }
}
window.addEventListener('lionote-theme', updateLanguage);
document.addEventListener('close', updateLanguage, true);
lionote.ready.then(load).catch(report);
