import { apiFetch, readApiError, readApiJson } from "./api";
import type { ChatMessage, ChatSessionSummary } from "../types";

export async function listChatSessions(limit = 60, archived = false, offset = 0): Promise<ChatSessionSummary[]> {
  const response = await apiFetch(`/api/chat-sessions?limit=${limit}${archived ? `&archived=true&offset=${offset}` : ""}`);
  if (!response.ok) throw new Error(await readApiError(response));
  const data = await readApiJson<{ sessions: ChatSessionSummary[] }>(response);
  return data.sessions;
}

export async function createChatSession(
  currentNoteId?: string | null
): Promise<ChatSessionSummary> {
  const response = await apiFetch("/api/chat-sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ currentNoteId: currentNoteId ?? null }),
  });
  if (!response.ok) throw new Error(await readApiError(response));
  const data = await readApiJson<{ session: ChatSessionSummary }>(response);
  return data.session;
}

export async function listChatMessages(sessionId: string): Promise<ChatMessage[]> {
  const response = await apiFetch(
    `/api/chat-sessions/${encodeURIComponent(sessionId)}/messages?limit=300`
  );
  if (!response.ok) throw new Error(await readApiError(response));
  const data = await readApiJson<{ messages: ChatMessage[] }>(response);
  return data.messages;
}

export async function renameChatSession(
  sessionId: string,
  title: string
): Promise<ChatSessionSummary> {
  const response = await apiFetch(`/api/chat-sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title }),
  });
  if (!response.ok) throw new Error(await readApiError(response));
  const data = await readApiJson<{ session: ChatSessionSummary }>(response);
  return data.session;
}

export interface DeletionPreview {
  messages: number;
  runs: number;
  checkpoints: number;
  graphRows: number;
  sources: number;
  copies: number;
  jobs: number;
  external: number;
  confirmation: string;
}

export async function previewChatDeletion(id: string): Promise<DeletionPreview> {
  const response = await apiFetch(`/api/chat-sessions/${encodeURIComponent(id)}/deletion-preview`);
  if (!response.ok) throw new Error(await readApiError(response));
  const data = await readApiJson<DeletionPreview>(response);
  if (!data.confirmation) throw new Error("删除清单无效，请重新预览。");
  return data;
}

export async function deleteChatSession(sessionId: string, confirmation?: string): Promise<void> {
  const path = `/api/chat-sessions/${encodeURIComponent(sessionId)}`;
  const response = confirmation === undefined ? await apiFetch(path, { method: "DELETE" })
    : await apiFetch(path + "/purge", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation }),
      });
  if (!response.ok) throw new Error(await readApiError(response));
}
