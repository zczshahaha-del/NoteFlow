import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';

const dom = new JSDOM('', { url: 'http://noteflow.test/' });
Object.assign(globalThis, { window: dom.window, localStorage: dom.window.localStorage });
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
const vite = await createServer({ appType: 'custom', logLevel: 'silent', server: { middlewareMode: true } });
const { useAppStore: store } = await vite.ssrLoadModule('/src/store/index.tsx');
const state = store.getState;
after(async () => { await vite.close(); dom.window.close(); });

function fixture(id, content = 'A') {
  const record = text => ({ id, content: text, contentHash: 'hash-' + text, title: id,
    tags: [], updatedAt: 'time-' + text, indexStatus: 'indexed', categoryId: null });
  store.setState({ hydratedUserId: 'test', selectedFileId: id,
    treeData: [{ ...record(content), name: id + '.md', type: 'file' }],
    fileContents: { [id]: content }, noteSaveStates: {}, noteSaveState: { status: 'saved' } });
  const requests = [];
  globalThis.fetch = (url, init) => new Promise(resolve => requests.push({
    path: String(url).split('/notes').at(-1), method: init?.method ?? 'GET',
    body: JSON.parse(init?.body ?? '{}'),
    respond: async data => { resolve(Response.json(data)); await wait(0); },
    reply: async (text, fields = {}, status = 200) => {
      const data = status === 200 ? { note: { ...record(text), ...fields } } : { error: { code: 'NOTE_VERSION_CONFLICT' } };
      resolve(Response.json(data, { status }));
      await wait(0);
    },
  }));
  return async () => {
    for (let i = 0; i < 150 && !requests.length; i++) await wait(10);
    assert.ok(requests.length, 'expected a note request for ' + id);
    return requests.shift();
  };
}

for (const action of ['tags', 'rename']) {
  test(action + ' response cannot advance the base of an unsaved edit', async () => {
    const next = fixture(action);
    state().updateFileContent(action, 'C');
    if (action === 'tags') state().setNoteTags(action, ['tag']);
    else state().updateNodeName(action, 'new.md');
    const metadata = await next();
    await metadata.reply('B', metadata.body);
    const save = await next();
    assert.equal(save.body.expectedContentHash, 'hash-A');
    assert.equal(state().treeData[0].content, 'C');
    await save.reply('', {}, 409);
    await (await next()).reply('B', metadata.body);
    const copy = await next();
    assert.equal(copy.body.content, 'C');
    await copy.reply('C', { id: action + '-copy' });
    assert.equal(state().fileContents[action], 'B');
    assert.equal(state().fileContents[action + '-copy'], 'C');
    assert.equal(state().noteSaveState.conflict.copyId, action + '-copy');
  });
}

test('a delayed successful save advances the next edit, including undo', async () => {
  const next = fixture('typing');
  state().updateFileContent('typing', 'B');
  const first = await next();
  state().updateFileContent('typing', 'C');
  state().updateFileContent('typing', 'A');
  await first.reply('B');
  const undo = await next();
  assert.equal(undo.body.expectedContentHash, 'hash-B');
  await undo.reply('A');
  assert.equal(state().noteSaveState.status, 'saved');
});

test('restore flushes the pending text and checks the resulting base', async () => {
  const next = fixture('restore', 'B');
  state().updateFileContent('restore', 'C');
  const done = state().restoreNoteVersion('restore', 'old');
  const save = await next();
  assert.equal(save.method, 'PUT');
  assert.equal(save.body.content, 'C');
  await save.reply('C');
  const restore = await next();
  assert.equal(restore.body.expectedContentHash, 'hash-C');
  await restore.reply('A');
  await done;
  assert.equal(state().fileContents.restore, 'A');
  assert.equal(state().noteSaveState.status, 'saved');
  assert.equal(state().noteSaveStates.restore.status, 'saved');
});

test('new typing during restore survives the late reply and keeps its own base', async () => {
  const next = fixture('late', 'B');
  const done = state().restoreNoteVersion('late', 'old');
  const restore = await next();
  state().updateFileContent('late', 'C');
  await restore.reply('A');
  await done;
  assert.equal(state().fileContents.late, 'C');
  assert.equal(state().noteSaveState.status, 'unsaved');
  const save = await next();
  assert.equal(save.body.expectedContentHash, 'hash-B');
  await save.reply('C');
});

test('restore stops on a failed save and keeps unsynced text and status', async () => {
  const next = fixture('failed');
  state().updateFileContent('failed', 'C');
  const done = assert.rejects(state().restoreNoteVersion('failed', 'old'), /尚未同步/);
  await (await next()).reply('', {}, 503);
  await done;
  assert.equal(state().fileContents.failed, 'C');
  assert.equal(state().noteSaveState.status, 'error');
});

test('restore does not select a different note or write across a change of account', async () => {
  const next = fixture('previous');
  const done = state().restoreNoteVersion('previous', 'old');
  const request = await next();
  store.setState({ hydratedUserId: 'new', selectedFileId: 'next', treeData: [], fileContents: {} });
  await request.reply('previous account');
  await done;
  assert.deepEqual(state().fileContents, {});
  assert.equal(state().selectedFileId, 'next');
});

test('reindex replies never replace editor text or its base', async () => {
  const next = fixture('index');
  state().reindexNote('index');
  const start = await next();
  state().updateFileContent('index', 'C');
  await start.respond({ note: { id: 'index', content: 'B', contentHash: 'hash-B' }, job: { id: 'job' } });
  await (await next()).respond({ jobs: [{ id: 'job', status: 'success' }] });
  assert.equal(state().fileContents.index, 'C');
  const save = await next();
  assert.equal(save.body.expectedContentHash, 'hash-A');
  await save.reply('C');
});

test('a conflict copy during a pre-restore save stops the restore', async () => {
  const next = fixture('conflict');
  state().updateFileContent('conflict', 'C');
  const done = assert.rejects(state().restoreNoteVersion('conflict', 'old'), /检查当前内容/);
  await (await next()).reply('', {}, 409);
  await (await next()).reply('B');
  await (await next()).reply('C', { id: 'preserved' });
  await done;
  assert.equal(state().fileContents.conflict, 'B');
  assert.equal(state().fileContents.preserved, 'C');
});
