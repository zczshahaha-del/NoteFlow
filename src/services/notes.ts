import { apiFetch, readApiError, readApiJson } from "./api";
import { categoryCatalog, type NoteCategoryRecord } from "./categories";
import type { ChatSource } from "../types";

export interface NoteRecord {
  id: string;
  title: string;
  categoryId: string | null;
  summary: string | null;
  tags: string[];
  content: string;
  contentHash: string;
  creationContentHash?: string;
  isPinned: boolean;
  isFavorite: boolean;
  indexStatus: string;
  createdAt: string | null;
  updatedAt: string | null;
  deletedAt: string | null;
}

export type NoteListRecord = Omit<NoteRecord, "content" | "contentHash"> & Partial<Pick<NoteRecord, "content" | "contentHash">>;

export interface NoteVersionRecord {
  id: string;
  noteId: string;
  title: string;
  content: string;
  changeSummary: string | null;
  source: string;
  createdAt: string | null;
}

export interface NoteSectionRecord {
  id: string;
  noteId: string;
  parentId: string | null;
  title: string;
  level: number;
  sortOrder: number;
  content: string;
  tokenCount: number;
  createdAt: string | null;
}

export interface NoteIndexJobRecord {
  id: string;
  noteId: string;
  status: "pending" | "running" | "success" | "failed" | string;
  errorMessage: string | null;
  stats?: Record<string, unknown>;
  retryCount?: number;
  maxRetries?: number;
  nextAttemptAt?: string | null;
  createdAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface NoteSearchQueryPlan {
  originalQuery: string;
  searchQuery: string;
  intent: string;
  scopeHint: string;
  terms: string[];
  rewrittenQueries: string[];
}

export interface NoteSearchResponse {
  query: NoteSearchQueryPlan;
  results: ChatSource[];
}

export type NoteSearchMode = "hybrid" | "literal";
export type NoteSearchScope = "all" | "title" | "content";

export interface NotePayload {
  id?: string;
  title: string;
  categoryId?: string | null;
  summary?: string | null;
  tags?: string[];
  content?: string;
  isPinned?: boolean;
  isFavorite?: boolean;
  idempotencyKey?: string;
}

export interface NoteUpdatePayload {
  title?: string;
  categoryId?: string | null;
  summary?: string | null;
  tags?: string[];
  content?: string;
  isPinned?: boolean;
  isFavorite?: boolean;
  indexStatus?: string;
  source?: "manual_edit" | "auto_save" | "restore";
  changeSummary?: string | null;
  expectedUpdatedAt?: string | null;
  expectedContentHash?: string | null;
}

export class NoteVersionConflictError extends Error {}

interface NotePage {
  notes: NoteListRecord[];
  nextCursor?: string | null;
  snapshotVersion?: string;
}

export async function notePage(scope: "active" | "trash", cursor?: string, catalogVersion?: string): Promise<NotePage> {
  const url = new URLSearchParams({ scope, limit: "200", includeContent: "false" });
  if (catalogVersion) url.set("catalogVersion", catalogVersion);
  if (cursor) url.set("cursor", cursor);
  const response = await apiFetch(`/api/notes?${url}`);
  if (response.status === 409) throw new NoteVersionConflictError("目录已变化，请重新加载");
  if (!response.ok) throw new Error(await readApiError(response));
  return readApiJson<NotePage>(response);
}

async function verifySnapshot(categories: NoteCategoryRecord[], notes: NoteListRecord[], version?: string) {
  if (!version || !globalThis.crypto?.subtle) return;
  const bytes = new TextEncoder().encode(JSON.stringify([categories, notes]));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
  if (hex !== version) throw new NoteVersionConflictError("目录已变化，请重新加载");
}

export async function loadCatalog(
  current: () => boolean,
  showFirstPage?: (categories: NoteCategoryRecord[], notes: NoteListRecord[]) => void,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { categories, catalogVersion } = await categoryCatalog();
      const seenCursors = new Set<string>();
      const records = new Map<string, NoteListRecord>();
      let cursor: string | undefined;
      let version: string | undefined;
      do {
        if (!current()) throw new Error("工作区已切换");
        const page = await notePage("active", cursor, catalogVersion);
        if (!current()) throw new Error("工作区已切换");
        if ((catalogVersion && catalogVersion !== page.snapshotVersion) ||
            (cursor && version !== page.snapshotVersion) ||
            (page.nextCursor && seenCursors.has(page.nextCursor))) {
          throw new NoteVersionConflictError("目录已变化，请重新加载");
        }
        version = page.snapshotVersion;
        for (const note of page.notes) {
          if (records.has(note.id)) throw new NoteVersionConflictError("目录已变化，请重新加载");
          records.set(note.id, note);
        }
        if (!cursor && catalogVersion && page.nextCursor) showFirstPage?.(categories, page.notes);
        cursor = page.nextCursor || undefined;
        if (cursor) seenCursors.add(cursor);
      } while (cursor);
      const notes = Array.from(records.values());
      if (!catalogVersion) await verifySnapshot(categories, notes, version);
      return { categories, notes: notes.filter(note => !note.deletedAt) };
    } catch (error) {
      if (!current() || attempt || !(error instanceof NoteVersionConflictError)) throw error;
    }
  }
}

