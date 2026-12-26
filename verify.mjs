import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strFromU8, unzipSync } from 'fflate';
import { chromium } from 'playwright-core';

const project = dirname(fileURLToPath(import.meta.url));
// 默认只模拟公开的页面接口。传入宿主目录时用实际 host.html 和 sdk.js 重跑同一组用例。
function testSdk() {
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const pending = new Map();
  let nextId = 0;
  window.addEventListener('message', ({ source, data }) => {
    if (source !== parent) return;
    if (data.theme) {
      const root = document.documentElement;
      root.lang = data.theme.lang;
      root.style.colorScheme = data.theme.mode;
      for (const [key, value] of Object.entries(data.theme.css)) {
        root.style.setProperty('--ln-' + key, value);
      }
      resolveReady();
      window.dispatchEvent(new Event('lionote-theme'));
      return;
    }
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.error) request.reject(Object.assign(new Error(data.error), { code: data.code }));
    else request.resolve(data.value);
  });
  window.lionote = {
    ready,
    async call(method, value = null) {
      await ready;
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        parent.postMessage({ id, method, value }, '*');
      });
    },
  };
}

function testHost() {
  const frame = document.querySelector('iframe');
  window.applyPluginTheme = theme => frame.contentWindow.postMessage({ theme }, '*');
  window.mountPlugin = async (html, token, theme) => {
    await window.invoke('lionotePage', token, '@ready');
    window.addEventListener('message', async ({ source, data }) => {
      if (source !== frame.contentWindow) return;
      const result = await window.invoke('lionotePage', token, data.method, data.value);
      source.postMessage({ id: data.id, ...result }, '*');
    });
    frame.onload = () => window.applyPluginTheme(theme);
    frame.srcdoc = html;
  };
}

const hostDirectory = process.argv[2] && resolve(process.argv[2]);
const host = hostDirectory
  ? readFileSync(join(hostDirectory, 'host.html'), 'utf8')
  : `<!doctype html><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>
    <iframe sandbox="allow-scripts"></iframe><script>(${testHost})();</script>`;
const sdk = hostDirectory ? readFileSync(join(hostDirectory, 'sdk.js'), 'utf8') : `(${testSdk})();`;
const zipManifest = JSON.parse(readFileSync(join(project, 'manifest.json'), 'utf8'));
const archive = unzipSync(readFileSync(join(project, `${zipManifest.id}-${zipManifest.version}.zip`)));
const manifest = JSON.parse(strFromU8(archive['manifest.json']));
assert.deepEqual(manifest, zipManifest);
assert.equal(manifest.id, 'studio.project-board');
assert.equal(manifest.version, JSON.parse(readFileSync(join(project, 'package.json'), 'utf8')).version);
assert.deepEqual(manifest.permissions.toSorted(), ['notes.linkTitles', 'notes.open', 'notes.pick', 'storage.read', 'storage.write']);
assert.deepEqual(Object.keys(archive).sort(), ['index.html', 'manifest.json']);
assert.deepEqual(manifest.platforms, ['windows']);
assert.equal(manifest.minSdkVersion, '1.0.0');
assert.equal(manifest.network.enabled, false);
assert.equal(manifest.contributions[0].slot, 'home.bottomMenu');
const pageHtml = strFromU8(archive[manifest.views[0].entry]).replace('<head>', '<head><script>' + sdk + '</script>');

const noteId = number => `91af06a8-08e9-471b-8edc-${String(number).padStart(12, '0')}`;
const linkedOriginal = noteId(1);
const linkedLater = noteId(206);
const pickedId = noteId(207);
const existingCards = [{ id: 'old-card', title: '旧卡片', details: '保留说明', noteId: linkedOriginal, extra: { order: 2 } }];
const legacyBoard = { id: 'legacy-board', title: '已有项目', columns: [
  { id: 'old-todo', title: '待做', cards: existingCards },
  { id: 'old-done', title: '完成', cards: [] },
] };
const largeBoard = { id: 'large-board', title: '大量关联', columns: [{
  id: 'large-column', title: '归档', cards: [
    { id: 'duplicate-a', title: '重复编号甲', noteId: linkedOriginal },
    ...Array.from({ length: 205 }, (_, index) => ({ id: `history-${index}`, title: `归档卡片 ${index}`, noteId: noteId(index + 2) })),
    { id: 'duplicate-b', title: '重复编号乙', noteId: linkedOriginal },
  ],
}] };

const theme = { lang: 'zh-CN', mode: 'light', css: {
  bg: '#ffffff', panel: '#f0f0f0', text: '#252525', accent: '#447788', border: '#999999', size: '14px', font: 'Arial',
} };
const method = name => calls.filter(call => call.method === name);
const calls = [];
const heldCalls = new Map();
let storage = null;
let storageRevision = 0;
let failNextWrite = false;
let failNextRead = false;
let unsupportedNextRead = false;
// 与 plugin_web_page.dart 桥接后的错误一致。
const installedFailure = { error: '操作未完成，请检查当前内容后重试。', code: 'OPERATION_FAILED' };
const trialConflict = { error: '插件数据已更新，请重新读取', code: 'OPERATION_REJECTED' };
let pickerResult = null;
let failNextPick = false;
let failNextTitles = false;
let openedNote;
const titles = new Map([
  [linkedOriginal, '研发 <路线图>'],
  [linkedLater, '第二批笔记标题'],
  [pickedId, '来自笔记选择器'],
]);

