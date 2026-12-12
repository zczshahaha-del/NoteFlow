import { useEffect, type ReactNode } from "react";
import { create } from "zustand";
import type { AgentToolAction, AgentToolTrace, ChatMessage } from "../types";
import { findFileById, initialWorkspaceTree } from "../workspaceTree";
import { askAIStream } from "../services/aiStream";
import { draftConversationIndex, updateDraftConversation } from "../utils/aiWritingFlow";
import type { ChatPageState } from "../services/aiStream";
import { applyEditPreview, cancelEditPreview, createEditPreview, getEditPreview, restoreEditPreviewRevision, reviseEditPreview, saveEditPreviewContent, type EditTargetType } from "../services/edits";
import { createEditPreviewDraftSaver, currentEditPreviewDraft, type EditPreviewDraft } from "./editPreviewDrafts";
import { createMemory, extractMemory, isMemoryEnabled, listMemories } from "../services/memories";
import { bindAgentCheckpoint, cancelAgentRun, getLatestAgentCheckpoint, getLatestAgentTask, listAgentRuns, resolveAgentCheckpoint, type AgentCheckpointRecord } from "../services/agent";
import { createChatSession, deleteChatSession as deleteChatSessionRequest, listChatMessages, listChatSessions, renameChatSession as renameChatSessionRequest } from "../services/chatSessions";
import { reconcilePersistedNoteRecord, replaceNoteRecordInTree } from "./tree";
import { loadLocalSnapshot, loadPendingNoteEdits } from "./persistence";
import { prepareNoteJournal } from "./noteJournalScope";
import type { ChatMode, AppState, InternalAppState } from "./workspaceTypes";
import { createNoteSync } from "./noteSync";
import { newChatMessageMetadata, isNoteSourcedReply, taskWithCheckpoint, checkpointFromPayload, editPreviewIdFromCheckpoint, taskWithRunStatus, generateId, formatMemoryList } from "./workspaceHelpers";

export { reconcilePersistedNoteRecord };
export { generateId } from "./workspaceHelpers";

let sync: ReturnType<typeof createNoteSync>;
export const syncKnowledgeBeforeBackup = () => sync.syncKnowledgeBeforeBackup();
export const loadTrash = (cursor?: string) => sync.loadTrash(cursor);

let generationAbortController: AbortController | null = null;
let generationRunId: string | null = null;
let editPreviewDraftGeneration = 0;
const retainedEditPreviewDrafts = new Map<string | null, Record<string, EditPreviewDraft>>();

function withoutEditPreviewDraft(drafts: Record<string, EditPreviewDraft>, id: string) {
  const { [id]: removed, ...remaining } = drafts;
  void removed;
  return remaining;
}

const editPreviewDraftSaver = createEditPreviewDraftSaver({
  read: (id) => useAppStore.getState().editPreviewDrafts[id],
  update: (id, generation, patch, preview) => useAppStore.setState((state) => {
    const draft = state.editPreviewDrafts[id];
    if (!draft || draft.generation !== generation) return state;
    return {
      editPreviewDrafts: { ...state.editPreviewDrafts, [id]: { ...draft, ...patch } },
      ...(state.activeEditPreview?.id === id ? {
        ...(preview ? { activeEditPreview: preview } : {}),
        editPreviewError: patch.error ?? state.editPreviewError,
      } : {}),
    };
  }),
  save: saveEditPreviewContent,
});