export async function searchNotes(
  query: string,
  options: {
    noteId?: string | null;
    limit?: number;
    signal?: AbortSignal;
    mode?: NoteSearchMode;
    scope?: NoteSearchScope;
  } = {}
): Promise<NoteSearchResponse> {
  const response = await apiFetch("/api/notes/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query,
      noteId: options.noteId ?? null,
      limit: options.limit ?? 12,
      mode: options.mode ?? "hybrid",
      scope: options.scope ?? "all",
    }),
    signal: options.signal,
  });
  if (!response.ok) throw new Error(await readApiError(response));
  return readApiJson<NoteSearchResponse>(response);
}

export async function getNote(noteId: string): Promise<NoteRecord> {
  const response = await apiFetch(`/api/notes/${encodeURIComponent(noteId)}`, { cache: "no-store" });
  if (!response.ok) throw new Error(await readApiError(response));
  const data = await readApiJson<{ note: NoteRecord }>(response);
  return data.note;
}

export async function createNote(payload: NotePayload): Promise<NoteRecord> {
  const response = await apiFetch("/api/notes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(await readApiError(response));
  const data = await readApiJson<{ note: NoteRecord }>(response);
  return data.note;
}

export async function updateNote(
  noteId: string,
  payload: NoteUpdatePayload
): Promise<NoteRecord> {
  const response = await apiFetch(`/api/notes/${encodeURIComponent(noteId)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (response.status === 409) {
    const data = await response.clone().json().catch(() => null);
    if (data?.error?.code === "NOTE_VERSION_CONFLICT" || data?.detail?.code === "NOTE_VERSION_CONFLICT") {
      throw new NoteVersionConflictError(data?.error?.message || data?.detail?.message || "笔记已在其他页面更新。");
    }
  }
  if (!response.ok) throw new Error(await readApiError(response));
  const data = await readApiJson<{ note: NoteRecord }>(response);
  return data.note;
}

export async function deleteNote(noteId: string) {
  const response = await apiFetch(`/api/notes/${encodeURIComponent(noteId)}`, {
    method: "DELETE",
  });
  if (!response.ok) throw new Error(await readApiError(response));
}

export async function restoreNote(noteId: string): Promise<NoteRecord> {
  const response = await apiFetch(`/api/notes/${encodeURIComponent(noteId)}/restore`, {
    method: "POST",
  });
  if (!response.ok) throw new Error(await readApiError(response));
  const data = await readApiJson<{ note: NoteRecord }>(response);
  return data.note;
}

export type VersionSummary = Omit<NoteVersionRecord, "content">;

export async function listNoteVersions(noteId: string, cursor?: string) {
  const query = cursor ? "?cursor=" + encodeURIComponent(cursor) : "";
  const response = await apiFetch(`/api/notes/${encodeURIComponent(noteId)}/versions${query}`);
  if (!response.ok) throw new Error(await readApiError(response));
  return readApiJson<{ versions: VersionSummary[]; nextCursor: string | null }>(response);
}

export async function getNoteVersion(noteId: string, versionId: string) {
  const response = await apiFetch(`/api/notes/${encodeURIComponent(noteId)}/versions/${encodeURIComponent(versionId)}`);
  if (!response.ok) throw new Error(await readApiError(response));
  return (await readApiJson<{ version: NoteVersionRecord }>(response)).version;
}

export async function restoreNoteVersion(
  noteId: string,
  versionId: string,
  expectedContentHash: string,
): Promise<NoteRecord> {
  const response = await apiFetch(
    `/api/notes/${encodeURIComponent(noteId)}/versions/${encodeURIComponent(versionId)}/restore`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedContentHash }) }
  );
  if (!response.ok) throw new Error(await readApiError(response));
  const data = await readApiJson<{ note: NoteRecord }>(response);
  return data.note;
}

export async function getNoteOutline(noteId: string): Promise<{
  noteId: string;
  indexStatus: string;
  sections: NoteSectionRecord[];
}> {
  const response = await apiFetch(`/api/notes/${encodeURIComponent(noteId)}/outline`);
  if (!response.ok) throw new Error(await readApiError(response));
  return readApiJson<{
    noteId: string;
    indexStatus: string;
    sections: NoteSectionRecord[];
  }>(response);
}

export async function reindexNote(noteId: string): Promise<{
  note: NoteRecord;
  job: NoteIndexJobRecord;
}> {
  const response = await apiFetch(`/api/notes/${encodeURIComponent(noteId)}/reindex`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "manual" }),
  });
  if (!response.ok) throw new Error(await readApiError(response));
  return readApiJson<{ note: NoteRecord; job: NoteIndexJobRecord }>(response);
}

export async function listIndexJobs(noteId?: string): Promise<NoteIndexJobRecord[]> {
  const query = noteId ? `?noteId=${encodeURIComponent(noteId)}` : "";
  const response = await apiFetch(`/api/index-jobs${query}`);
  if (!response.ok) throw new Error(await readApiError(response));
  const data = await readApiJson<{ jobs: NoteIndexJobRecord[] }>(response);
  return data.jobs;
}

export async function getRelatedNotes(noteId: string): Promise<ChatSource[]> {
  const response = await apiFetch(`/api/notes/${encodeURIComponent(noteId)}/related`);
  if (!response.ok) throw new Error(await readApiError(response));
  const data = await readApiJson<{ related: ChatSource[] }>(response);
  return data.related;
}
