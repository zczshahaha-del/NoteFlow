import { withoutEditPreviewDraft } from "./editPreviewActions";
import type { AgentToolAction, AgentToolTrace, ChatMessage } from "../types";
import { findFileById } from "../workspaceTree";
import { askAIStream } from "../services/aiStream";
import type { ChatPageState } from "../services/aiStream";
import { createEditPreview, getEditPreview, reviseEditPreview, type EditTargetType } from "../services/edits";
import { createMemory, extractMemory, isMemoryEnabled, listMemories } from "../services/memories";
import { bindAgentCheckpoint, cancelAgentRun, getLatestAgentCheckpoint, getLatestAgentTask, listAgentRuns, resolveAgentCheckpoint } from "../services/agent";
import { createChatSession, deleteChatSession as deleteChatSessionRequest, listChatMessages, listChatSessions, renameChatSession as renameChatSessionRequest } from "../services/chatSessions";
import type { ChatMode, InternalAppState, WorkspaceStore } from "./workspaceTypes";
import { newChatMessageMetadata, isNoteSourcedReply, taskWithCheckpoint, checkpointFromPayload, editPreviewIdFromCheckpoint, taskWithRunStatus, formatMemoryList } from "./workspaceHelpers";
import type { NoteSync } from "./noteSync";

export function createChatSessionActions(useAppStore: WorkspaceStore, sync: NoteSync) {
  const { setState: set, getState: get } = useAppStore;
  const { noteSaveState, syncNoteContentBeforeAiEdit } = sync;
  let generationAbortController: AbortController | null = null;
  let generationRunId: string | null = null;
  function abortCurrent() {
    generationAbortController?.abort();
    generationAbortController = null;
    generationRunId = null;
  }
  const actions: Pick<InternalAppState,
    "addSelectionToChat" | "clearChatSelection" | "focusChatSource" | "clearPendingSourceFocus" | "clearPendingEditorSelection" | "setActiveEditorSectionId" | "saveMemoryFromText" | "listMemoryRequest" | "refreshAgentTask" | "refreshAgentRunHistory" | "setAgentTaskDetailOpen" | "retryAgentTask" | "refreshChatSessions" | "newChatSession" | "switchChatSession" | "renameChatSession" | "deleteChatSession" | "retryChatReply" | "sendMessage" | "stopGeneration"> = {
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
      const owner = get().hydratedUserId;
      set({ chatSessionsLoading: true });
      try {
        const sessions = await listChatSessions(60);
        if (get().hydratedUserId === owner) set({ chatSessions: sessions });
      } finally {
        if (get().hydratedUserId === owner) set({ chatSessionsLoading: false });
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

    deleteChatSession: async (sessionId, confirmation) => {
      const owner = get().hydratedUserId;
      if (get().chatLoading && get().agentSessionId === sessionId) get().stopGeneration();
      await deleteChatSessionRequest(sessionId, confirmation);
      if (get().hydratedUserId !== owner) return;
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
          memoryEnabled: options?.memoryEnabled !== false && isMemoryEnabled(),
        };
        set(current => ({ chatMessages: current.chatMessages.map(message =>
          message.id === assistantMsg.id ? { ...message, replyRequest } : message) }));
        let turnMemoryEnabled = replyRequest.memoryEnabled;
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
                memoryEnabled: turnMemoryEnabled && isMemoryEnabled(),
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
              const nextPreview = await reviseEditPreview(editId, instruction, turnMemoryEnabled && isMemoryEnabled());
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
                memoryEnabled: turnMemoryEnabled && isMemoryEnabled(),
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
                      ...context,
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
            if (session.memoryEnabled === false) turnMemoryEnabled = false;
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
  return { actions, abortCurrent };
}