export const useAppStore = create<InternalAppState>((set, get, api) => {
  const useAppStore = api;
  sync = createNoteSync(useAppStore);
  const { localNoteEdits, noteSaveState, persistLocalCurrentState, syncNoteContentBeforeAiEdit } = sync;
  return {
    ...sync.actions,
    hydratedUserId: null,
    serverSyncReady: false,
    centerMode: "note",
    draftSeed: "",
    draftCommand: null,
    activeDraftContext: null,
    chatSelection: null,
    activeEditPreview: null,
    editPreviewError: "",
    editPreviewDrafts: {},
    updateEditPreviewDraft: (content) => {
      const state = get();
      const preview = state.activeEditPreview;
      if (!preview || preview.targetType === "delete" || preview.status !== "preview" || state.chatLoading) return;
      const previous = currentEditPreviewDraft(preview, state.editPreviewDrafts[preview.id]);
      if (content === (previous?.content ?? preview.newContent)) return;
      const savedContent = previous?.savedContent ?? preview.newContent;
      set({
        editPreviewDrafts: { ...state.editPreviewDrafts, [preview.id]: {
          content,
          savedContent,
          expectedUpdatedAt: previous?.expectedUpdatedAt ?? preview.updatedAt,
          status: previous?.status === "saving" ? "saving" : content === savedContent && !previous?.saveUncertain ? "saved" : "unsaved",
          error: "",
          saveUncertain: previous?.saveUncertain ?? false,
          generation: previous?.generation ?? ++editPreviewDraftGeneration,
        } },
        editPreviewError: "",
      });
    },
    flushEditPreviewDraft: async (previewId) => {
      const id = previewId ?? get().activeEditPreview?.id;
      if (id) await editPreviewDraftSaver.flush(id);
    },
    flushAllEditPreviewDrafts: async () => {
      const results = await Promise.allSettled(Object.keys(get().editPreviewDrafts).map(id => editPreviewDraftSaver.flush(id)));
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    },
    pendingCheckpoint: null,
    pendingSourceFocus: null,
    pendingEditorSelection: null,
    activeEditorSectionId: null,
    selectedFileId: null,
    noteOpenError: null,
    expandedFolderIds: new Set(),
    fileContents: {},
    noteSaveState: noteSaveState("idle"),
    noteSaveStates: {},
    deletedNotes: [],
    workspaceLoading: false,
    workspaceError: null,
    workspaceIssues: [],
    agentSessionId: null,
    agentTask: null,
    agentRunHistory: [],
    agentTaskDetailOpen: false,
    chatMessages: [],
    chatLoading: false,
    chatSessions: [],
    chatSessionsLoading: false,
    treeData: initialWorkspaceTree,

    startDraft: (seed = "") => {
      const trimmedSeed = seed.trim();
      const messages: ChatMessage[] = trimmedSeed
        ? [
            {
              ...newChatMessageMetadata(),
              role: "user",
              text: trimmedSeed,
            },
            {
              ...newChatMessageMetadata(),
              role: "assistant",
              text: "你可以先调整卡片里的标题和要求，再生成大纲。",
              draftCard: { seed: trimmedSeed, title: trimmedSeed, requirements: "", rawRequest: trimmedSeed, manualOutline: true },
            },
          ]
        : [];
      set((state) => ({
        centerMode: "note",
        draftSeed: trimmedSeed,
        draftCommand: null,
        activeDraftContext: trimmedSeed
          ? {
              id: "",
              title: trimmedSeed,
              topic: trimmedSeed,
              stage: "configuring",
              busy: false,
              statusText: "等待确认标题和要求",
              errorText: "",
              completedSections: 0,
              totalSections: 0,
            }
          : null,
        chatSelection: null,
        activeEditPreview: null,
        editPreviewError: "",
        pendingCheckpoint: null,
        agentTask: null,
        pendingSourceFocus: null,
        pendingEditorSelection: null,
        activeEditorSectionId: null,
        noteSaveState: noteSaveState("idle"),
        chatMessages: messages.length ? [...state.chatMessages, ...messages] : state.chatMessages,
      }));
    },

    openPendingDraft: () => {
      const activeDraft = get().activeDraftContext;
      if (!activeDraft || activeDraft.stage === "configuring" || (activeDraft.stage === "failed" && !activeDraft.id)) {
        return;
      }
      const checkpoint = get().pendingCheckpoint ?? get().agentTask?.checkpoint ?? null;
      if (checkpoint?.checkpointType !== "draft_workspace") {
        set({ centerMode: "draft" });
        return;
      }
      const payload = checkpoint.payload ?? {};
      const seed = typeof payload.seed === "string" ? payload.seed.trim() : "";
      set((state) => ({
        centerMode: "draft",
        draftSeed: seed,
        draftCommand: null,
        // Keep the conversation card's durable status while the workspace is
        // open. Clearing it here made the card fall back to "configuring" after
        // the workspace was dismissed, even though the outline already existed.
        activeDraftContext: state.activeDraftContext,
        activeEditPreview: null,
        chatSelection: null,
        pendingCheckpoint: checkpoint,
        agentTask: taskWithCheckpoint(state.agentTask, checkpoint),
        pendingSourceFocus: null,
        noteSaveState: noteSaveState("idle"),
      }));
    },

    dismissDraftWorkspace: () => {
      set((state) => ({
        centerMode: state.centerMode === "draft" ? "note" : state.centerMode,
        draftCommand: null,
      }));
    },

    openPendingEditPreview: async () => {
      const checkpoint = get().pendingCheckpoint ?? get().agentTask?.checkpoint ?? null;
      const editPreviewId = editPreviewIdFromCheckpoint(checkpoint);
      if (!editPreviewId || get().chatLoading) return;
      try {
        const preview = await getEditPreview(editPreviewId);
        set((state) => ({
          centerMode: "edit",
          activeEditPreview: preview,
          editPreviewError: "",
          pendingCheckpoint: checkpoint,
          agentSessionId: checkpoint?.sessionId ?? state.agentSessionId,
          agentTask: taskWithCheckpoint(state.agentTask, checkpoint),
          draftSeed: "",
          draftCommand: null,
          activeDraftContext: null,
          chatSelection: null,
          pendingSourceFocus: null,
          pendingEditorSelection: null,
          noteSaveState: noteSaveState("idle"),
        }));
      } catch (error) {
        const text = error instanceof Error ? error.message : "打开修改预览失败";
        set((state) => ({
          chatMessages: [
            ...state.chatMessages,
            { ...newChatMessageMetadata(), role: "assistant", text },
          ],
        }));
      }
    },

    closeDraft: (outcome) => {
      set((state) => outcome?.draftId && state.activeDraftContext?.id !== outcome.draftId ? state : ({
        chatMessages: outcome ? updateDraftConversation(state.chatMessages, {
          checkpointId: state.pendingCheckpoint?.checkpointType === "draft_workspace" ? state.pendingCheckpoint.id : null,
          draftId: outcome.draftId || state.activeDraftContext?.id,
          seed: state.draftSeed || state.activeDraftContext?.topic || "",
        }, { status: outcome.status, draftId: outcome.draftId || state.activeDraftContext?.id }) : state.chatMessages,
        centerMode: "note",
        draftSeed: "",
        draftCommand: null,
        activeDraftContext: null,
        chatSelection: null,
        pendingCheckpoint: null,
        agentTask: taskWithCheckpoint(state.agentTask, null),
      }));
    },

    consumeDraftCommand: (id) => {
      set((state) => ({
        draftCommand: state.draftCommand?.id === id ? null : state.draftCommand,
      }));
    },

    setActiveDraftContext: (context) => {
      set((state) => ({ activeDraftContext: context,
        chatMessages: context?.id ? updateDraftConversation(state.chatMessages, {
          checkpointId: state.pendingCheckpoint?.checkpointType === "draft_workspace" ? state.pendingCheckpoint.id : null,
          draftId: context.id,
          seed: state.draftSeed || context.topic,
        }, { draftId: context.id }) : state.chatMessages,
      }));
    },

    requestDraftCommand: (action, feedback = "") => {
      const state = get();
      set({
        draftCommand: {
          id: `draft-command-${Date.now()}`,
          action,
          seed: state.activeDraftContext?.topic || state.draftSeed,
          feedback,
        },
      });
    },

    editDraftBrief: (messageId, patch) => {
      set(state => ({ chatMessages: state.chatMessages.map(message => {
        const card = message.draftCard;
        if (message.id !== messageId || !card || ["resolved", "cancelled"].includes(card.status || "")) return message;
        const updates = { ...patch };
        if (card.generatedBrief || card.draftId || card.requestPending) {
          delete updates.title;
          delete updates.requirements;
        }
        return { ...message, draftCard: { ...card, ...updates } };
      }) }));
    },

    generateDraftBrief: (messageId) => {
      const state = get();
      const checkpoint = state.pendingCheckpoint ?? state.agentTask?.checkpoint;
      const owner = { checkpointId: checkpoint?.checkpointType === "draft_workspace" ? checkpoint.id : null,
        draftId: state.activeDraftContext?.id, seed: state.draftSeed || state.activeDraftContext?.topic || "" };
      const index = draftConversationIndex(state.chatMessages, owner);
      const message = state.chatMessages[index];
      const card = message?.draftCard;
      if (!card || message.id !== messageId || card.generatedBrief || card.draftId || state.activeDraftContext?.id || card.requestPending || state.draftCommand || state.activeDraftContext?.busy) return;
      const brief = { title: (card.title ?? state.activeDraftContext?.title ?? card.seed).trim(), requirements: (card.requirements ?? "").trim(),
        rawRequest: card.rawRequest || (typeof checkpoint?.payload?.rawRequest === "string" ? checkpoint.payload.rawRequest : card.seed) };
      if (!brief.title) return;
      set({ chatMessages: state.chatMessages.map(item => item.id === messageId ? {...item, draftCard:{...item.draftCard!,requestPending:true}} : item),
        draftCommand: { id: `draft-brief-${newChatMessageMetadata().id}`, action: "generate_outline", seed: state.draftSeed,
        feedback: "", brief, messageId } });
    },

    addSelectionToChat: (selection) => {
      const text = selection.text.trim();
      if (!text) return;
      set({
        chatSelection: {
          id: `chat-selection-${Date.now()}`,
          text,
          noteId: selection.noteId ?? null,
          noteTitle: selection.noteTitle?.trim() || "当前笔记",
          surroundings: selection.surroundings,
          createdAt: new Date().toISOString(),
        },
      });
    },

    clearChatSelection: () => {
      set({ chatSelection: null });
    },

    createEditPreviewRequest: async (instruction, selectedText = "", targetType = null, sectionId = null) => {
      const state = get();
      if (state.chatLoading) return;
      if (!state.selectedFileId) {
        const userMsg: ChatMessage = { ...newChatMessageMetadata(), role: "user", text: instruction };
        const assistantMsg: ChatMessage = {
          ...newChatMessageMetadata(),
          role: "assistant",
          kind: "edit_preview_status",
          text: "请先打开一篇正式笔记，再让我生成修改预览。",
        };
        set((current) => ({ chatMessages: [...current.chatMessages, userMsg, assistantMsg] }));
        return;
      }

      const userMsg: ChatMessage = { ...newChatMessageMetadata(), role: "user", text: instruction };
      const assistantMsg: ChatMessage = {
        ...newChatMessageMetadata(),
        role: "assistant",
        kind: "edit_preview_status",
        text: "我正在生成修改预览，不会直接改正式笔记。",
      };
      set((current) => ({
        chatMessages: [...current.chatMessages, userMsg, assistantMsg],
        chatLoading: true,
        editPreviewError: "",
      }));

      try {
        await syncNoteContentBeforeAiEdit(state.selectedFileId);
        const preview = await createEditPreview({
          noteId: state.selectedFileId,
          targetType,
          sectionId,
          selectedText,
          instruction,
          keepStyle: true,
          memoryEnabled: isMemoryEnabled(),
        });
        set((current) => ({
        centerMode: "edit",
        activeEditPreview: preview,
        editPreviewError: "",
        draftSeed: "",
        draftCommand: null,
        activeDraftContext: null,
          chatMessages: current.chatMessages.map((message) =>
            message.id === assistantMsg.id
              ? {
                  ...message,
                  text: `已生成 AI 修改预览，正式笔记还没有变化。你可以在中间区域查看原文和修改后内容，再决定应用或取消。`,
                }
              : message
          ),
        }));
      } catch (error) {
        const text = error instanceof Error ? error.message : "修改预览生成失败";
        set((current) => ({
          chatMessages: current.chatMessages.map((message) =>
            message.id === assistantMsg.id ? { ...message, text } : message
          ),
        }));
      } finally {
        set({ chatLoading: false });
      }
    },

    reviseEditPreviewRequest: async (instruction) => {
      const preview = get().activeEditPreview;
      if (!preview || get().chatLoading) return false;
      const ownerId = get().hydratedUserId;
      const userMsg: ChatMessage = { ...newChatMessageMetadata(), role: "user", text: instruction };
      const assistantMsg: ChatMessage = {
        ...newChatMessageMetadata(),
        role: "assistant",
        kind: "edit_preview_status",
        text: "我会基于当前预览继续调整，仍然不会写回正式笔记。",
      };
      set((current) => ({
        chatMessages: [...current.chatMessages, userMsg, assistantMsg],
        chatLoading: true,
        centerMode: "edit",
        activeDraftContext: null,
        editPreviewError: "",
      }));
      try {
        await get().flushEditPreviewDraft(preview.id);
        if (get().hydratedUserId !== ownerId || get().activeEditPreview?.id !== preview.id) return false;
        const nextPreview = await reviseEditPreview(preview.id, instruction, isMemoryEnabled());
        if (get().hydratedUserId !== ownerId) return false;
        const checkpoint = get().pendingCheckpoint;
        let nextCheckpoint: AgentCheckpointRecord | null = checkpoint;
        if (checkpoint?.checkpointType === "edit_preview") {
          nextCheckpoint = await bindAgentCheckpoint(checkpoint.id, {
            editPreviewId: nextPreview.id,
            payload: { editPreviewId: nextPreview.id },
          }).catch(() => checkpoint);
        }
        set((current) => ({
          ...(current.activeEditPreview?.id === preview.id ? { activeEditPreview: nextPreview, editPreviewError: "" } : {}),
          editPreviewDrafts: withoutEditPreviewDraft(current.editPreviewDrafts, preview.id),
          ...(current.activeEditPreview?.id === preview.id ? { pendingCheckpoint: nextCheckpoint, agentTask: taskWithCheckpoint(current.agentTask, nextCheckpoint) } : {}),
          chatMessages: current.chatMessages.map((message) =>
            message.id === assistantMsg.id
              ? { ...message, text: "预览已更新。请在中间区域确认修改效果。" }
              : message
          ),
        }));
        return true;
      } catch (error) {
        if (get().hydratedUserId !== ownerId) return false;
        const text = error instanceof Error ? error.message : "继续调整失败";
        set((current) => ({
          ...(current.activeEditPreview?.id === preview.id ? { editPreviewError: text } : {}),
          chatMessages: current.chatMessages.map((message) =>
            message.id === assistantMsg.id ? { ...message, text } : message
          ),
        }));
        return false;
      } finally {
        if (get().hydratedUserId === ownerId) set({ chatLoading: false });
      }
    },

    restoreEditPreviewRevisionRequest: async (revisionId) => {
      const preview = get().activeEditPreview;
      if (!preview || get().chatLoading) return;
      const ownerId = get().hydratedUserId;
      set({ chatLoading: true, editPreviewError: "" });
      try {
        await get().flushEditPreviewDraft(preview.id);
        if (get().hydratedUserId !== ownerId || get().activeEditPreview?.id !== preview.id) return;
        const nextPreview = await restoreEditPreviewRevision(preview.id, revisionId);
        if (get().hydratedUserId !== ownerId) return;
        set(current => ({
          ...(current.activeEditPreview?.id === preview.id ? { activeEditPreview: nextPreview, centerMode: "edit", editPreviewError: "" } : {}),
          editPreviewDrafts: withoutEditPreviewDraft(current.editPreviewDrafts, preview.id),
        }));
      } catch (error) {
        if (get().hydratedUserId !== ownerId) return;
        const text = error instanceof Error ? error.message : "恢复预览版本失败";
        set((current) => ({
          ...(current.activeEditPreview?.id === preview.id ? { editPreviewError: text } : {}),
          chatMessages: [
            ...current.chatMessages,
            { ...newChatMessageMetadata(), role: "assistant", text },
          ],
        }));
        throw error;
      } finally {
        if (get().hydratedUserId === ownerId) set({ chatLoading: false });
      }
    },

    applyEditPreviewRequest: async (chatAction) => {
      const start = get();
      const editId = chatAction?.editId ?? start.activeEditPreview?.id;
      if (!editId || (!chatAction && start.chatLoading)) return;
      const noteId = chatAction?.noteId ??
        (start.activeEditPreview?.id === editId ? start.activeEditPreview.noteId : undefined);
      const startingPreviewId = start.activeEditPreview?.id;
      const ownerId = start.hydratedUserId;
      const sessionId = start.pendingCheckpoint?.sessionId;

      const updateStatusMessage = (messages: ChatMessage[], text: string): ChatMessage[] => (
        chatAction
          ? messages.map((message) => message.id === chatAction.assistantMessageId ? { ...message, text } : message)
          : [...messages, { ...newChatMessageMetadata(), role: "assistant", kind: "edit_preview_status", text }]
      );

      if (!chatAction) set({ chatLoading: true, editPreviewError: "" });
      try {
        await get().flushEditPreviewDraft(editId);
        if (get().hydratedUserId !== ownerId) return;
        if (!chatAction && get().activeEditPreview?.id !== editId) return;
        if (noteId) await syncNoteContentBeforeAiEdit(noteId);
        if (get().hydratedUserId !== ownerId) return;
        const result = await applyEditPreview(editId);
        const current = get();
        if (current.hydratedUserId !== ownerId) return;
        const ownsView = current.activeEditPreview?.id === startingPreviewId &&
          (!startingPreviewId || startingPreviewId === editId);
        set({
          ...(ownsView ? {
            activeEditPreview: null,
            editPreviewError: "",
            pendingCheckpoint: null,
            agentTask: taskWithCheckpoint(current.agentTask, null),
            centerMode: "note",
            activeDraftContext: null,
            selectedFileId: result.note.id,
            pendingEditorSelection: {
              id: `editor-selection-${Date.now()}`,
              noteId: result.note.id,
              markdown: result.preview.newContent,
              mode: ["selection", "section", "insert"].includes(result.preview.targetType) ? "select" : "caret-start",
            },
          } : {}),
          editPreviewDrafts: withoutEditPreviewDraft(current.editPreviewDrafts, editId),
          fileContents: { ...current.fileContents, [result.note.id]: result.note.content },
          treeData: replaceNoteRecordInTree(current.treeData, result.note),
          ...(current.selectedFileId === result.note.id ? { noteSaveState: noteSaveState("saved") } : {}),
          noteSaveStates: { ...current.noteSaveStates, [result.note.id]: noteSaveState("saved") },
          chatMessages: updateStatusMessage(current.chatMessages, "修改已应用到正式笔记，原文已保留在版本记录里。"),
        });
        persistLocalCurrentState();
        if (sessionId && get().agentSessionId === sessionId) get().refreshAgentRunHistory(sessionId);
      } catch (error) {
        if (get().hydratedUserId !== ownerId) return;
        const text = error instanceof Error ? error.message : "应用修改失败，请重试。";
        set((current) => ({
          ...(current.activeEditPreview?.id === editId ? { editPreviewError: text } : {}),
          chatMessages: updateStatusMessage(current.chatMessages, text),
        }));
      } finally {
        if (!chatAction && get().hydratedUserId === ownerId) set({ chatLoading: false });
      }
    },

    cancelEditPreviewRequest: async (chatAction) => {
      const start = get();
      const ownerId = start.hydratedUserId;
      const startingPreviewId = start.activeEditPreview?.id;
      const checkpoint = start.pendingCheckpoint ?? start.agentTask?.checkpoint ?? null;
      const editId = chatAction?.editId ?? startingPreviewId ?? editPreviewIdFromCheckpoint(checkpoint);
      if (!editId || (!chatAction && start.chatLoading)) return;
      if (!chatAction) set({ chatLoading: true, editPreviewError: "" });
      try {
        await cancelEditPreview(editId);
        if (get().hydratedUserId !== ownerId) return;
        const text = "已取消本次修改预览，正式笔记没有变化。";
        set((current) => ({
          ...(current.activeEditPreview?.id === startingPreviewId && (!startingPreviewId || startingPreviewId === editId) ? {
            activeEditPreview: null,
            editPreviewError: "",
            pendingCheckpoint: null,
            agentTask: taskWithCheckpoint(current.agentTask, null),
            centerMode: "note",
            activeDraftContext: null,
          } : {}),
          editPreviewDrafts: withoutEditPreviewDraft(current.editPreviewDrafts, editId),
          chatMessages: chatAction
            ? current.chatMessages.map((message) => message.id === chatAction.assistantMessageId ? { ...message, text } : message)
            : [...current.chatMessages, { ...newChatMessageMetadata(), role: "assistant", kind: "edit_preview_status", text }],
        }));
        if (checkpoint && get().agentSessionId === checkpoint.sessionId) get().refreshAgentRunHistory(checkpoint.sessionId);
      } catch (error) {
        if (get().hydratedUserId !== ownerId) return;
        const text = error instanceof Error ? error.message : "取消修改预览失败，请重试。";
        set((current) => ({
          ...(current.activeEditPreview?.id === editId ? { editPreviewError: text } : {}),
          ...(chatAction ? {
            chatMessages: current.chatMessages.map((message) =>
              message.id === chatAction.assistantMessageId ? { ...message, text } : message
            ),
          } : {}),
        }));
      } finally {
        if (!chatAction && get().hydratedUserId === ownerId) set({ chatLoading: false });
      }
    },

    closeEditPreview: () => {
      const previewId = get().activeEditPreview?.id;
      if (previewId) void get().flushEditPreviewDraft(previewId).catch(() => undefined);
      set((state) => ({
        activeEditPreview: null,
        editPreviewError: "",
        pendingCheckpoint: null,
        agentTask: taskWithCheckpoint(state.agentTask, null),
        centerMode: "note",
        activeDraftContext: null,
      }));
    },

    focusChatSource: (source) => {
      set((state) => ({
        selectedFileId: source.noteId,
        centerMode: "note",
        draftSeed: "",
        draftCommand: null,
        activeDraftContext: null,
        chatSelection: null,
        activeEditPreview: null,
        pendingCheckpoint: null,
        agentTask: taskWithCheckpoint(state.agentTask, null),
        pendingSourceFocus: source,
        noteSaveState: noteSaveState("idle"),
      }));
    },

    clearPendingSourceFocus: () => {
      set({ pendingSourceFocus: null });
    },

    clearPendingEditorSelection: () => {
      set({ pendingEditorSelection: null });
    },

    setActiveEditorSectionId: (sectionId) => {
      set((current) => current.activeEditorSectionId === sectionId ? current : { activeEditorSectionId: sectionId });
    },

    saveMemoryFromText: async (text) => {
      const trimmed = text.trim();
      if (!trimmed || get().chatLoading) return;
      const userMsg: ChatMessage = { ...newChatMessageMetadata(), role: "user", text: trimmed };
      const assistantMsg: ChatMessage = {
        ...newChatMessageMetadata(),
        role: "assistant",
        text: "我在判断这是不是适合长期保存的偏好。",
      };
      set((current) => ({
        chatMessages: [...current.chatMessages, userMsg, assistantMsg],
        chatLoading: true,
      }));
      try {
        const extracted = await extractMemory(trimmed, "global");
        const candidate =
          extracted.candidates.find((item) => item.shouldSave) ?? extracted.candidates[0];
        if (!candidate) {
          set((current) => ({
            chatMessages: current.chatMessages.map((message) =>
              message.id === assistantMsg.id
                ? { ...message, text: extracted.reason || "这句话暂时没有形成稳定记忆。" }
                : message
            ),
          }));
          return;
        }

        const memory = await createMemory({
          memoryType: candidate.memoryType,
          content: candidate.content,
          importance: candidate.importance,
          confidence: candidate.confidence,
          source: candidate.source,
          scope: candidate.scope,
          tags: candidate.tags,
        });
        const disabledHint = isMemoryEnabled()
          ? ""
          : "\n\n记忆功能当前是关闭状态，这条会保存，但暂时不会自动影响生成和修改。";
        set((current) => ({
          chatMessages: current.chatMessages.map((message) =>
            message.id === assistantMsg.id
              ? { ...message, text: `已保存。${disabledHint}` }
              : message
          ),
        }));
      } catch (error) {
        const errorText = error instanceof Error ? error.message : "保存记忆失败";
        set((current) => ({
          chatMessages: current.chatMessages.map((message) =>
            message.id === assistantMsg.id ? { ...message, text: errorText } : message
          ),
        }));
      } finally {
        set({ chatLoading: false });
      }
    },

    listMemoryRequest: async (text = "你记住了什么") => {
      if (get().chatLoading) return;
      const userMsg: ChatMessage = { ...newChatMessageMetadata(), role: "user", text };
      const assistantMsg: ChatMessage = {
        ...newChatMessageMetadata(),
        role: "assistant",
        text: "正在读取你的长期记忆。",
      };
      set((current) => ({
        chatMessages: [...current.chatMessages, userMsg, assistantMsg],
        chatLoading: true,
      }));
      try {
        const memories = await listMemories(false);
        set((current) => ({
          chatMessages: current.chatMessages.map((message) =>
            message.id === assistantMsg.id
              ? { ...message, text: formatMemoryList(memories) }
              : message
          ),
        }));
      } catch (error) {
        const errorText = error instanceof Error ? error.message : "读取记忆失败";
        set((current) => ({
          chatMessages: current.chatMessages.map((message) =>
            message.id === assistantMsg.id ? { ...message, text: errorText } : message
          ),
        }));
      } finally {
        set({ chatLoading: false });
      }
    },

    refreshAgentTask: (sessionId) => {
      const targetSessionId = sessionId === undefined ? get().agentSessionId : sessionId;
      void getLatestAgentTask(targetSessionId)
        .then((task) => {
          set((current) => ({
            agentTask: task,
            pendingCheckpoint: task?.checkpoint ?? current.pendingCheckpoint,
            agentSessionId: task?.run.sessionId ?? current.agentSessionId,
          }));
        })
        .catch(() => {});
    },

    refreshAgentRunHistory: (sessionId) => {
      const targetSessionId = sessionId === undefined ? get().agentSessionId : sessionId;
      void listAgentRuns(targetSessionId, 8)
        .then((tasks) => {
          set({ agentRunHistory: tasks });
        })
        .catch(() => {});
    },

    setAgentTaskDetailOpen: (open) => {
      set({ agentTaskDetailOpen: open });
      if (open) {
        get().refreshAgentRunHistory(get().agentSessionId);
      }
    },

    retryAgentTask: () => {
      const state = get();
      const inputText = state.agentTask?.run.inputText?.trim();
      if (!inputText || state.chatLoading) return;
      state.sendMessage(inputText);
    },

    refreshChatSessions: async () => {
      set({ chatSessionsLoading: true });
      try {
        const sessions = await listChatSessions(60);
        set({ chatSessions: sessions });
      } finally {
        set({ chatSessionsLoading: false });
      }
    },

    newChatSession: async () => {
      if (get().chatLoading) get().stopGeneration();
      const session = await createChatSession(get().selectedFileId);
      set((current) => ({
        agentSessionId: session.id,
        agentTask: null,
        agentRunHistory: [],
        pendingCheckpoint: null,
        agentTaskDetailOpen: false,
        chatMessages: [],
        chatLoading: false,
        chatSelection: null,
        centerMode: "note",
        draftSeed: "",
        draftCommand: null,
        activeDraftContext: null,
        activeEditPreview: null,
        chatSessions: [session, ...current.chatSessions.filter((item) => item.id !== session.id)],
      }));
    },

    switchChatSession: async (sessionId) => {
      if (!sessionId || sessionId === get().agentSessionId && get().chatMessages.length > 0) return;
      if (get().chatLoading) get().stopGeneration();
      set({
        agentSessionId: sessionId,
        agentTask: null,
        agentRunHistory: [],
        pendingCheckpoint: null,
        agentTaskDetailOpen: false,
        chatMessages: [],
        chatLoading: false,
        chatSelection: null,
        centerMode: "note",
        draftSeed: "",
        draftCommand: null,
        activeDraftContext: null,
        activeEditPreview: null,
        chatSessionsLoading: true,
      });
      try {
        const [messages, task, history] = await Promise.all([
          listChatMessages(sessionId),
          getLatestAgentTask(sessionId).catch(() => null),
          listAgentRuns(sessionId, 8).catch(() => []),
        ]);
        if (get().agentSessionId !== sessionId) return;
        const checkpoint = task?.checkpoint ?? null;
        set({
          chatMessages: messages,
          agentTask: task,
          agentRunHistory: history,
          pendingCheckpoint: checkpoint,
          draftSeed:
            checkpoint?.checkpointType === "draft_workspace" && typeof checkpoint.payload?.seed === "string"
              ? checkpoint.payload.seed
              : "",
        });
      } finally {
        if (get().agentSessionId === sessionId) set({ chatSessionsLoading: false });
      }
    },

    renameChatSession: async (sessionId, title) => {
      const session = await renameChatSessionRequest(sessionId, title.trim());
      set((current) => ({
        chatSessions: current.chatSessions.map((item) => item.id === sessionId ? session : item),
      }));
    },

    deleteChatSession: async (sessionId) => {
      if (get().chatLoading && get().agentSessionId === sessionId) get().stopGeneration();
      await deleteChatSessionRequest(sessionId);
      const remaining = get().chatSessions.filter((item) => item.id !== sessionId);
      set({ chatSessions: remaining });
      if (get().agentSessionId !== sessionId) return;
      if (remaining[0]) {
        await get().switchChatSession(remaining[0].id);
      } else {
        set({
          agentSessionId: null,
          agentTask: null,
          agentRunHistory: [],
          pendingCheckpoint: null,
          chatMessages: [],
          chatLoading: false,
          chatSelection: null,
          centerMode: "note",
          draftSeed: "",
          draftCommand: null,
          activeDraftContext: null,
          activeEditPreview: null,
        });
      }
    },

    hydrate: (userId) => {
      retainedEditPreviewDrafts.set(get().hydratedUserId, get().editPreviewDrafts);
      const retainedDrafts = retainedEditPreviewDrafts.get(userId) ?? {};
      sync.reset();
      const snapshot = loadLocalSnapshot(userId);
      const pending = loadPendingNoteEdits(userId, snapshot.treeData);
      const restored = noteSaveState("offline", "未同步的正文已恢复，联网后会自动提交。");
      for (const [id, edit] of pending) localNoteEdits.set(id, { userId, content: edit.content });
      set({
        hydratedUserId: userId,
        serverSyncReady: false,
        centerMode: "note",
        draftSeed: "",
        draftCommand: null,
        activeDraftContext: null,
        activeEditPreview: null,
        editPreviewDrafts: Object.fromEntries(Object.entries(retainedDrafts).map(([id, draft]) => [id, {
          ...draft,
          generation: ++editPreviewDraftGeneration,
          status: draft.status === "saving" ? "unsaved" : draft.status,
        }])),
        pendingSourceFocus: null,
        pendingEditorSelection: null,
        selectedFileId: snapshot.selectedFileId,
        noteOpenError: null,
        expandedFolderIds: new Set(),
        fileContents: snapshot.fileContents,
        noteSaveState: pending.has(snapshot.selectedFileId ?? "") ? restored : noteSaveState("idle"),
        noteSaveStates: Object.fromEntries([...pending.keys()].map(id => [id, restored])),
        deletedNotes: [],
        workspaceLoading: true,
        workspaceError: null,
        workspaceIssues: [],
        treeData: snapshot.treeData,
        agentSessionId: null,
        agentTask: null,
        agentRunHistory: [],
        agentTaskDetailOpen: false,
        pendingCheckpoint: null,
        chatMessages: [],
        chatLoading: false,
        chatSessions: [],
        chatSessionsLoading: true,
      });
      void get().refreshChatSessions()
        .then(async () => {
          const latestSession = get().chatSessions[0];
          if (latestSession) {
            await get().switchChatSession(latestSession.id);
          } else {
            set({ agentSessionId: null, chatMessages: [], chatSessionsLoading: false });
          }
        })
        .catch(() => set({ chatSessionsLoading: false }));
    },

    retryChatReply: (messageId) => {
      const state = get();
      const message = state.chatMessages[state.chatMessages.length - 1];
      if (state.chatLoading || message?.id !== messageId || message.role !== "assistant" ||
          message.streamState !== "failed" || !message.replyRequest || message.retryBlocked ||
          state.pendingCheckpoint || state.activeDraftContext || state.activeEditPreview) return;
      state.sendMessage(message.replyRequest.question, undefined, { retryMessageId: messageId });
    },

    sendMessage: async (text, pageState, options) => {
      const state = get();
      if (state.chatLoading) return;
      const retryMessage = options?.retryMessageId ? state.chatMessages[state.chatMessages.length - 1] : undefined;
      if (options?.retryMessageId && (retryMessage?.id !== options.retryMessageId ||
          retryMessage.streamState !== "failed" || !retryMessage.replyRequest || retryMessage.retryBlocked ||
          state.pendingCheckpoint || state.activeDraftContext || state.activeEditPreview)) return;
      const retryRequest = retryMessage?.replyRequest;
      const chatMode: ChatMode = retryRequest?.mode ?? options?.mode ?? "chat";
      let replaceOnFirstDelta = Boolean(retryRequest);

      generationAbortController?.abort();
      const abortController = new AbortController();
      generationAbortController = abortController;
      generationRunId = null;
      const isCurrentReply = () => generationAbortController === abortController && !abortController.signal.aborted;

      const userMsg: ChatMessage = {
        ...newChatMessageMetadata(),
        role: "user",
        text,
        chatMode,
        attachedSelection: state.chatSelection
          ? {
              text: state.chatSelection.text,
              noteId: state.chatSelection.noteId,
              noteTitle: state.chatSelection.noteTitle,
            }
          : undefined,
      };
      const assistantMsg: ChatMessage = {
        ...(retryMessage ? { ...retryMessage, createdAt: new Date().toISOString() } : newChatMessageMetadata()),
        role: "assistant",
        text: retryMessage?.text ?? "",
        chatMode,
        streamState: "streaming",
        errorText: undefined,
        retrying: Boolean(retryRequest),
      };

      set((current) => {
        // Only the latest recoverable turn needs a full request snapshot.
        const messages = current.chatMessages.map(message => message.id === retryMessage?.id
          ? assistantMsg : message.replyRequest ? { ...message, replyRequest: undefined } : message);
        return { chatMessages: retryMessage ? messages : [...messages, userMsg, assistantMsg], chatLoading: true };
      });

      try {
        const previewId = get().activeEditPreview?.id ?? editPreviewIdFromCheckpoint(get().pendingCheckpoint);
        if (previewId) await get().flushEditPreviewDraft(previewId);
        abortController.signal.throwIfAborted();
        const latest = get();
        const selectedFile = latest.selectedFileId
          ? findFileById(latest.treeData, latest.selectedFileId)
          : undefined;
        const selectionScope = pageState?.contextScope === "selection";
        const useCurrentNote = pageState?.contextScope === "current_note" || pageState?.contextScope === undefined;
        const documentContent = selectedFile && useCurrentNote
          ? (latest.fileContents[selectedFile.id] ?? selectedFile.content ?? "")
          : "";
        const requestPageState: ChatPageState = {
          currentNoteId: selectionScope ? state.chatSelection?.noteId ?? null : useCurrentNote ? selectedFile?.id ?? null : null,
          selectedText: pageState?.selectedText ?? "",
          selectionContext: selectionScope ? state.chatSelection?.surroundings : undefined,
          currentSectionId: useCurrentNote || selectionScope ? pageState?.currentSectionId ?? latest.activeEditorSectionId : null,
          dirty: Boolean(
            useCurrentNote && selectedFile &&
              (latest.noteSaveState.status === "unsaved" ||
                latest.noteSaveState.status === "saving" ||
                latest.noteSaveState.status === "offline" ||
                latest.noteSaveState.status === "error")
          ),
          unsavedContent: documentContent,
          centerMode: latest.centerMode,
          activeEditPreviewId: latest.activeEditPreview?.id ?? null,
          draftSeed: latest.draftSeed,
          activeDraftId: latest.activeDraftContext?.id ?? null,
          activeDraftTitle: latest.activeDraftContext?.title ?? "",
          activeDraftTopic: latest.activeDraftContext?.topic ?? "",
          contextScope: pageState?.contextScope ?? "auto",
        };
        const replyRequest = retryRequest ?? {
          question: text,
          mode: chatMode,
          documentTitle: selectionScope ? state.chatSelection?.noteTitle ?? "" : useCurrentNote ? selectedFile?.name.replace(/\.md$/, "") ?? "" : "",
          documentContent,
          pageState: requestPageState,
          history: state.chatMessages
            .filter(message => requestPageState.contextScope !== "none" || !isNoteSourcedReply(message))
            .map(({ role, text }) => ({ role, text })),
          memoryEnabled: isMemoryEnabled(),
        };
        set(current => ({ chatMessages: current.chatMessages.map(message =>
          message.id === assistantMsg.id ? { ...message, replyRequest } : message) }));
        const toolActionTasks: Promise<void>[] = [];

          const handleAgentToolAction = async (action: AgentToolAction) => {
            const payload = action.payload ?? {};
            const checkpointId = typeof payload.checkpointId === "string" ? payload.checkpointId : null;
          if (action.toolName === "note_draft_tool" && action.action === "open_draft_workspace") {
            const plannedSeed = typeof payload.seed === "string" ? payload.seed.trim() : "";
            const seed = plannedSeed || text;
            const payloadCheckpoint = checkpointFromPayload(payload.checkpoint);
            set({
              centerMode: "note",
              draftSeed: seed,
              draftCommand: null,
              activeDraftContext: {
                id: "",
                title: seed || "未命名笔记",
                topic: seed || "未命名笔记",
                stage: "configuring",
                busy: false,
                statusText: "正在根据你的要求生成大纲…",
                errorText: "",
                completedSections: 0,
                totalSections: 0,
              },
              activeEditPreview: null,
              pendingCheckpoint: payloadCheckpoint,
              pendingSourceFocus: null,
              noteSaveState: noteSaveState("idle"),
            });
            set((current) => ({
              chatMessages: current.chatMessages.map((message) =>
                message.id === assistantMsg.id
                  ? {
                      ...message,
                      draftCard: { seed, checkpointId, title: typeof payload.draftBrief === "object" && payload.draftBrief ? String((payload.draftBrief as Record<string, unknown>).title || seed) : seed,
                        requirements: typeof payload.draftBrief === "object" && payload.draftBrief ? String((payload.draftBrief as Record<string, unknown>).requirements || "") : "",
                        rawRequest: typeof payload.rawRequest === "string" ? payload.rawRequest : text,
                        manualOutline: Boolean(payload.manualOutline) },
                    }
                  : message
              ),
            }));
            if (checkpointId && !payloadCheckpoint) {
              const checkpoint = await getLatestAgentCheckpoint(get().agentSessionId).catch(() => null);
              if (checkpoint?.id === checkpointId) {
                set((current) => ({
                  pendingCheckpoint: checkpoint,
                  agentTask: taskWithCheckpoint(current.agentTask, checkpoint),
                }));
              }
            } else if (payloadCheckpoint) {
              set((current) => ({
                agentSessionId: payloadCheckpoint.sessionId,
                agentTask: taskWithCheckpoint(current.agentTask, payloadCheckpoint),
              }));
            }
            return;
          }

          if (action.toolName === "note_draft_tool" && (action.action === "regenerate_outline" || action.action === "revise_body")) {
            const current = get();
            const draftId = typeof payload.draftId === "string" ? payload.draftId : "";
            const expectedUpdatedAt = typeof payload.expectedUpdatedAt === "string" ? payload.expectedUpdatedAt : "";
            const pending = current.pendingCheckpoint;
            const bound = checkpointFromPayload(payload.checkpoint);
            if (!isCurrentReply() || !draftId || !expectedUpdatedAt || !bound || bound.id !== checkpointId ||
                bound.sessionId !== current.agentSessionId || bound.payload?.draftId !== draftId ||
                (pending && pending.id !== checkpointId) || (current.activeDraftContext?.id && current.activeDraftContext.id !== draftId)) return;
            const payloadSeed = typeof payload.seed === "string" ? payload.seed.trim() : "";
            const seed = payloadSeed || current.activeDraftContext?.topic || current.draftSeed;
            const feedback =
              typeof payload.feedback === "string" && payload.feedback.trim()
                ? payload.feedback.trim()
                : text;
            set({
              centerMode: "draft",
              pendingCheckpoint: bound,
              draftSeed: seed,
              draftCommand: {
                id: `draft-command-${Date.now()}`,
                action: action.action,
                draftId,
                expectedUpdatedAt,
                seed,
                feedback,
              },
              activeEditPreview: null,
              pendingSourceFocus: null,
              noteSaveState: noteSaveState("idle"),
            });
            return;
          }

          if (action.toolName === "note_draft_tool" && action.action === "cancel_draft") {
            get().closeDraft({ status: "cancelled", draftId: get().activeDraftContext?.id });
            set((current) => ({
              chatMessages: current.chatMessages.map((message) =>
                message.id === assistantMsg.id
                  ? { ...message, text: action.message || "已取消当前草稿任务。" }
                  : message
              ),
            }));
            return;
          }

          if (action.toolName === "note_edit_tool" && action.action === "apply_preview") {
            const editId =
              typeof payload.editPreviewId === "string" ? payload.editPreviewId : get().activeEditPreview?.id;
            if (editId) {
              await get().applyEditPreviewRequest({
                editId,
                noteId: typeof payload.noteId === "string" ? payload.noteId : undefined,
                assistantMessageId: assistantMsg.id,
              });
            }
            return;
          }

          if (action.toolName === "note_edit_tool" && action.action === "cancel_preview") {
            const editId =
              typeof payload.editPreviewId === "string" ? payload.editPreviewId : get().activeEditPreview?.id;
            if (editId) {
              await get().cancelEditPreviewRequest({ editId, assistantMessageId: assistantMsg.id });
            }
            return;
          }

          if (action.toolName === "note_edit_tool" && action.action === "revise_preview") {
            const editId =
              typeof payload.editPreviewId === "string" ? payload.editPreviewId : get().activeEditPreview?.id;
            const instruction = typeof payload.instruction === "string" ? payload.instruction : text;
            if (!editId) return;
            const actionOwnerId = get().hydratedUserId;
            const startingPreviewId = get().activeEditPreview?.id;
            try {
              await get().flushEditPreviewDraft(editId);
              if (get().hydratedUserId !== actionOwnerId) return;
              const nextPreview = await reviseEditPreview(editId, instruction, isMemoryEnabled());
              if (get().hydratedUserId !== actionOwnerId) return;
              set((current) => ({
                ...(current.activeEditPreview?.id === startingPreviewId && (!startingPreviewId || startingPreviewId === editId) ? {
                  centerMode: "edit", activeEditPreview: nextPreview, activeDraftContext: null,
                } : {}),
                editPreviewDrafts: withoutEditPreviewDraft(current.editPreviewDrafts, editId),
                chatMessages: current.chatMessages.map((message) =>
                  message.id === assistantMsg.id
                    ? { ...message, text: "预览已更新。请在中间区域确认修改效果。" }
                    : message
                ),
              }));
              if (checkpointId) {
                const checkpoint = await bindAgentCheckpoint(checkpointId, {
                  editPreviewId: nextPreview.id,
                  payload: { editPreviewId: nextPreview.id },
                }).catch(() => null);
                if (checkpoint) {
                  set((current) => ({
                    pendingCheckpoint: checkpoint,
                    agentTask: taskWithCheckpoint(current.agentTask, checkpoint),
                  }));
                }
              }
            } catch (error) {
              if (get().hydratedUserId !== actionOwnerId) return;
              const errorText = error instanceof Error ? error.message : "继续调整失败";
              set((current) => ({
                ...(current.activeEditPreview?.id === editId ? { editPreviewError: errorText } : {}),
                chatMessages: current.chatMessages.map((message) =>
                  message.id === assistantMsg.id ? { ...message, text: errorText } : message
                ),
              }));
            }
            return;
          }

          if (action.toolName === "note_edit_tool" && action.action === "resume_edit_preview") {
            const editId = typeof payload.editPreviewId === "string" ? payload.editPreviewId : null;
            if (!editId) return;
            try {
              const preview = await getEditPreview(editId);
              let checkpoint = checkpointFromPayload(payload.checkpoint) ?? get().pendingCheckpoint;
              if (checkpointId) {
                checkpoint = checkpointFromPayload(payload.checkpoint)
                  ?? await getLatestAgentCheckpoint(get().agentSessionId).catch(() => checkpoint);
              }
              set((current) => ({
                centerMode: "edit",
                activeEditPreview: preview,
                activeDraftContext: null,
                pendingCheckpoint: checkpoint,
                agentSessionId: checkpoint?.sessionId ?? current.agentSessionId,
                agentTask: taskWithCheckpoint(current.agentTask, checkpoint ?? current.agentTask?.checkpoint ?? null),
              }));
            } catch (error) {
              const errorText = error instanceof Error ? error.message : "恢复修改预览失败";
              set((current) => ({
                chatMessages: current.chatMessages.map((message) =>
                  message.id === assistantMsg.id ? { ...message, text: errorText } : message
                ),
              }));
            }
            return;
          }

          if (action.toolName === "note_edit_tool" && action.action === "create_preview") {
            const noteId = typeof payload.noteId === "string" ? payload.noteId : latest.selectedFileId;
            const instruction =
              typeof payload.instruction === "string" ? payload.instruction : text;
            const selectedText =
              typeof payload.selectedText === "string" ? payload.selectedText : pageState?.selectedText ?? "";
            const sectionId =
              typeof payload.sectionId === "string" ? payload.sectionId : null;
            const contextSectionId =
              typeof payload.contextSectionId === "string" ? payload.contextSectionId : requestPageState.currentSectionId ?? null;
            const targetType =
              typeof payload.targetType === "string" ? (payload.targetType as EditTargetType) : null;

            if (!noteId) {
              set((current) => ({
                chatMessages: current.chatMessages.map((message) =>
                  message.id === assistantMsg.id
                    ? { ...message, text: "请先打开一篇正式笔记，再让我生成修改预览。" }
                    : message
                ),
              }));
              return;
            }

            try {
              await syncNoteContentBeforeAiEdit(noteId);
              const preview = await createEditPreview({
                noteId,
                targetType,
                sectionId,
                contextSectionId,
                selectedText,
                instruction,
                keepStyle: true,
                memoryEnabled: isMemoryEnabled(),
              });
              set((current) => ({
                centerMode: "edit",
                activeEditPreview: preview,
                pendingCheckpoint: current.pendingCheckpoint,
                draftSeed: "",
                draftCommand: null,
                activeDraftContext: null,
                chatMessages: current.chatMessages.map((message) =>
                  message.id === assistantMsg.id
                    ? {
                        ...message,
                        text: "已生成 AI 修改预览，正式笔记还没有变化。你可以在中间区域查看原文和修改后内容，再决定应用或取消。",
                      }
                    : message
                ),
              }));
              if (checkpointId) {
                const checkpoint = await bindAgentCheckpoint(checkpointId, {
                  editPreviewId: preview.id,
                  payload: { editPreviewId: preview.id },
                }).catch(() => null);
                if (checkpoint) {
                  set((current) => ({
                    pendingCheckpoint: checkpoint,
                    agentTask: taskWithCheckpoint(current.agentTask, checkpoint),
                  }));
                }
              }
            } catch (error) {
              const errorText = error instanceof Error ? error.message : "修改预览生成失败";
              set((current) => ({
                agentTask: current.agentTask?.run.id
                  ? taskWithRunStatus(current.agentTask, current.agentTask.run.id, "failed")
                  : current.agentTask,
                chatMessages: current.chatMessages.map((message) =>
                  message.id === assistantMsg.id ? { ...message, text: errorText } : message
                ),
              }));
              if (checkpointId) {
                await resolveAgentCheckpoint(checkpointId, "failed", { error: errorText }).catch(() => null);
              }
            }
          }
        };

        await askAIStream({
          ...replyRequest,
          sessionId: latest.agentSessionId,
          retryAnswerOnly: Boolean(retryRequest),
          retryOfRunId: retryMessage?.agentRunId,
          signal: abortController.signal,
          onContext: (context) => {
            if (!isCurrentReply()) return;
            set((current) => ({
              chatMessages: current.chatMessages.map((message) =>
                message.id === assistantMsg.id
                  ? {
                      ...message,
                      contextMode: context.contextMode,
                      sources: context.sources,
                    }
                  : message
              ),
            }));
          },
          onAnswerReplace: (content) => {
            if (!isCurrentReply()) return;
            replaceOnFirstDelta = false;
            set((current) => ({
              chatMessages: current.chatMessages.map((message) =>
                message.id === assistantMsg.id
                  ? { ...message, text: content }
                  : message
              ),
            }));
          },
          onAgentSession: (session) => {
            if (!isCurrentReply()) return;
            generationRunId = session.runId;
            set((current) => ({
              agentSessionId: session.sessionId,
              agentTask: {
                run: {
                  id: session.runId,
                  sessionId: session.sessionId,
                  intent: session.intent,
                  status: "running",
                  rawStatus: "running",
                  inputText: text,
                  outputText: "",
                  errorMessage: null,
                  startedAt: new Date().toISOString(),
                  finishedAt: null,
                  toolTraces: [],
                },
                checkpoint: current.pendingCheckpoint?.sessionId === session.sessionId
                  ? current.pendingCheckpoint
                  : null,
              },
              chatMessages: current.chatMessages.map((message) =>
                message.id === assistantMsg.id
                  ? {
                      ...message,
                      agentSessionId: session.sessionId,
                      agentRunId: session.runId,
                      retryBlocked: !["general_chat", "note_search", "note_context_qa", "unknown"].includes(session.intent),
                    }
                  : message.id === userMsg.id
                    ? {
                        ...message,
                        agentSessionId: session.sessionId,
                        agentRunId: session.runId,
                      }
                    : message
              ),
            }));
          },
          onToolTrace: (trace: AgentToolTrace) => {
            if (!isCurrentReply()) return;
            const visibleTrace = trace.metadata?.silent !== true;
            set((current) => {
              const task = current.agentTask;
              return {
                agentTask:
                  visibleTrace && task && task.run.id === trace.runId
                    ? {
                        ...task,
                        checkpoint: task.checkpoint ?? null,
                        run: {
                          ...task.run,
                          toolTraces: [...task.run.toolTraces, trace],
                        },
                      }
                    : task,
                chatMessages: current.chatMessages.map((message) =>
                  visibleTrace && message.id === assistantMsg.id
                    ? {
                        ...message,
                        toolTraces: [...(message.toolTraces ?? []), trace],
                      }
                    : message
                ),
              };
            });
          },
          onAgentDone: (result) => {
            if (!isCurrentReply()) return;
            set((current) => ({
              chatMessages: result.status === "failed" || result.status === "cancelled"
                ? current.chatMessages.map(message => message.id === assistantMsg.id
                  ? { ...message, streamState: result.status === "failed" ? "failed" : "stopped" }
                  : message)
                : current.chatMessages,
              agentTask: result.status === "failed"
                ? taskWithRunStatus(current.agentTask, result.runId, "failed")
                : current.agentTask?.checkpoint
                ? taskWithCheckpoint(current.agentTask, current.agentTask.checkpoint)
                : taskWithRunStatus(current.agentTask, result.runId, result.status),
            }));
          },
          onAgentError: (event) => {
            if (!isCurrentReply()) return;
            const errorText = event.message || "Agent 执行失败，请稍后重试。";
            set((current) => {
              const runId = event.runId ?? current.agentTask?.run.id;
              const failedTask = runId ? taskWithRunStatus(current.agentTask, runId, "failed") : current.agentTask;
              return {
                chatMessages: current.chatMessages.map(message => message.id === assistantMsg.id
                  ? { ...message, streamState: "failed", errorText }
                  : message),
                agentTask: failedTask
                  ? {
                      ...failedTask,
                      run: {
                        ...failedTask.run,
                        errorMessage: errorText,
                      },
                    }
                  : failedTask,
              };
            });
          },
          onToolAction: (action) => {
            if (!isCurrentReply()) return;
            set(current => ({ chatMessages: current.chatMessages.map(message =>
              message.id === assistantMsg.id ? { ...message, retryBlocked: true } : message) }));
            if (retryRequest) throw new Error("这次请求需要处理笔记任务，请回到对应任务继续。");
            toolActionTasks.push(handleAgentToolAction(action));
          },
          onDelta: (delta) => {
            if (!isCurrentReply()) return;
            set((current) => ({
              chatMessages: current.chatMessages.map((message) =>
                message.id === assistantMsg.id && message.streamState !== "failed"
                  ? { ...message, text: (replaceOnFirstDelta ? "" : message.text) + delta }
                  : message
              ),
            }));
            replaceOnFirstDelta = false;
          },
        });
        await Promise.all(toolActionTasks);
      } catch (error) {
        if (generationAbortController !== abortController) return;
        if (error instanceof Error && error.name === "AbortError") {
          set((current) => ({
            agentTask: current.agentTask?.run.id
              ? taskWithRunStatus(current.agentTask, current.agentTask.run.id, "cancelled")
              : current.agentTask,
            chatMessages: current.chatMessages.map((message) =>
              message.id === assistantMsg.id
                ? { ...message, text: message.text || "已停止生成。", streamState: "stopped" }
                : message
            ),
          }));
          return;
        }

        const errorText =
          error instanceof Error ? error.message : "DeepSeek API 调用失败，请稍后重试。";
        set((current) => ({
          agentTask: current.agentTask?.run.id
            ? {
                ...taskWithRunStatus(current.agentTask, current.agentTask.run.id, "failed")!,
                run: {
                  ...taskWithRunStatus(current.agentTask, current.agentTask.run.id, "failed")!.run,
                  errorMessage: errorText,
                },
              }
            : current.agentTask,
          chatMessages: current.chatMessages.map((message) =>
            message.id === assistantMsg.id ? { ...message, errorText, streamState: "failed" } : message
          ),
        }));
      } finally {
        if (generationAbortController === abortController) {
          generationAbortController = null;
          generationRunId = null;
          set((current) => ({
            chatLoading: false,
            chatMessages: current.chatMessages.map(message =>
              message.id === assistantMsg.id
                ? { ...message, retrying: false,
                  replyRequest: message.streamState === "failed" ? message.replyRequest : undefined,
                  streamState: message.streamState === "streaming"
                  ? abortController.signal.aborted ? "stopped" : "completed" : message.streamState }
                : message
            ),
          }));
        }
        get().refreshAgentRunHistory(get().agentSessionId);
        void get().refreshChatSessions().catch(() => {});
      }
    },

    stopGeneration: () => {
      const runId = generationRunId;
      generationAbortController?.abort();
      generationRunId = null;
      set((state) => ({
        chatLoading: false,
        chatMessages: state.chatMessages.map(message =>
          message.streamState === "streaming" ? { ...message, streamState: "stopped", retrying: false, replyRequest: undefined } : message
        ),
        agentTask: runId ? taskWithRunStatus(state.agentTask, runId, "cancelled") : state.agentTask,
      }));
      if (runId) {
        void cancelAgentRun(runId)
          .then((task) => {
            if (task && !get().chatLoading && get().agentTask?.run.id === runId) {
              set({
                agentTask: task,
                pendingCheckpoint: task.checkpoint ?? null,
              });
            }
            get().refreshAgentRunHistory(get().agentSessionId);
          })
          .catch(() => {});
      }
    },
  };
});

