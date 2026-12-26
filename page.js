import { clearBoard, renderBoard } from './board.js';
import { $, action, form, report, select, tr, uid } from './common.js';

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
        (card.noteId == null || typeof card.noteId === 'string')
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

async function runBusy(operation) {
  if (busy) return;
  busy = true;
  $('toolbar').inert = true;
  $('content').inert = true;
  $('status').textContent = '';
  try {
    await operation();
  } finally {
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
      pendingSave = null;
    } catch (error) {
      const prefix = pendingSave
        ? tr('读取最新版失败，已保留看板草稿。', 'Could not load the latest board data. Your draft is still here.')
        : tr('读取看板失败。', 'Could not load boards.');
      report(prefix + ' ' + message(error));
      return;
    }
    await refreshNoteTitles();
  });
}

async function save(update, nextId = activeId) {
  if (busy || pendingSave) return;
  const draft = structuredClone(state);
  update(draft.boards, draft.boards.find(board => board.id === activeId));
  // 按整份 JSON 的 UTF-8 字节数检查。超限时留在表单中，可直接缩减内容。
  if (new TextEncoder().encode(JSON.stringify(draft)).byteLength > maxBytes) {
    throw Error(tr('看板数据超过 4 MiB，请减少内容后再保存。', 'Board data exceeds 4 MiB. Reduce the content and save again.'));
  }
  pendingSave = { draft, nextId, reloadRequired: false };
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
  });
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

function editBoard(board) {
  return form(tr('看板名称', 'Board name'), [nameField(board?.title)], ({name}) => {
    const id = board?.id ?? uid();
    return save((boards, selected) => {
      if (board) selected.title = name.trim();
      else {
        const titles = [tr('待做', 'To do'), tr('进行中', 'In progress'), tr('完成', 'Done')];
        boards.push({id, title: name.trim(), columns: titles.map(title => ({id: uid(), title, cards: []}))});
      }
    }, id);
  });
}

function editColumn(column) {
  return form(tr('列名称', 'List name'), [nameField(column?.title)], ({name}) =>
    save((_, board) => {
      if (column) board.columns.find(item => item.id === column.id).title = name.trim();
      else board.columns.push({id: uid(), title: name.trim(), cards: []});
    })
  );
}

async function move(card, destination, before) {
  if (before?.id === card.id) return;
  await save((_, board) => {
    const source = board.columns.find(column => column.cards.some(item => item.id === card.id));
    const [item] = source.cards.splice(source.cards.findIndex(candidate => candidate.id === card.id), 1);
    const target = board.columns.find(column => column.id === destination.id).cards;
    const index = before ? target.findIndex(candidate => candidate.id === before.id) : -1;
    target.splice(index < 0 ? target.length : index, 0, item);
  });
}

function editCard(column, card) {
  const commands = [['edit', tr('保存卡片', 'Save card')], ['pick', tr('保存并关联笔记', 'Save and link note')]];
  if (card?.noteId) {
    commands.push(['unlink', tr('取消关联', 'Unlink from this card')]);
  }
  if (card) commands.push(['delete', tr('删除卡片', 'Delete card')]);
  return form(tr('卡片', 'Card'), [
    {key: 'title', label: tr('标题', 'Title'), value: card?.title, required: true},
    {key: 'details', label: tr('说明', 'Details'), type: 'textarea', value: card?.details},
    {key: 'column', label: tr('所在列', 'List'), options: current().columns.map(c => [c.id, c.title]), value: column.id},
    {key: 'command', label: tr('操作', 'Action'), options: commands, value: 'edit'}
  ], async values => {
    const {command, title, details} = values;
    if (command === 'delete' && !await form(tr('删除这张卡片？', 'Delete this card?'), [])) return false;
    let noteId = card?.noteId ?? null;
    if (command === 'pick') {
      noteId = await lionote.call('notes.pick');
      if (noteId === null) return false;
      if (!hasText(noteId)) throw Error(tr('无法识别所选笔记。', 'Invalid note selection.'));
    }
    if (command === 'unlink') noteId = null;
    await save((_, board) => {
      const source = board.columns.find(item => item.id === column.id);
      const index = source.cards.findIndex(item => item.id === card?.id);
      if (index >= 0) source.cards.splice(index, 1);
      if (command === 'delete') return;
      const target = board.columns.find(item => item.id === values.column);
      const position = target === source && index >= 0 ? index : target.cards.length;
      target.cards.splice(position, 0, {...card, id: card?.id ?? uid(), title: title.trim(), details, noteId});
    });
  });
}

function columnHeader(element, column) {
  action(element, '+', () => editCard(column, null)).title = tr('添加卡片', 'Add card');
  action(element, '✎', () => editColumn(column)).title = tr('重命名列', 'Rename list');
  if (!column.cards.length && current().columns.length > 1) {
    action(element, '×', async () => {
      if (await form(tr('删除这个空列？', 'Delete empty list?'), [])) {
        await save((_, board) => board.columns.splice(board.columns.findIndex(item => item.id === column.id), 1));
      }
    }).title = tr('删除空列', 'Delete empty list');
  }
}

function render() {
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
  if (!current()) activeId = state.boards[0]?.id;
  const boards = pendingSave?.draft.boards ?? state.boards;
  const board = boards.find(item => item.id === (pendingSave ? pendingSave.nextId : activeId)) ?? boards[0];
  if (pendingSave) {
    if (board) {
      const heading = document.createElement('h2');
      heading.textContent = board.title;
      bar.append(heading);
    }
    if (!pendingSave.reloadRequired) action(bar, tr('重试保存', 'Retry save'), saveDraft);
    action(bar, tr('放弃草稿并读取最新版', 'Discard draft and load latest'), load);
  } else {
    if (board) select(bar, tr('选择看板', 'Select board'), boards.map(item => [item.id, item.title]), board.id, id => {
      activeId = id;
      render();
    });
    action(bar, tr('新建看板', 'New board'), () => editBoard(null));
    if (board) {
      action(bar, tr('添加列', 'Add list'), () => editColumn(null));
      action(bar, tr('重命名看板', 'Rename board'), () => editBoard(board));
      action(bar, tr('删除看板', 'Delete board'), async () => {
        if (await form(tr('删除这个看板及其中的卡片？', 'Delete this board and all its cards?'), [])) {
          await save(items => items.splice(items.findIndex(item => item.id === board.id), 1));
        }
      });
      if (linkedIds().length) action(bar, tr('刷新笔记标题', 'Refresh note titles'), () => runBusy(refreshNoteTitles));
    }
  }
  if (!board) {
    content.textContent = tr('新建看板后可以添加卡片。', 'Create a board to add cards.');
    return;
  }
  renderBoard(board.columns, {
    click: (card, column) => editCard(column, card),
    drop: move,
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

lionote.ready.then(load).catch(report);
