import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createServer } from "vite";

const dom = new JSDOM("", {url:"http://test/"});
Object.assign(globalThis, {window:dom.window, localStorage:dom.window.localStorage});
const vite = await createServer({appType:"custom", logLevel:"silent", server:{middlewareMode:true}});
try {
  const auth = await vite.ssrLoadModule("/src/services/auth.ts");
  const session = {user:{id:"test",email:"test@local.invalid"},sessionId:"s-1"};
  let calls=0;
  globalThis.fetch=async () => Response.json(session);
  await auth.loadCurrentSession();
  const key = "noteflow:test:note-draft-by-tab:t:n";
  localStorage.setItem(key, JSON.stringify({content:"unsynced"}));
  globalThis.fetch=async () => { throw new TypeError("offline"); };
  await assert.rejects(auth.logout(session), /退出|撤销/);
  globalThis.fetch=async () => {calls++; return Response.json(session);};
  assert.equal(await auth.loadCurrentSession(), null);
  assert.equal(calls, 0);
  assert.ok(localStorage.getItem(key));
  globalThis.fetch=async () => new Response("",{status:503});
  await assert.rejects(auth.retryLogout());
  globalThis.fetch=async (url,options) => {
    assert.equal(url,"/api/auth/logout");
    assert.equal(JSON.parse(options.body).sessionId,"s-1");
    return Response.json({ok:true});
  };
  await auth.retryLogout();
  assert.equal(auth.pendingLogout(), null);
  globalThis.fetch=async () => Response.json(session);
  assert.equal((await auth.loadCurrentSession()).sessionId, session.sessionId);
  const persistence = await vite.ssrLoadModule("/src/store/persistence.ts");
  localStorage.setItem("noteflow:test:file-contents","{}");
  localStorage.setItem("noteflow:other:file-contents","other");
  await assert.rejects(persistence.clearSyncedNotes("test"), /未同步/);
  const {useAppStore,lockLocalWorkspace} = await vite.ssrLoadModule("/src/store/index.tsx");
  useAppStore.setState({hydratedUserId:"test",fileContents:{a:"body"},chatMessages:[{text:"private"}]});
  lockLocalWorkspace();
  assert.equal(useAppStore.getState().hydratedUserId, null);
  assert.deepEqual(useAppStore.getState().fileContents, {});
  assert.equal(useAppStore.getState().chatMessages.length,0);
  assert.ok(localStorage.getItem(key));
  localStorage.removeItem(key);
  await persistence.clearSyncedNotes("test");
  assert.equal(localStorage.getItem("noteflow:test:file-contents"),null);
  assert.equal(localStorage.getItem("noteflow:other:file-contents"),"other");
  console.log("Logout offline, reload gate, failure, targeted retry, cached drafts and account isolation passed");
} finally {await vite.close();dom.window.close();}
