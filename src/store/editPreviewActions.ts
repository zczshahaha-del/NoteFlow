import type { ChatMessage } from "../types";
import { applyEditPreview, cancelEditPreview, createEditPreview, getEditPreview, restoreEditPreviewRevision, reviseEditPreview, saveEditPreviewContent } from "../services/edits";
import { createEditPreviewDraftSaver, currentEditPreviewDraft, type EditPreviewDraft } from "./editPreviewDrafts";
import { isMemoryEnabled } from "../services/memories";
import { bindAgentCheckpoint, type AgentCheckpointRecord } from "../services/agent";
import { replaceNoteRecordInTree } from "./tree";
import type { InternalAppState, WorkspaceStore } from "./workspaceTypes";
import { newChatMessageMetadata, taskWithCheckpoint, editPreviewIdFromCheckpoint } from "./workspaceHelpers";
import type { NoteSync } from "./noteSync";

export function withoutEditPreviewDraft(drafts: Record<string, EditPreviewDraft>, id: string) {
  const { [id]: removed, ...remaining } = drafts;
  void removed;
  return remaining;
}

export function createEditPreviewActions(useAppStore: WorkspaceStore, sync: NoteSync) {
  const { setState: set, getState: get } = useAppStore;
  const { noteSaveState, persistLocalCurrentState, syncNoteContentBeforeAiEdit } = sync;
  let sequence = 0;
  function nextGeneration() { return ++sequence; }
  const retainedEditPreviewDrafts = new Map<string | null, Record<string, EditPreviewDraft>>();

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
  const actions: Pick<InternalAppState,
    "updateEditPreviewDraft" | "flushEditPreviewDraft" | "flushAllEditPreviewDrafts" | "openPendingEditPreview" | "createEditPreviewRequest" | "reviseEditPreviewRequest" | "restoreEditPreviewRevisionRequest" | "applyEditPreviewRequest" | "cancelEditPreviewRequest" | "closeEditPreview"> = {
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
          generation: previous?.generation ?? nextGeneration(),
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
  };
  return { actions, nextGeneration, retainedEditPreviewDrafts };
}
