import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
const dom = new JSDOM('', { url: 'http://noteflow.test/' });
Object.assign(globalThis, { window: dom.window, localStorage: dom.window.localStorage });
const requests = [];
globalThis.fetch = (input, init) => new Promise(resolve => requests.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : null, resolve }));
const vite = await createServer({ appType: 'custom', logLevel: 'silent', server: { middlewareMode: true } });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const take = async method => { for (let n = 0; n < 100; n++) { const r = requests.find(r => r.method === method && !r.used); if (r) { r.used = true; return r; } await tick(); } assert.fail('Missing synthetic request'); };
const reply = async (r, data, status = 200) => { r.resolve(new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })); await tick(); };
try {
  const { useAppStore: store } = await vite.ssrLoadModule('/src/store/index.tsx');
  store.setState({ hydratedUserId: 'operations', treeData: [], fileContents: {}, workspaceIssues: [], workspaceError: null });
  store.getState().addNode(null, { id: 'folder', type: 'folder', name: '本地文件夹', children: [] });
  await reply(await take('POST'), { error: '合成创建失败' }, 503);
  assert.equal(store.getState().workspaceIssues.length, 1, 'Failure exposes a retryable issue');
  const issue = store.getState().workspaceIssues[0];
  store.getState().retryWorkspaceOperation(issue.id);store.getState().retryWorkspaceOperation(issue.id);
  await reply(await take('GET'), { categories: [] });
  const retry = await take('POST');assert.equal(requests.filter(r => r.method === 'POST').length, 2, 'Double retry is locked');
  await reply(retry, { category: { id: 'folder' } });
  assert.equal(store.getState().workspaceIssues.length, 0);assert.equal(store.getState().treeData[0].name, '本地文件夹');

  store.getState().updateNodeName('folder', '新名');const old = await take('PUT');
  store.getState().updateNodeName('folder', '更新名');const newer = await take('PUT');
  await reply(newer, { category: { id: 'folder' } });await reply(old, { error: '旧失败' }, 503);
  assert.equal(store.getState().workspaceIssues.length, 0, 'Superseded failure is ignored');

  store.getState().deleteNode('folder');await reply(await take('DELETE'), { error: '删除失败' }, 503);
  assert.equal(store.getState().workspaceIssues.length, 1);
  store.getState().retryWorkspaceOperation(store.getState().workspaceIssues[0].id);
  await reply(await take('DELETE'), {});assert.equal(store.getState().workspaceIssues.length, 0);
  store.getState().addNode(null, { id: 'committed', type: 'folder', name: '响应丢失', children: [] });
  await reply(await take('POST'), { error: '合成丢失响应' }, 503);
  store.getState().retryWorkspaceOperation(store.getState().workspaceIssues[0].id);
  await reply(await take('GET'), { categories: [{ id: 'committed', name: '响应丢失' }] });
  const confirmExisting = await take('PUT');assert.equal(confirmExisting.url, '/api/categories/committed');
  await reply(confirmExisting, { category: { id: 'committed' } });
  assert.equal(requests.filter(r => r.method === 'POST' && r.body.id === 'committed').length, 1, 'Lost response retry reuses the existing category');

  store.getState().addNode(null, { id: 'draft', type: 'file', name: '草稿.md', content: '' });
  const firstCreate = await take('POST');
  await reply(firstCreate, { error: '创建未同步' }, 503);
  store.setState({ selectedFileId: 'draft' });store.getState().updateFileContent('draft', '重试保留输入');
  store.getState().retryWorkspaceOperation(store.getState().workspaceIssues[0].id);
  const createRetry = await take('POST');
  assert.deepEqual(createRetry.body, firstCreate.body, 'POST must replay the original intent');
  assert(createRetry.body.idempotencyKey);
  await reply(createRetry, { note: { id: 'draft', title: '草稿', content: '其他端', contentHash: 'later', creationContentHash: 'original', tags: [] } });
  await new Promise(resolve => setTimeout(resolve, 720));
  const followUp = await take('PUT');
  assert.equal(followUp.body.content, '重试保留输入');
  assert.equal(followUp.body.expectedContentHash, 'original');
  await reply(followUp, { note: { id: 'draft', title: '草稿', content: '重试保留输入', contentHash: 'edited', tags: [], indexStatus: 'indexed' } });
  assert.equal(store.getState().fileContents.draft, '重试保留输入');assert.equal(store.getState().noteSaveState.status, 'saved');
  assert.equal(store.getState().workspaceIssues.length, 0);
  for (const lostReply of [false, true]) {
    const id = lostReply ? 'ack-lost' : 'not-sent';
    store.getState().addNode(null, {id, type:'file', name:'最初.md', content:'首稿', tags:['tag']});
    const initial = await take('POST');
    await reply(initial, {error:'模拟创建中断'}, 503);
    store.getState().updateFileContent(id, '刷新前输入');
    if (lostReply) {
      localStorage.removeItem('noteflow:operations:tree-data');
      localStorage.removeItem('noteflow:operations:file-contents');
    }
    store.getState().hydrate('other-account');
    await tick();
    assert.equal(requests.filter(r=>r.method==='POST' && !r.used).length, 0);
    store.getState().hydrate('operations');
    assert.equal(store.getState().fileContents[id], '刷新前输入');
    store.getState().retryNoteSave(id);
    await tick();
    assert.equal(requests.some(r=>!r.used && r.method==='PUT'), false, 'After reload, replay creation before editing');
    const replay = await take('POST');
    assert.deepEqual(replay.body, initial.body);
    assert.equal(requests.filter(r=>r.method==='POST' && r.body.id===id).length,2);
    store.getState().updateFileContent(id, '恢复中继续输入');
    await reply(replay,{note:{id,title:'最初',content:lostReply?'另一端已修改':'首稿',contentHash:lostReply?'other':'base',creationContentHash:'base',tags:['tag']}});
    store.getState().retryNoteSave(id);
    const saved=await take('PUT');
    assert.equal(saved.body.content,'恢复中继续输入');
    assert.equal(saved.body.expectedContentHash,'base');
    await reply(saved,{note:{id,title:'最初',content:saved.body.content,contentHash:'done',tags:['tag']}});
    store.getState().hydrate('operations');
    await tick();
    assert.equal(requests.filter(r=>r.method==='POST' && r.body.id===id).length,2,'Confirmed creations stay confirmed');
  }
  const {clearSyncedNotes} = await vite.ssrLoadModule('/src/store/persistence.ts');
  store.getState().addNode(null, {id:'cancelled', type:'file', name:'撤销.md', content:''});
  await reply(await take('POST'), {error:'创建失败'},503);
  await assert.rejects(clearSyncedNotes('operations'), /未同步/);
  store.getState().deleteNode('cancelled');
  await reply(await take('DELETE'),{});
  store.getState().hydrate('operations');
  await tick();
  assert.equal(requests.filter(r=>r.body?.id==='cancelled' && r.method==='POST').length,1);
  assert(!store.getState().treeData.some(n=>n.id==='cancelled'));

  // The catalog may have been read before a successful replay reached the server.
  store.getState().addNode(null,{id:'in-flight', type:'file',name:'刚建.md',content:''});
  await reply(await take('POST'),{},503);
  store.getState().hydrate('operations');
  store.getState().reloadWorkspace();
  await tick();
  const categories=requests.findLast(r=>r.url==='/api/categories');
  await reply(categories,{categories:[]});
  const catalog=requests.findLast(r=>r.url.startsWith('/api/notes?'));
  await reply(await take('POST'),{note:{id:'in-flight',title:'刚建',content:'',contentHash:'base',tags:[]}});
  await reply(catalog,{notes:[{id:'old',title:'旧',content:'',tags:[]}]});
  assert(store.getState().treeData.some(n=>n.id==='in-flight'), 'Stale catalog must not hide a confirmed creation');
  console.log(JSON.stringify({ ok: true, cases: 9, syntheticOnly: true }));
} finally { await vite.close(); dom.window.close(); }
