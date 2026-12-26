import { apiFetch, readApiError, readApiJson } from './api';
import type { KnowledgeBackup } from '../utils/knowledgeBackup';

export interface ImportResult { ok: boolean; notesCreated:number; categoriesCreated:number; attachmentsCreated:number; selectedNoteId:string|null }
export type Archive = { header: string; parts: Blob[] };
export type ImportSource = KnowledgeBackup | Archive;
const endpoint = "/api/knowledge-backup";

export async function exportMarkdown(noteId?: string) {
  const response = await apiFetch(endpoint + "/markdown" + (noteId ? "?noteId=" + encodeURIComponent(noteId) : ""));
  if (!response.ok) throw new Error(await readApiError(response));
  return readApiJson<Pick<KnowledgeBackup, "categories" | "notes">>(response);
}

export async function exportKnowledgeBackup(current: () => boolean) {
  let response = await apiFetch(endpoint);
  // Small backups keep the portable v2 JSON. Never drop history or attachments.
  if (response.status === 409 && current()) response = await apiFetch(endpoint + "?volumes=true");
  if (!response.ok) throw new Error(await readApiError(response));
  if (response.headers.get("content-type")?.includes("octet-stream")) {
    const file = await response.blob();
    return { file, archive: await readVolumes([file]) };
  }
  const backup = await readApiJson<KnowledgeBackup>(response);
  return { file: new Blob([JSON.stringify(backup)], {type: "application/json"}), archive: null };
}

export function volumeFile(archive: Archive, index: number) {
  return new Blob([archive.header, "\n", String(index), "\n", archive.parts[index]]);
}

export async function readVolumes(files: Blob[], separate = false): Promise<Archive> {
  let header = "";
  const parts: Blob[] = [];
  let count = 0;
  if (!files.length || files.length > 12) throw new Error("备份分卷数量不正确");
  for (const file of files) {
    const prefix = await file.slice(0, 4120).text();
    const end = prefix.indexOf("\n");
    if (end < 0 || end > 4096) throw new Error("无法读取分卷清单");
    const line = prefix.slice(0, end);
    if (header && header !== line) throw new Error("请选择同一份备份的分卷");
    header = line;
    const manifest = JSON.parse(header);
    if (manifest.format !== "noteflow-volumes" || manifest.version !== 3 ||
        !Array.isArray(manifest.parts) || !manifest.parts.length || manifest.parts.length > 12 ||
        manifest.parts.some((p: {size: number}) => !Number.isInteger(p.size) || p.size <= 0 || p.size > 8388608)) {
      throw new Error("分卷清单无效");
    }
    count = manifest.parts.length;
    let offset = end + 1;
    if (separate) {
      const next = prefix.indexOf("\n", offset);
      const id = prefix.slice(offset, next);
      const index = Number(id);
      if (next < 0 || !/^\d+$/.test(id) || index >= count || parts[index]) throw new Error("卷号无效或重复");
      parts[index] = file.slice(next + 1);
      if (parts[index].size !== manifest.parts[index].size) throw new Error("分卷不完整");
    } else {
      if (files.length !== 1) throw new Error("一次只能导入一个完整备份");
      for (const item of manifest.parts) {
        parts.push(file.slice(offset, offset + item.size));
        offset += item.size;
      }
      if (file.size !== offset) throw new Error("分卷不完整");
    }
  }
  if (parts.filter(Boolean).length !== count) throw new Error("缺少分卷，请同时选择所有分卷");
  return { header, parts };
}

export async function importKnowledgeBackup(backup: ImportSource, requestId: string, current: () => boolean): Promise<ImportResult> {
  const post = async (body: BodyInit, suffix = "") => {
    if (!current()) throw new Error("账号已切换，导入已停止");
    const response = await apiFetch(endpoint + "/import" + suffix, {
      method: "POST", headers: {"Content-Type": suffix ? "application/octet-stream" : "application/json",
        "X-Import-Id": requestId}, body
    });
    if (!response.ok) throw new Error(await readApiError(response));
    return response;
  };
  if ("parts" in backup) {
    let received: number[] = [];
    for (const [i, part] of backup.parts.entries()) {
      if (!received.includes(i)) {
        const response = await post(new Blob([backup.header, "\n", part]), "?part=" + i);
        received = (await readApiJson<{received: number[]}>(response)).received;
      }
    }
    return readApiJson<ImportResult>(await post(backup.header, "?commit=true"));
  }
  return readApiJson<ImportResult>(await post(JSON.stringify(backup)));
}
