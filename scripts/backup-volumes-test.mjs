import assert from "node:assert/strict";
import { createServer } from "vite";

const vite = await createServer({ appType: "custom", logLevel: "silent", server: {middlewareMode: true} });
try {
  const { readVolumes, volumeFile, importKnowledgeBackup } = await vite.ssrLoadModule("/src/services/knowledgeBackup.ts");
  const header = JSON.stringify({format:"noteflow-volumes",version:3,parts:[{size:2},{size:4}]});
  // The split deliberately falls inside a multibyte character.
  const archive = await readVolumes([new Blob([header, "\n正文"])]);
  const first = volumeFile(archive, 0), second = volumeFile(archive, 1);
  const rebuilt = await readVolumes([second, first], true);
  assert.equal(await new Blob(rebuilt.parts).text(), "正文");
  await assert.rejects(readVolumes([first], true), /缺少/);
  await assert.rejects(readVolumes([first, first], true), /重复/);
  await assert.rejects(readVolumes([first, second.slice(0,-1)], true), /不完整/);
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push([url, new Headers(init.headers).get("X-Import-Id")]);
    if (url.includes("commit=true")) return Response.json({ok:true,notesCreated:1});
    return Response.json({received: [0,1]});
  };
  const result = await importKnowledgeBackup(rebuilt, "retry", () => true);
  assert.equal(result.notesCreated, 1);
  assert.deepEqual(requests, [["/api/knowledge-backup/import?part=0","retry"],["/api/knowledge-backup/import?commit=true","retry"]]);
  await assert.rejects(importKnowledgeBackup(rebuilt, "other", () => false), /账号已切换/);
  assert.equal(requests.length, 2);
  console.log("Volume split, reorder, missing, duplicate, truncation, retry and account switch passed");
} finally { await vite.close(); }