export function AppProvider({
  children,
  userId,
}: {
  children: ReactNode;
  userId: string;
}) {
  const hydratedUserId = useAppStore((state) => state.hydratedUserId);
  const serverSyncReady = useAppStore((state) => state.serverSyncReady);
  const unopenedNoteId = useAppStore((state) => {
    const id = state.selectedFileId;
    return id && state.fileContents[id] === undefined && findFileById(state.treeData, id)?.content === undefined ? id : null;
  });

  useEffect(() => {
    if (hydratedUserId === userId && unopenedNoteId && !sync.noteOpenRequests.has(unopenedNoteId)) {
      void sync.readOpenedNote(unopenedNoteId);
    }
  }, [hydratedUserId, unopenedNoteId, userId]);

  useEffect(() => {
    let active = true;
    void prepareNoteJournal().then(() => {
      if (active) useAppStore.getState().hydrate(userId);
    });
    return () => {
      active = false;
      generationAbortController?.abort();
      generationAbortController = null;
      generationRunId = null;
      sync.clearScheduledNoteSave();
    };
  }, [userId]);

  useEffect(() => {
    if (hydratedUserId !== userId) return;
    void sync.loadStructuredWorkspace(userId);
  }, [hydratedUserId, userId]);

  useEffect(() => {
    if (hydratedUserId !== userId) return;
    const flush = () => {
      if (useAppStore.getState().hydratedUserId === userId) {
        void useAppStore.getState().flushAllEditPreviewDrafts().catch(() => undefined);
      }
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      const state = useAppStore.getState();
      if (state.hydratedUserId !== userId || !Object.values(state.editPreviewDrafts)
        .some(draft => draft.content !== draft.savedContent || draft.saveUncertain || draft.status === "saving")) return;
      flush();
      event.preventDefault();
      event.returnValue = "";
    };
    const onVisibility = () => { if (document.visibilityState === "hidden") flush(); };
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      const previousId = previous.activeEditPreview?.id;
      if (state.hydratedUserId === userId && previous.hydratedUserId === userId && previousId &&
        (state.activeEditPreview?.id !== previousId || (previous.centerMode === "edit" && state.centerMode !== "edit"))) {
        void state.flushEditPreviewDraft(previousId).catch(() => undefined);
      }
    });
    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      unsubscribe();
      window.removeEventListener("beforeunload", beforeUnload);
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
      flush();
    };
  }, [hydratedUserId, userId]);

  // Preserve the old safety net for rollback / bulk state changes, without
  // subscribing React to every keystroke or duplicating the action's write.
  useEffect(() => {
    let active = true;
    let queued = false;
    const schedule = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        const state = useAppStore.getState();
        if (!active || state.hydratedUserId !== userId) return;
        const checkpoint = sync.localStateCheckpoint?.userId === userId ? sync.localStateCheckpoint.snapshot : null;
        if (checkpoint?.treeData === state.treeData && checkpoint.fileContents === state.fileContents && checkpoint.selectedFileId === state.selectedFileId) return;
        sync.persistLocalCurrentState();
      });
    };
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.treeData !== previous.treeData || state.fileContents !== previous.fileContents || state.selectedFileId !== previous.selectedFileId || state.hydratedUserId !== previous.hydratedUserId) schedule();
    });
    // Keep the legacy baseline current when leaving, including a code rollback.
    const flush = () => {
      if (useAppStore.getState().hydratedUserId === userId) sync.persistLocalCurrentState();
    };
    const onVisibility = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    schedule();
    return () => {
      active = false; unsubscribe();
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
      flush();
    };
  }, [userId]);

  useEffect(() => {
    if (hydratedUserId !== userId) return;
    let active = true;
    let syncing = false;
    const flush = async () => {
      const state = useAppStore.getState();
      if (state.hydratedUserId !== userId || !navigator.onLine || syncing) return;
      if (!state.serverSyncReady) {
        if (!state.workspaceLoading) await sync.loadStructuredWorkspace(userId);
        return;
      }
      syncing = true;
      try {
        for (const [id, edit] of sync.localNoteEdits) {
          if (edit.userId === userId && state.noteSaveStates[id]?.status === "offline") state.retryNoteSave(id);
        }
        await Promise.allSettled(sync.noteSavesInFlight.values());
        if (active) await sync.flushOfflineNoteQueue(userId);
      } finally {
        syncing = false;
      }
    };
    const requestSync = () => void flush().catch(() => undefined);
    window.addEventListener("online", requestSync);
    window.addEventListener("focus", requestSync);
    requestSync();
    return () => {
      active = false;
      window.removeEventListener("online", requestSync);
      window.removeEventListener("focus", requestSync);
    };
  }, [hydratedUserId, serverSyncReady, userId]);

  useEffect(() => {
    if (hydratedUserId !== userId) return;
    const refresh = () => {
      const state = useAppStore.getState();
      if (document.visibilityState === "visible" && state.hydratedUserId === userId && state.serverSyncReady &&
          state.centerMode === "note" && state.selectedFileId) {
        void sync.readOpenedNote(state.selectedFileId, true);
      }
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [hydratedUserId, userId]);

  return <>{children}</>;
}

export function useAppState(): AppState {
  return useAppStore();
}