const browser = await chromium.launch({
  channel: process.env.PLUGIN_TEST_BROWSER ?? 'chrome',
  headless: true,
});
try {
  const context = await browser.newContext({ offline: true });
  const httpRequests = [];
  context.on('request', request => {
    if (/^https?:/.test(request.url())) httpRequests.push(request.url());
  });
  context.on('websocket', socket => httpRequests.push(socket.url()));
  const browserErrors = [];
  async function createWindow(conflictError = installedFailure) {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('framenavigated', frame => { if (frame.url().startsWith('lionote:')) browserErrors.push(frame.url()); });
    page.on('pageerror', error => browserErrors.push(error.message));
    page.on('console', msg => { if (msg.type() === 'error') browserErrors.push(msg.text()); });
    let readRevision;
    let pendingTitleRequest = false;
    await page.exposeFunction('invoke', async (handler, token, name, value) => {
      assert.equal(handler, 'lionotePage');
      assert.equal(token, 'project-board-test');
      if (name === '@ready') {
        readRevision = undefined;
        return { value: null };
      }
      assert.ok(manifest.permissions.includes(name), `未声明的调用：${name}`);
      calls.push({ method: name, value });
      if (heldCalls.has(name)) await heldCalls.get(name);
      switch (name) {
        case 'storage.read':
          if (failNextRead) {
            failNextRead = false;
            return installedFailure;
          }
          readRevision = storageRevision;
          if (unsupportedNextRead) {
            unsupportedNextRead = false;
            return { value: { version: 2, boards: [] } };
          }
          return { value: storage };
        case 'storage.write':
          assert.notEqual(readRevision, undefined, '写入前必须成功读取');
          const serialized = JSON.stringify(value);
          assert.ok(Buffer.byteLength(serialized) <= 4 * 1024 * 1024);
          for (const title of titles.values()) assert.ok(!serialized.includes(title), '笔记标题不得缓存到插件空间');
          if (readRevision !== storageRevision) return conflictError;
          if (failNextWrite) {
            failNextWrite = false;
            return installedFailure;
          }
          storage = value;
          readRevision = ++storageRevision;
          return { value: null };
        case 'notes.linkTitles': {
          assert.equal(pendingTitleRequest, false, '笔记标题查询必须串行');
          assert.ok(value.length <= 200, '每次最多查询 200 个编号');
          pendingTitleRequest = true;
          await new Promise(done => setTimeout(done, 25));
          pendingTitleRequest = false;
          if (failNextTitles) {
            failNextTitles = false;
            return installedFailure;
          }
          return { value: Object.fromEntries(value.filter(id => titles.has(id)).map(id => [id, titles.get(id)])) };
        }
        case 'notes.pick':
          if (failNextPick) {
            failNextPick = false;
            return installedFailure;
          }
          return { value: pickerResult };
        case 'notes.open':
          if (!titles.has(value)) return installedFailure;
          openedNote = value;
          return { value: null };
        default:
          throw new Error(`未覆盖的调用：${name}`);
      }
    });
    return page;
  }

  const page = await createWindow();
  async function open(page, readyButton = '更多操作', initialTheme = theme) {
    await page.goto('data:text/html;base64,' + Buffer.from(host).toString('base64'));
    await page.evaluate(({ html, theme }) => {
      window.flutter_inappwebview = { callHandler: window.invoke };
      window.mountPlugin(html, 'project-board-test', theme);
    }, { html: pageHtml, theme: initialTheme });
    const frame = page.frameLocator('iframe');
    await button(frame, readyButton).waitFor();
    assert.equal(await frame.locator('head meta[name="lionote-page-layout"]').getAttribute('content'), 'inline-title');
    return frame;
  }

  async function waitForNote(id) {
    for (let attempt = 0; attempt < 80 && openedNote !== id; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(openedNote, id);
  }

  const button = (frame, name) => frame.getByRole('button', { name, exact: true });
  const lane = (frame, index) => frame.locator('#board .board-lane').nth(index);
  async function changeBoard(frame, title) {
    await frame.getByLabel('选择看板').selectOption({ label: title });
    await frame.locator('#content:not([inert])').waitFor();
    assert.equal(storage.activeBoardId, storage.boards.find(board => board.title === title).id);
  }
  const cardWithTitle = (frame, title) => frame.locator('.board-card').filter({ hasText: title });
  const reloadDraft = '放弃草稿并读取最新版';
  async function discardDraft(target) {
    await button(target, reloadDraft).click();
    await button(target, '放弃草稿').click();
  }

  const field = (frame, name) => frame.getByRole('dialog').last().getByLabel(name, { exact: true });
  const column = (frame, index) => frame.locator('#board .board-column').nth(index);
  async function boardAction(frame, label) {
    await button(frame, '更多操作').click();
    await button(frame, label).click();
  }

  async function addCard(frame, title) {
    await button(column(frame, 0), '添加卡片').first().click();
    await frame.getByLabel('标题', { exact: true }).fill(title);
    await button(frame, '确定').click();
  }

  async function dragCard(frame, title, destination) {
    await cardWithTitle(frame, title).dragTo(lane(frame, destination));
  }

  async function checkFeedback(methodName, message, start) {
    const { promise, resolve } = Promise.withResolvers();
    heldCalls.set(methodName, promise);
    try {
      const pending = start();
      await page.frameLocator('iframe').locator('#status').filter({ hasText: message }).waitFor({ timeout: 1500 });
      resolve();
      await pending;
    } finally {
      heldCalls.delete(methodName);
      resolve();
    }
  }

  // 启动时读取失败或数据版本过新，都不能误把已有数据当空看板覆盖。
  failNextRead = true;
  let frame;
  await checkFeedback('storage.read', '正在读取看板', async () => {
    frame = await open(page, '重试读取');
  });
  assert.equal(await button(frame, '新建看板').count(), 0);
  unsupportedNextRead = true;
  await button(frame, '重试读取').click();
  await frame.getByRole('alert').filter({ hasText: '看板格式不受支持' }).waitFor();
  await button(frame, '重试读取').click();
  await button(frame, '新建看板').waitFor();
  assert.equal(method('storage.read').length, 3);
  assert.equal(method('storage.write').length, 0);
  assert.equal(method('notes.linkTitles').length, 0);
  assert.equal(await lane(frame, 0).count(), 0);
  assert.equal(await button(frame, '新建看板').count(), 1);
  await button(frame, '新建看板').click();
  await frame.getByLabel('名称', { exact: true }).fill('   ');
  await button(frame, '确定').click();
  await frame.locator('dialog [role="alert"]').waitFor();
  assert.equal(method('storage.write').length, 0);
  await frame.getByLabel('名称', { exact: true }).fill('首个看板');
  await button(frame, '确定').click();
  await lane(frame, 2).locator('.quick-add').waitFor();
  assert.deepEqual(storage.boards[0].columns.map(column => column.cards), [[], [], []]);
  assert.deepEqual(storage.boards[0].columns.map(column => column.status), ['todo', 'doing', 'done']);

  // 看板的扩展字段也计入总字节数，中文输入用 UTF-8 长度计算。
  storage.extra = 'a'.repeat(4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(storage)) - 500);
  storageRevision++;
  frame = await open(page);
  const writesBeforeLargeCard = method('storage.write').length;
  await addCard(frame, '大卡片');
  await cardWithTitle(frame, '大卡片').waitFor();
  await cardWithTitle(frame, '大卡片').click();
  const details = frame.getByLabel('说明', { exact: true });
  await details.fill('中'.repeat(200));
  await button(frame, '确定').click();
  await frame.locator('dialog [role="alert"]').filter({ hasText: '4 MiB' }).waitFor();
  assert.equal(await details.inputValue(), '中'.repeat(200));
  assert.equal(method('storage.write').length, writesBeforeLargeCard + 1);
  await details.fill('缩减说明');
  await button(frame, '确定').click();
  await cardWithTitle(frame, '缩减说明').waitFor();
  assert.equal(storage.boards[0].columns[0].cards[0].details, '缩减说明');

  storage = structuredClone({ version: 1, boards: [legacyBoard, largeBoard] });
  storageRevision++;
  frame = await open(page);
  await frame.getByRole('link', { name: '研发 <路线图>', exact: true }).waitFor();
  const titleBatches = method('notes.linkTitles').map(call => call.value);
  assert.deepEqual(titleBatches.map(batch => batch.length), [200, 6]);
  const requestedIds = titleBatches.flat();
  assert.equal(requestedIds.length, new Set(requestedIds).size);
  assert.equal(requestedIds[0], linkedOriginal);
  assert.equal(titleBatches[1].at(-1), linkedLater);
  const originalLink = frame.getByRole('link', { name: '研发 <路线图>', exact: true });
  assert.equal(await originalLink.getAttribute('href'), null);
  await originalLink.click();
  await waitForNote(linkedOriginal);
  await checkFeedback('storage.write', '正在保存', () => changeBoard(frame, '大量关联'));
  await frame.getByRole('link', { name: '第二批笔记标题', exact: true }).waitFor();
  frame = await open(page);
  await frame.getByRole('link', { name: '第二批笔记标题', exact: true }).waitFor();
  assert.equal(await frame.getByLabel('选择看板').inputValue(), largeBoard.id);

  await boardAction(frame, '新建看板');
  await frame.getByLabel('名称', { exact: true }).fill('发布 <2026>');
  await button(frame, '确定').click();
  await lane(frame, 2).locator('.quick-add').waitFor();
  const storedWithNewBoard = structuredClone(storage);
  assert.equal(storedWithNewBoard.boards.at(-1).title, '发布 <2026>');
  const beforeWrite = method('storage.write').length;
  const readsBeforeRetry = method('storage.read').length;
  failNextWrite = true;
  await addCard(frame, '中文草稿 <说明>');
  await frame.getByRole('alert').filter({ hasText: '保存失败，已保留看板草稿。' }).waitFor();
  await lane(frame, 0).getByText('中文草稿 <说明>', { exact: true }).waitFor();
  assert.equal(await frame.locator('#content').evaluate(el => el.inert), true);
  assert.deepEqual(storage, storedWithNewBoard);
  await button(frame, '重试保存').click();
  await frame.getByRole('combobox', { name: '选择看板' }).waitFor();
  const draftWrites = method('storage.write').slice(beforeWrite);
  assert.equal(draftWrites.length, 2);
  assert.deepEqual(draftWrites[0].value, draftWrites[1].value);
  assert.equal(method('storage.read').length, readsBeforeRetry);
  assert.equal(await frame.locator('#content').evaluate(el => el.inert), false);
  const afterRetry = structuredClone(storage);
  assert.deepEqual(storage.boards[0], legacyBoard);
  assert.deepEqual(storage.boards[1], largeBoard);
  assert.equal(afterRetry.boards.at(-1).columns[0].cards[0].title, '中文草稿 <说明>');

  failNextWrite = true;
  await dragCard(frame, '中文草稿 <说明>', 1);
  await frame.getByRole('alert').filter({ hasText: '保存失败' }).waitFor();
  await lane(frame, 1).getByText('中文草稿 <说明>').waitFor();
  assert.deepEqual(storage, afterRetry);
  await discardDraft(frame);
  await lane(frame, 0).getByText('中文草稿 <说明>').waitFor();
  await dragCard(frame, '中文草稿 <说明>', 1);
  await lane(frame, 1).getByText('中文草稿 <说明>').waitFor();
  assert.equal(storage.boards.at(-1).columns[1].cards[0].title, '中文草稿 <说明>');

  // 同列把末张卡片拖到第一张之前，再通过移动对话框调整位置。
  await addCard(frame, '排序甲');
  await cardWithTitle(frame, '排序甲').waitFor();
  await addCard(frame, '排序乙');
  await cardWithTitle(frame, '排序乙').waitFor();
  await cardWithTitle(frame, '排序乙').dragTo(cardWithTitle(frame, '排序甲'), {
    targetPosition: { x: 20, y: 5 },
  });
  const firstTitle = lane(frame, 0).locator('.board-card strong').first();
  await firstTitle.filter({ hasText: '排序乙' }).waitFor();
  assert.deepEqual(storage.boards.at(-1).columns[0].cards.map(card => card.title), ['排序乙', '排序甲']);
  await cardWithTitle(frame, '排序乙').hover();
  await button(frame, '移动卡片 排序乙').click();
  await frame.getByLabel('目标列').selectOption({ index: 2 });
  await button(frame, '移动').click();
  await cardWithTitle(lane(frame, 2), '排序乙').waitFor();
  assert.equal(storage.boards.at(-1).columns[2].cards[0].title, '排序乙');
  await dragCard(frame, '排序甲', 2);
  await cardWithTitle(lane(frame, 2), '排序甲').waitFor();
  assert.equal(storage.boards.at(-1).columns[0].cards.length, 0);

  const writesBeforePicker = method('storage.write').length;
  await button(column(frame, 0), '添加卡片').first().click();
  await frame.getByLabel('标题', { exact: true }).fill('带关联笔记的卡片');
  await frame.getByLabel('说明', { exact: true }).fill('保留输入 <2026>');
  failNextPick = true;
  await button(frame, '关联笔记').click();
  await frame.locator('dialog [role="alert"]').filter({ hasText: installedFailure.error }).waitFor();
  await button(frame, '关联笔记').click();
  await frame.locator('dialog form:not([inert])').waitFor();
  assert.equal(await frame.getByLabel('标题', { exact: true }).inputValue(), '带关联笔记的卡片');
  await button(frame, '关联笔记').waitFor();
  assert.equal(await frame.getByLabel('说明', { exact: true }).inputValue(), '保留输入 <2026>');
  assert.equal(method('notes.pick').length, 2);
  assert.equal(method('storage.write').length, writesBeforePicker);
  pickerResult = pickedId;
  await button(frame, '关联笔记').click();
  await button(frame, '取消关联').waitFor();
  await frame.getByRole('dialog').getByText('来自笔记选择器', { exact: true }).waitFor();
  assert.equal(method('storage.write').length, writesBeforePicker);
  await button(frame, '确定').click();
  const newLink = frame.getByRole('link', { name: '来自笔记选择器', exact: true });
  await newLink.waitFor();
  assert.equal(await newLink.getAttribute('href'), null);
  await newLink.click();
  await waitForNote(pickedId);
  assert.equal(storage.boards.at(-1).columns[0].cards[0].noteId, pickedId);
  assert.deepEqual(storage.boards[0], legacyBoard);
  assert.deepEqual(storage.boards[1], largeBoard);

  titles.set(linkedOriginal, '改名后的原关联');
  frame = await open(page);
  await changeBoard(frame, '已有项目');
  await frame.getByRole('link', { name: '改名后的原关联', exact: true }).waitFor();
  await changeBoard(frame, '发布 <2026>');
  await lane(frame, 0).getByRole('link', { name: '来自笔记选择器', exact: true }).waitFor();
  await lane(frame, 1).getByText('中文草稿 <说明>').waitFor();
  await page.evaluate(theme => window.applyPluginTheme(theme), { ...theme, mode: 'dark', css: {
    ...theme.css, bg: '#151515', panel: '#323232', text: '#eeeeee', size: '18px',
  } });
  const appearance = await frame.locator('body').evaluate(el => new Promise((done, reject) => {
    setTimeout(() => reject(new Error('主题更新超时')), 4000);
    function measure() {
      const css = getComputedStyle(el);
      if (css.backgroundColor !== 'rgb(21, 21, 21)') return requestAnimationFrame(measure);
      done([css.backgroundColor, css.color, css.fontSize, isSecureContext]);
    }
    measure();
  }));
  assert.deepEqual(appearance, ['rgb(21, 21, 21)', 'rgb(238, 238, 238)', '18px', false]);

  // 标题读取失败时和用户撤销授权后都应隐藏旧标题，卡片本身仍可编辑。
  const beforeRefresh = method('storage.write').length;
  failNextTitles = true;
  await boardAction(frame, '刷新笔记标题');
  await newLink.waitFor({ state: 'hidden' });
  await frame.getByRole('alert').filter({ hasText: '无法刷新笔记标题' }).waitFor();
  await boardAction(frame, '刷新笔记标题');
  await newLink.waitFor();
  titles.delete(pickedId);
  await newLink.click();
  await frame.getByRole('alert').filter({ hasText: '无法打开关联笔记' }).waitFor();
  await newLink.waitFor({ state: 'hidden' });
  titles.set(pickedId, '来自笔记选择器');
  await boardAction(frame, '刷新笔记标题');
  await newLink.waitFor();
  titles.delete(pickedId);
  await boardAction(frame, '刷新笔记标题');
  await newLink.waitFor({ state: 'hidden' });
  assert.equal(method('storage.write').length, beforeRefresh);
  assert.equal(storage.boards.at(-1).columns[0].cards[0].noteId, pickedId);
  await cardWithTitle(frame, '带关联笔记的卡片').click();
  await button(frame, '取消关联').waitFor();
  assert.ok(!(await frame.locator('body').innerText()).includes('来自笔记选择器'));
  assert.equal(await frame.getByRole('option', { name: '打开关联笔记', exact: true }).count(), 0);
  await button(frame, '取消关联').click();
  assert.ok(await button(frame, '关联笔记').evaluate(el => el === document.activeElement));
  assert.equal(storage.boards.at(-1).columns[0].cards[0].noteId, pickedId);
  await button(frame, '确定').click();
  await frame.locator('dialog').waitFor({ state: 'hidden' });
  await button(frame, '更多操作').waitFor();
  assert.ok(!storage.boards.at(-1).columns[0].cards[0].noteId);
  assert.equal(storage.boards.at(-1).columns[0].cards[0].details, '保留输入 <2026>');

  const peerPage = await createWindow();
  let peer = await open(peerPage);
  await changeBoard(peer, '发布 <2026>');
  await addCard(peer, '第二个窗口已保存的卡片');
  await cardWithTitle(peer, '第二个窗口已保存的卡片').waitFor();
  const peerSnapshot = structuredClone(storage);
  const readsBeforeConflict = method('storage.read').length;
  const writesBeforeConflict = method('storage.write').length;
  const firstWindowCard = '第一个窗口的卡片';
  await addCard(frame, firstWindowCard);
  const saveFailure = frame.getByRole('alert').filter({ hasText: installedFailure.error });
  await saveFailure.waitFor();
  await cardWithTitle(frame, firstWindowCard).waitFor();
  assert.deepEqual(storage, peerSnapshot);
  await button(frame, '重试保存').click();
  await saveFailure.waitFor();
  const rejectedWrites = method('storage.write').slice(writesBeforeConflict);
  assert.equal(rejectedWrites.length, 2);
  assert.deepEqual(rejectedWrites[0].value, rejectedWrites[1].value);
  assert.equal(method('storage.read').length, readsBeforeConflict);
  assert.deepEqual(storage, peerSnapshot);

  failNextRead = true;
  await discardDraft(frame);
  await frame.getByRole('alert').filter({ hasText: '读取最新版失败，已保留看板草稿。' }).waitFor();
  await cardWithTitle(frame, firstWindowCard).waitFor();
  assert.equal(await frame.locator('#content').evaluate(el => el.inert), true);
  assert.equal(await button(frame, '重试保存').count(), 0);
  assert.deepEqual(storage, peerSnapshot);

  unsupportedNextRead = true;
  await discardDraft(frame);
  await frame.getByRole('alert').filter({ hasText: '看板格式不受支持' }).waitFor();
  await cardWithTitle(frame, firstWindowCard).waitFor();
  assert.equal(await button(frame, '重试保存').count(), 0);
  await discardDraft(frame);
  await cardWithTitle(frame, '第二个窗口已保存的卡片').waitFor();
  assert.equal(await cardWithTitle(frame, firstWindowCard).count(), 0);
  assert.equal(await frame.locator('#status[role="status"]').textContent(), '');
  assert.equal(method('storage.read').length, readsBeforeConflict + 3);
  assert.equal(method('storage.write').length, writesBeforeConflict + 2);
  assert.deepEqual(storage, peerSnapshot);

  await addCard(frame, firstWindowCard);
  await cardWithTitle(frame, firstWindowCard).waitFor();
  const latestCards = storage.boards.at(-1).columns[0].cards;
  assert.deepEqual(latestCards.slice(0, -1), peerSnapshot.boards.at(-1).columns[0].cards);
  assert.equal(latestCards.at(-1).title, firstWindowCard);
  peer = await open(peerPage);
  await changeBoard(peer, '发布 <2026>');
  await cardWithTitle(peer, '第二个窗口已保存的卡片').waitFor();
  await cardWithTitle(peer, firstWindowCard).waitFor();

  const trialPage = await createWindow(trialConflict);
  const trial = await open(trialPage);
  await changeBoard(trial, '发布 <2026>');
  await addCard(frame, '第二次更新后的卡片');
  await cardWithTitle(frame, '第二次更新后的卡片').waitFor();
  const draftDetails = '第一行 <保留>\n第二行\n第三行\n第四行 完整输入';
  async function saveFullDraft(target, title) {
    await button(column(target, 0), '添加卡片').first().click();
    await field(target, '标题').fill(title);
    await field(target, '说明').fill(draftDetails);
    await field(target, '优先级').selectOption('high');
    await field(target, '截止日期').fill('2028-02-29');
    await field(target, '标签').fill('设计, 验收');
    await button(target, '关联笔记').click();
    await button(target, '取消关联').waitFor();
    await field(target, '说明').press('Control+Enter');
  }
  async function checkDraft(target, title) {
    const reads = method('storage.read').length;
    const writes = method('storage.write').length;
    await button(target, '查看草稿').click();
    const area = target.locator('dialog textarea[readonly]');
    const value = await area.inputValue();
    for (const part of [title, draftDetails, '高', '2028-02-29', '设计', '验收', pickedId, '发布 <2026>']) {
      assert.ok(value.includes(part), '缺少草稿内容：' + part);
    }
    await button(target, '全选草稿').click();
    assert.ok(await area.evaluate(el => el === document.activeElement &&
      el.selectionStart === 0 && el.selectionEnd === el.value.length));
    await button(target, '关闭').click();
    await button(target, reloadDraft).waitFor();
    assert.equal(method('storage.read').length, reads);
    assert.equal(method('storage.write').length, writes);
  }
  pickerResult = pickedId;
  await saveFullDraft(trial, '试用窗口的草稿');
  await trial.getByRole('alert').filter({ hasText: '看板数据已有更新，已保留草稿。' }).waitFor();
  await cardWithTitle(trial, '试用窗口的草稿').waitFor();
  await checkDraft(trial, '试用窗口的草稿');
  assert.equal(await button(trial, '重试保存').count(), 0);
  await discardDraft(trial);
  await cardWithTitle(trial, '第二次更新后的卡片').waitFor();
  assert.equal(await cardWithTitle(trial, '试用窗口的草稿').count(), 0);
  failNextWrite = true;
  await saveFullDraft(trial, '写入失败的草稿');
  await button(trial, '重试保存').waitFor();
  await checkDraft(trial, '写入失败的草稿');
  await discardDraft(trial);
  await cardWithTitle(trial, '第二次更新后的卡片').waitFor();

  // 无扩展字段的旧卡片可直接编辑。筛选后拖动要按真实卡片定位，保留隐藏卡片和扩展字段。
  const beforeEdit = structuredClone(storage.boards.slice(1));
  frame = await open(page);
  await changeBoard(frame, '已有项目');
  await cardWithTitle(frame, '旧卡片').click();
  assert.equal(await field(frame, '优先级').inputValue(), '');
  assert.equal(await field(frame, '截止日期').inputValue(), '');
  assert.equal(await field(frame, '标签').inputValue(), '');
  await field(frame, '优先级').selectOption('high');
  await field(frame, '截止日期').fill('2024-02-29');
  await field(frame, '标签').fill(' 设计，测试, 设计, , ');
  await button(frame, '确定').click();
  await cardWithTitle(frame, '旧卡片').locator('.priority[data-priority="high"]').waitFor();
  await cardWithTitle(frame, '旧卡片').locator('.due.overdue[data-due="2024-02-29"]').waitFor();
  assert.deepEqual(await cardWithTitle(frame, '旧卡片').locator('.card-tag').allTextContents(), ['设计', '测试']);
  const enriched = storage.boards[0].columns[0].cards[0];
  assert.deepEqual(enriched, { ...existingCards[0], priority: 'high', due: '2024-02-29', tags: ['设计', '测试'] });
  assert.deepEqual(storage.boards.slice(1), beforeEdit);
  await addCard(frame, '隐藏项');
  await cardWithTitle(frame, '隐藏项').waitFor();
  await addCard(frame, '末尾项');
  await cardWithTitle(frame, '末尾项').click();
  await field(frame, '优先级').selectOption('medium');
  await field(frame, '标签').fill('测试');
  await button(frame, '确定').click();
  await cardWithTitle(frame, '末尾项').locator('.priority[data-priority="medium"]').waitFor();
  const search = frame.getByRole('searchbox', { name: '搜索卡片' });
  const beforeFilters = method('storage.write').length;
  assert.equal(await search.isVisible(), false);
  await button(frame, '搜索卡片').click();
  assert.ok(await search.evaluate(el => el === document.activeElement));
  await search.fill('改名后的原关联');
  await cardWithTitle(frame, '旧卡片').waitFor();
  assert.equal(await frame.locator('.board-card').count(), 1);
  await search.press('Escape');
  await search.waitFor({ state: 'hidden' });
  assert.equal(await frame.locator('.board-card').count(), 3);
  await button(frame, '搜索卡片').click();
  assert.equal(await search.inputValue(), '');
  await search.fill('保留说明');
  await cardWithTitle(frame, '旧卡片').waitFor();
  assert.equal(await frame.locator('.board-card').count(), 1);
  await search.fill('测试');
  await cardWithTitle(frame, '末尾项').waitFor();
  assert.equal(await frame.locator('.board-card').count(), 2);
  assert.equal(await column(frame, 0).locator('.board-count').textContent(), '2/3');
  await search.fill('找不到这张卡');
  await frame.locator('.board-card').first().waitFor({ state: 'hidden' });
  await button(frame, '清空筛选').click();
  assert.equal(await search.inputValue(), '');
  const filterButton = button(frame, '筛选');
  assert.equal(await filterButton.getAttribute('aria-pressed'), 'false');
  await search.fill('测试');
  await button(frame, '筛选').click();
  await frame.getByLabel('标签', { exact: true }).selectOption({ label: '测试' });
  await frame.getByLabel('优先级', { exact: true }).selectOption('high');
  await cardWithTitle(frame, '末尾项').waitFor({ state: 'hidden' });
  assert.equal(await filterButton.getAttribute('aria-pressed'), 'true');
  await filterButton.locator('.filter-count').filter({ hasText: '2' }).waitFor();
  await search.fill('');
  await button(frame, '筛选').click();
  assert.equal(await frame.locator('.board-card').count(), 1);
  await frame.getByLabel('优先级', { exact: true }).selectOption('');
  await button(frame, '完成').click();
  await cardWithTitle(frame, '末尾项').waitFor();
  assert.equal(method('storage.write').length, beforeFilters);
  await cardWithTitle(frame, '末尾项').dragTo(cardWithTitle(frame, '旧卡片'), { targetPosition: { x: 12, y: 3 } });
  await lane(frame, 0).locator('.board-card strong').first().filter({ hasText: '末尾项' }).waitFor();
  assert.deepEqual(storage.boards[0].columns[0].cards.map(card => card.title), ['末尾项', '旧卡片', '隐藏项']);
  // 筛选后的空列没有快速添加按钮，占位仍应对齐首张卡片。
  const filteredCard = await cardWithTitle(frame, '旧卡片').boundingBox();
  const filteredLane = await lane(frame, 1).boundingBox();
  await page.mouse.move(filteredCard.x + 20, filteredCard.y + 20);
  await page.mouse.down();
  await page.mouse.move(filteredLane.x + 40, filteredLane.y + 120);
  const filteredSlot = await lane(frame, 1).locator('.drop-slot').boundingBox();
  await page.mouse.up();
  await cardWithTitle(lane(frame, 1), '旧卡片').waitFor();
  // 完成列会收起逾期提示，落下后卡片高度随内容变化。
  const filteredResult = await lane(frame, 1).locator('.board-item').boundingBox();
  assert.equal(filteredResult.y, filteredSlot.y);
  assert.equal(filteredResult.x, filteredSlot.x);
  assert.equal(filteredResult.width, filteredSlot.width);
  assert.equal((await frame.locator('.board-progress').innerText()).replace(/\s/g, ''), '1/3');
  assert.deepEqual(storage.boards[0].columns[1].cards, [enriched]);
  // 旧列未记录状态，按标题识别。移动到完成列只改变展示，保存的截止日期仍在。
  assert.equal(await column(frame, 1).getAttribute('data-status'), 'done');
  assert.equal(await lane(frame, 1).locator('.due').getAttribute('data-due'), enriched.due);
  assert.equal(await lane(frame, 1).locator('.due.overdue, .due.today').count(), 0);
  await changeBoard(frame, '发布 <2026>');
  await changeBoard(frame, '已有项目');
  await cardWithTitle(frame, '隐藏项').waitFor();
  frame = await open(page);
  await button(column(frame, 1), '列操作').click();
  await button(frame, '重命名列').click();
  assert.equal(await field(frame, '列状态').inputValue(), 'done');
  await field(frame, '列状态').selectOption('doing');
  await button(frame, '确定').click();
  await lane(frame, 1).locator('.due.overdue').waitFor();
  assert.equal(storage.boards[0].columns[1].status, 'doing');
  await button(column(frame, 1), '列操作').click();
  await button(frame, '重命名列').click();
  await field(frame, '列状态').selectOption('done');
  await button(frame, '确定').click();
  await lane(frame, 1).locator('.due.overdue').waitFor({ state: 'hidden' });
  assert.equal(storage.boards[0].columns[1].status, 'done');
  await cardWithTitle(lane(frame, 1), '旧卡片').click();
  assert.equal(await field(frame, '优先级').inputValue(), 'high');
  assert.equal(await field(frame, '截止日期').inputValue(), '2024-02-29');
  await field(frame, '优先级').selectOption('low');
  await field(frame, '截止日期').fill('');
  await field(frame, '标签').fill('');
  await field(frame, '所在列').selectOption({ index: 0 });
  await button(frame, '确定').click();
  await lane(frame, 0).locator('.priority[data-priority="low"]').waitFor();
  assert.deepEqual(storage.boards[0].columns[0].cards.at(-1), { ...enriched, priority: 'low', due: '', tags: [] });
  assert.deepEqual(storage.boards[1], largeBoard);

  async function checkDelete(openPrompt) {
    const writes = method('storage.write').length;
    const prompt = frame.getByRole('dialog').last();
    const cancel = button(prompt, '取消');
    const confirm = button(prompt, '删除');
    await openPrompt();
    await confirm.waitFor();
    assert.ok(await cancel.evaluate(el => el === document.activeElement));
    for (const key of ['Control+Enter', 'Meta+Enter']) {
      await page.keyboard.press(key);
      assert.ok(await confirm.isVisible());
      assert.equal(method('storage.write').length, writes);
    }
    await page.keyboard.press('Escape');
    await confirm.waitFor({ state: 'hidden' });
    assert.equal(method('storage.write').length, writes);
    await openPrompt();
    await confirm.focus();
    await page.keyboard.press('Control+Enter');
    assert.ok(await confirm.isVisible());
    await cancel.click();
    assert.equal(method('storage.write').length, writes);
    await openPrompt();
    await confirm.click();
  }

  // 新建、改名和删除。取消确认时保持原数据。
  await boardAction(frame, '重命名看板');
  await field(frame, '名称').fill('重命名项目');
  await field(frame, '名称').press('Enter');
  await frame.getByRole('option', { name: '重命名项目' }).waitFor({ state: 'attached' });
  await boardAction(frame, '添加列');
  await field(frame, '名称').fill('临时列');
  await button(frame, '确定').click();
  await column(frame, 1).getByText('临时列', { exact: true }).waitFor();
  assert.equal(storage.boards[0].columns[1].status, 'todo');
  await button(column(frame, 1), '列操作').click();
  await button(frame, '重命名列').click();
  await field(frame, '名称').fill('待复核');
  await field(frame, '列状态').selectOption('doing');
  await button(frame, '确定').click();
  await column(frame, 1).getByText('待复核', { exact: true }).waitFor();
  await button(column(frame, 1), '列操作').click();
  await button(frame, '向左移动').click();
  await column(frame, 0).getByText('待复核', { exact: true }).waitFor();
  assert.equal(await column(frame, 0).getAttribute('data-status'), 'doing');
  assert.deepEqual(storage.boards[0].columns[1].cards.map(card => card.title), ['末尾项', '隐藏项', '旧卡片']);
  await button(column(frame, 0), '列操作').click();
  assert.equal(await button(frame, '向左移动').count(), 0);
  await button(frame, '向右移动').click();
  await column(frame, 1).getByText('待复核', { exact: true }).waitFor();
  await button(column(frame, 1), '列操作').click();
  await button(frame, '向右移动').click();
  await column(frame, 2).getByText('待复核', { exact: true }).waitFor();
  frame = await open(page);
  await column(frame, 2).getByText('待复核', { exact: true }).waitFor();
  assert.equal(await column(frame, 2).getAttribute('data-status'), 'doing');
  await column(frame, 2).locator('.quick-add').click();
  assert.equal(await field(frame, '所在列').inputValue(), storage.boards[0].columns[2].id);
  await button(frame, '取消').click();
  assert.equal(storage.boards[0].columns[2].status, 'doing');
  await button(column(frame, 2), '列操作').click();
  assert.equal(await button(frame, '向右移动').count(), 0);
  await page.keyboard.press('Escape');
  await checkDelete(async () => {
    await button(column(frame, 2), '列操作').click();
    await button(frame, '删除空列').click();
  });
  await column(frame, 2).waitFor({ state: 'hidden' });
  assert.deepEqual(storage.boards[0].columns.map(column => column.title), ['待做', '完成']);
  const beforeDelete = method('storage.write').length;
  await cardWithTitle(frame, '隐藏项').click();
  await button(frame, '删除卡片').click();
  await button(frame.getByRole('dialog').last(), '取消').click();
  assert.equal(method('storage.write').length, beforeDelete);
  await checkDelete(() => button(frame, '删除卡片').click());
  await cardWithTitle(frame, '隐藏项').waitFor({ state: 'hidden' });
  assert.deepEqual(storage.boards[0].columns[0].cards.map(card => card.title), ['末尾项', '旧卡片']);
  const otherBoards = structuredClone(storage.boards.slice(1));
  await boardAction(frame, '删除看板');
  await button(frame, '取消').click();
  assert.equal(method('storage.write').length, beforeDelete + 1);
  await checkDelete(() => boardAction(frame, '删除看板'));
  await frame.getByRole('option', { name: '重命名项目' }).waitFor({ state: 'detached' });
  assert.deepEqual(storage.boards, otherBoards);

  // 关闭冲突测试窗口，避免 Chrome 将后台页面的拖动动画降到每秒一帧。
  await peerPage.close();
  await trialPage.close();
  await page.bringToFront();
  await page.setViewportSize({ width: 380, height: 640 });
  const insets = { 'page-title-inset': '112px', 'page-close-inset': '52px', 'page-header-height': '44px' };
  frame = await open(page, 'More actions', { ...theme, lang: 'en-US', mode: 'dark', css: {
    ...insets, ...theme.css, bg: '#151515', panel: '#323232', text: '#eeeeee', size: '18px',
  } });
  await frame.getByLabel('Select board').selectOption({ label: '发布 <2026>' });
  await button(frame, 'Search cards').click();
  await frame.getByRole('searchbox', { name: 'Search cards' }).waitFor();
  assert.ok(await frame.locator('.board-picker').evaluate(el => el.getBoundingClientRect().left >= 112));
  assert.ok(await frame.locator('#board').evaluate(el => el.scrollWidth > el.clientWidth));
  assert.ok(await frame.locator('html').evaluate(el => el.scrollWidth <= el.clientWidth));
  await button(frame, 'Close search').click();
  await button(frame, 'More actions').click();
  await button(frame, 'Add list').waitFor();
  await button(frame, 'New board').waitFor();
  await page.keyboard.press('Escape');
  await cardWithTitle(frame, firstWindowCard).click();
  await field(frame, 'Priority').waitFor();
  assert.ok(await frame.getByRole('dialog').evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth && el.scrollWidth <= el.clientWidth;
  }));
  await button(frame, 'Cancel').click();

  // 按住右边缘不再移动，指针下方经过列间空隙时仍应继续滚动。
  const narrowBoard = frame.locator('#board');
  await narrowBoard.evaluate(board => { board.scrollLeft = 0; });
  const bounds = await narrowBoard.boundingBox();
  await lane(frame, 0).locator('.board-card').first().hover({ position: { x: 20, y: 20 } });
  await page.mouse.down();
  await page.mouse.move(bounds.x + 80, bounds.y + 180);
  await frame.locator('.drag-preview').waitFor();
  await page.mouse.move(bounds.x + bounds.width - 22, bounds.y + 180);
  await narrowBoard.evaluate(async board => {
    const deadline = performance.now() + 5000;
    while (board.scrollLeft + board.clientWidth < board.scrollWidth - 1) {
      if (performance.now() > deadline) throw Error('拖动到右边缘后未能持续滚动到最后一列 ' +
        board.scrollLeft + '/' + (board.scrollWidth - board.clientWidth));
      await new Promise(requestAnimationFrame);
    }
  });
  await lane(frame, 2).locator('.drop-slot').waitFor();
  await page.keyboard.press('Escape');
  await page.mouse.up();

  // 用真实宿主的配色和字号检查默认桌面密度。大字模式独立检查缩放和滚动。
  const light = { ...theme, css: {
    ...insets,
    bg: '#ffffff', panel: '#fafafa', text: '#000000', accent: '#000000', border: '#f5f4f1', size: '16px', font: 'system-ui',
  } };
  const dark = { ...theme, mode: 'dark', css: {
    ...light.css, bg: '#202020', panel: '#212121', text: '#d1d1d1', accent: '#448aff', border: '#343434',
  } };
  await page.setViewportSize({ width: 950, height: 634 });
  const today = await frame.locator('body').evaluate(() => new Date().toLocaleDateString('sv-SE'));
  const sample = {
    id: 'sample', title: '核对发布说明', details: '补充两张截图', noteId: null,
    priority: 'high', due: '2024-02-29', tags: ['设计', '测试'],
  };
  storage = { version: 1, boards: [{
    id: 'layout', title: '发布计划', columns: [
      { id: 'todo', title: '待做', cards: [sample, { id: 'next-card', title: '提交审核', due: today }] },
      { id: 'doing', title: '进行中', cards: [] },
      { id: 'done', title: '完成', cards: [] },
    ],
  }] };
  storageRevision++;
  frame = await open(page, '更多操作', light);
  const sampleCard = cardWithTitle(frame, sample.title);
  await sampleCard.waitFor();
  assert.equal(await sampleCard.locator('.priority').getAttribute('title'), '高优先级');
  await sampleCard.locator('.priority svg').waitFor();
  assert.equal(await sampleCard.locator('.due').getAttribute('title'), '截止日期 ' + sample.due);
  assert.match(await sampleCard.locator('.due.overdue').innerText(), /逾期.*2024.*2月29日/);
  assert.equal((await frame.locator('.due.today').innerText()).trim(), '今天');
  assert.equal(await frame.locator('.quick-add').count(), 2, '空列保留快速添加入口');
  assert.equal(await column(frame, 0).locator('.quick-add').count(), 0);
  assert.equal(await button(frame, '新建看板').count(), 0);
  assert.equal(await button(frame, '添加列').count(), 0);
  const moveButton = button(frame, '移动卡片 ' + sample.title);
  const opacity = () => moveButton.evaluate(el => Number(getComputedStyle(el).opacity));
  await page.mouse.move(1, 1);
  assert.equal(await opacity(), 0);
  await sampleCard.hover();
  assert.equal(await opacity(), 1);
  await page.mouse.move(1, 1);
  await sampleCard.press('Tab');
  assert.ok(await moveButton.evaluate(el => el === document.activeElement));
  assert.equal(await opacity(), 1);
  const layout = await frame.locator('body').evaluate(body => {
    const first = selector => body.querySelector(selector);
    const rect = selector => first(selector).getBoundingClientRect();
    const font = selector => parseFloat(getComputedStyle(first(selector)).fontSize);
    const cards = body.querySelectorAll('.board-item');
    return {
      viewport: [innerWidth, innerHeight],
      toolbar: rect('#toolbar').height,
      header: rect('.board-header').height,
      card: rect('.board-item').height,
      gap: cards[1].getBoundingClientRect().top - cards[0].getBoundingClientRect().bottom,
      radius: parseFloat(getComputedStyle(cards[0]).borderTopLeftRadius),
      boardName: font('.board-picker select'),
      heading: font('.board-header strong'),
      weights: ['.board-picker select', '.board-header strong', '.board-card strong']
        .map(selector => getComputedStyle(first(selector)).fontWeight),
      pickerLeft: rect('.board-picker').left,
      actionsRight: rect('.toolbar-actions').right,
      columnGap: body.querySelectorAll('.board-column')[1].getBoundingClientRect().left - rect('.board-column').right,
      title: font('.board-card strong'),
      details: font('.board-card small'),
      tags: font('.card-tag'),
      due: font('.due'),
      priority: font('.priority'),
    };
  });
  await sampleCard.click();
  const editor = frame.getByRole('dialog');
  const dialogSize = await editor.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  });
  console.log('桌面实测（CSS px）', layout, dialogSize);
  const within = (name, value, min, max) => assert.ok(value >= min && value <= max,
    `${name} 实测 ${value}px，预期 ${min}～${max}px`);
  assert.deepEqual(layout.viewport, [950, 634]);
  assert.ok(layout.pickerLeft >= 112 && layout.actionsRight <= 950 - 52, '工具栏应避开页面标题和关闭键');
  within('工具栏', layout.toolbar, 44, 52);
  within('列头含内边距', layout.header, 30, 34);
  within('列间距', layout.columnGap, 11.9, 12.1);
  within('卡片', layout.card, 55, 106);
  within('卡片间距', layout.gap, 5.9, 8.1);
  within('卡片圆角', layout.radius, 4, 6);
  assert.deepEqual(layout.weights, ['400', '500', '500']);
  assert.deepEqual([layout.boardName, layout.heading, layout.title], [14, 13, 13]);
  for (const name of ['details', 'tags', 'due', 'priority']) within(name, layout[name], 11, 13);
  within('编辑框宽度', dialogSize.width, 459, 501);
  within('编辑框高度', dialogSize.height, 399, 461);
  await button(frame, '取消').click();

  // 列底留白与页面同色，并且可直接接收拖放。取样点远离列头、按钮和滚动边界。
  function checkBlankArea() {
    return column(frame, 1).evaluate(el => {
      const bounds = el.getBoundingClientRect();
      const point = { x: bounds.left + bounds.width / 2, y: innerHeight - 96 };
      let hit = document.elementFromPoint(point.x, point.y);
      while (hit && hit !== document.body) {
        const css = getComputedStyle(hit);
        if (css.backgroundColor !== 'rgba(0, 0, 0, 0)') {
          if (css.backgroundColor !== getComputedStyle(document.body).backgroundColor) {
            throw Error('空列底部存在整高色块：' + css.backgroundColor);
          }
          break;
        }
        hit = hit.parentElement;
      }
      return point;
    });
  }
  const dropPoint = await checkBlankArea();
  const sampleItem = frame.locator('.board-item').filter({ hasText: sample.title });
  const start = await sampleItem.boundingBox();
  const slot = frame.locator('.drop-slot');
  const preview = frame.locator('.drag-preview');
  const writesBeforeDrag = method('storage.write').length;
  async function grabSample() {
    await page.mouse.move(start.x + 20, start.y + 20);
    await page.mouse.down();
    await page.mouse.move(start.x + 30, start.y + 20);
    await frame.locator('.board-item.is-dragging').waitFor();
    assert.equal(await slot.count(), 0, '原位置无需额外占位');
  }
  async function checkDragEnded() {
    assert.equal(await frame.locator('.drop-slot, .drag-preview, .is-target, .is-dragging, .dragging').count(), 0);
    assert.equal(await frame.getByRole('dialog').count(), 0);
  }
  await grabSample();
  assert.equal(await sampleItem.locator('.board-move').isVisible(), false);
  await page.mouse.up();
  await checkDragEnded();
  assert.equal(method('storage.write').length, writesBeforeDrag);

  await grabSample();
  const next = await cardWithTitle(lane(frame, 0), '提交审核').boundingBox();
  await page.mouse.move(next.x + 40, next.y + next.height - 4);
  assert.equal(await slot.evaluate(el => el.previousElementSibling.textContent.includes('提交审核')), true);
  assert.equal(await slot.innerText(), '');
  await page.mouse.move(dropPoint.x, dropPoint.y);
  await lane(frame, 1).locator('.drop-slot svg').waitFor();
  assert.equal((await slot.innerText()).trim(), '松开放置');
  assert.equal(await lane(frame, 1).locator('.quick-add').isVisible(), false);
  assert.ok(await lane(frame, 2).locator('.quick-add').isVisible());
  assert.equal(await preview.locator('.board-move').count(), 0);
  assert.ok(await preview.locator('.priority svg').isVisible());
  assert.ok(await preview.evaluate(el => new DOMMatrix(getComputedStyle(el).transform).b === 0));
  await checkBlankArea();
  const hint = await slot.locator('span').boundingBox();
  await page.mouse.move(hint.x, hint.y);
  assert.equal(await slot.locator('span').isVisible(), false, '浮卡遮挡提示时隐藏文字');
  await page.keyboard.press('Escape');
  await checkDragEnded();
  assert.ok(await lane(frame, 1).locator('.quick-add').isVisible());
  await page.mouse.up();
  assert.equal(method('storage.write').length, writesBeforeDrag);
  assert.deepEqual(await sampleItem.boundingBox(), start);

  await grabSample();
  await page.mouse.move(dropPoint.x, dropPoint.y, { steps: 10 });
  const placement = await lane(frame, 1).locator('.drop-slot').boundingBox();
  within('空列占位顶部', placement.y, start.y - 1, start.y + 1);
  assert.equal(await slot.evaluate(el => getComputedStyle(el).borderTopStyle), 'dashed');
  within('占位高度', placement.height, start.height - 1, start.height + 1);
  await page.mouse.up();
  await cardWithTitle(lane(frame, 1), sample.title).waitFor();
  await checkDragEnded();
  assert.deepEqual(await sampleItem.boundingBox(), placement, '实际落点应与占位框一致');
  assert.equal(method('storage.write').length, writesBeforeDrag + 1);
  assert.deepEqual(storage.boards[0].columns[1].cards, [sample]);

  // 以实际渲染像素核对 color-mix 和十六进制颜色，避免依赖 CSS 变量名。
  async function inspectTheme(nextTheme, editing = false) {
    await page.evaluate(data => window.applyPluginTheme(data), nextTheme);
    if (editing) await field(frame, '标题').press('Tab');
    else {
      await button(frame, '筛选').click();
      await frame.getByLabel('标签', { exact: true }).press('Tab');
    }
    const primary = button(frame, editing ? '确定' : '完成');
    await page.mouse.move(1, 1);
    async function measure(state) {
      const result = await frame.locator('body').evaluate(async (body, { theme, editing }) => {
        const root = document.documentElement;
        if (Object.entries(theme.css).some(([key, value]) => root.style.getPropertyValue('--ln-' + key) !== value)) {
          await new Promise((resolve, reject) => {
            setTimeout(() => reject(Error('等待宿主主题超时')), 4000);
            window.addEventListener('lionote-theme', resolve, { once: true });
          });
        }
        const canvas = document.createElement('canvas').getContext('2d');
        function rgb(value) {
          canvas.fillStyle = value;
          canvas.fillRect(0, 0, 1, 1);
          return [...canvas.getImageData(0, 0, 1, 1).data.slice(0, 3)];
        }
        function luminance(value) {
          const [r, g, b] = rgb(value).map(channel => {
            const v = channel / 255;
            return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
          });
          return .2126 * r + .7152 * g + .0722 * b;
        }
        function contrast(a, b) {
          const x = luminance(a), y = luminance(b);
          return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
        }
        const css = selector => getComputedStyle(body.querySelector(selector));
        const button = css(editing ? 'dialog button[aria-label="确定"]' : '.popover button[aria-label="完成"]');
        const paper = (editing ? css('dialog') : getComputedStyle(body)).backgroundColor;
        const card = css('.board-item').backgroundColor;
        const title = css('.board-card strong');
        const details = css('.board-card small');
        const keyboard = getComputedStyle(document.activeElement);
        const count = css('.board-count');
        const columns = [...body.querySelectorAll('.board-header')].map(header =>
          rgb(getComputedStyle(header).backgroundColor));
        return {
          primary: rgb(button.backgroundColor),
          expected: rgb(theme.css.accent),
          background: rgb(paper),
          expectedBackground: rgb(theme.css.bg),
          columns,
          ink: rgb(title.color),
          inkSource: rgb(theme.css.text),
          focus: rgb(keyboard.outlineColor),
          outline: parseFloat(keyboard.outlineWidth),
          size: parseFloat(title.fontSize),
          contrast: [
            contrast(button.backgroundColor, button.color),
            contrast(title.color, card),
            contrast(details.color, card),
            contrast(count.color, css('.board-header').backgroundColor),
            contrast(css('.board-picker select').color, getComputedStyle(body).backgroundColor),
            contrast(css('.board-header strong').color, css('.board-header').backgroundColor),
            contrast(css('.due').color, card),
            contrast(css('.card-tag').color, css('.card-tag').backgroundColor),
          ],
          gradient: [...body.querySelectorAll('button, svg, header, .board-item')]
            .some(el => getComputedStyle(el).backgroundImage.includes('gradient(')),
        };
      }, { theme: nextTheme, editing });
      assert.ok(result.contrast.every(value => value >= 4.5),
        `${nextTheme.mode} ${editing ? '确定' : '完成'} ${state}，主按钮、标题、说明、计数、看板、列名、日期、标签对比度 ${result.contrast}`);
      return result;
    }
    const result = await measure('默认');
    console.log('主题实测', nextTheme.mode, nextTheme.css.accent, '焦点', result.focus,
      '标题字号', result.size, '最低对比度', Math.min(...result.contrast).toFixed(2));
    assert.equal(result.gradient, false);
    assert.deepEqual(result.background, result.expectedBackground);
    assert.equal(new Set(result.columns.map(rgb => rgb.join())).size, 3, '三种列状态应有不同的浅色背景');
    assert.ok(result.columns.every(column => column.every((channel, index) => Math.abs(channel - result.background[index]) < 40)),
      '列头背景应跟随宿主底色，护眼模式下避免深色面板占据整列');
    assert.ok(result.ink.every((channel, i) => Math.abs(channel - result.background[i]) <
      Math.abs(result.inkSource[i] - result.background[i])), '标题文字应比宿主正文更接近页面底色');
    assert.deepEqual(result.primary, result.expected);
    assert.deepEqual(result.focus, result.expected);
    assert.ok(result.outline > 0, '键盘焦点必须可见');
    assert.ok(result.contrast.every(value => value >= 4.5), '检查主按钮、标题和说明的文字对比度');
    await primary.hover();
    assert.ok(await primary.evaluate(el => el.matches(':hover')));
    await measure('悬停');
    await page.mouse.move(1, 1);
    await primary.focus();
    assert.ok(await primary.evaluate(el => el === document.activeElement));
    await measure('聚焦');
    if (!editing) await page.keyboard.press('Escape');
    return result;
  }
  const eyes = { ...light, css: { ...light.css, bg: '#faf3e2', panel: '#f5ecd8', border: '#eae3cf' } };
  await inspectTheme({ ...dark, css: { ...dark.css, panel: '#ffffff' } });
  await inspectTheme(eyes);
  await inspectTheme(light);
  await inspectTheme({ ...light, css: { ...light.css, accent: '#00705b' } });
  const defaultDark = await inspectTheme(dark);
  const enlarged = await inspectTheme({ ...dark, css: { ...dark.css, size: '20px' } });
  assert.ok(enlarged.size > defaultDark.size);

  // 菜单已打开时，放大字号、缩小窗口，再恢复桌面尺寸。
  const writesBeforeTheme = method('storage.write').length;
  await inspectTheme(light);
  await button(frame, '更多操作').click();
  const menu = frame.locator('.popover');
  const focusedAction = await menu.locator(':focus').elementHandle();
  for (const [width, height, size] of [[950, 634, '22px'], [730, 480, '22px'], [950, 634, '16px']]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(theme => window.applyPluginTheme(theme), { ...light, css: { ...light.css, size } });
    await frame.locator('html').evaluate(async (root, size) => {
      if (getComputedStyle(root).fontSize !== size) {
        await new Promise((done, reject) => {
          setTimeout(() => reject(Error('等待菜单字号超时')), 4000);
          window.addEventListener('lionote-theme', done, { once: true });
        });
      }
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    }, size);
    assert.ok(await focusedAction.evaluate(el => el === document.activeElement));
    assert.ok(await menu.evaluate(el => [el, ...el.querySelectorAll('button')].every(item => {
      const r = item.getBoundingClientRect();
      return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight &&
        item.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    })), '菜单和操作应完整可见');
  }
  await page.keyboard.press('Escape');
  assert.ok(await button(frame, '更多操作').evaluate(el => el === document.activeElement));
  // 编辑途中切换护眼与自定义深色，输入、焦点和撤销行为仍有效。
  await sampleCard.click();
  const draft = '保留输入，继续核对';
  await field(frame, '说明').fill(draft);
  await inspectTheme(light, true);
  await inspectTheme(dark, true);
  await inspectTheme(eyes, true);
  await inspectTheme({ ...light, css: {
    ...light.css, bg: '#faf3e2', panel: '#212121', border: '#eae3cf',
  } }, true);
  assert.equal(await field(frame, '说明').inputValue(), draft);
  await inspectTheme({ ...dark, css: {
    ...dark.css, bg: '#102d31', panel: '#18373b', border: '#456163', text: '#e2f1ef', accent: '#9cdbca',
  } }, true);
  assert.equal(await field(frame, '说明').inputValue(), draft);
  await page.keyboard.press('Escape');
  await editor.waitFor({ state: 'hidden' });
  assert.equal(method('storage.write').length, writesBeforeTheme);
  assert.equal(storage.boards[0].columns[1].cards[0].details, sample.details);

  assert.deepEqual([...new Set(calls.map(call => call.method))].sort(), [...manifest.permissions].sort());
  assert.deepEqual(browserErrors, []);
  assert.deepEqual(httpRequests, []);
  console.log('通过：旧数据兼容、看板列卡片增删改、完成进度、优先级旗帜和日期标签、搜索与组合筛选、筛选下排序和跨列拖动、键盘与鼠标移动、4 MiB 边界、失败重试与双窗口冲突、重读失败恢复、206 篇笔记标题去重分批、选择取消与失败、打开与撤销授权、重开、标题避让、三色列、明暗护眼与自定义配色、深色大字与英文窄屏、离线权限。');
} finally {
  await browser.close();
}
