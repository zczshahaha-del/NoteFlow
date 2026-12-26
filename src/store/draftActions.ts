import { isMemoryEnabled } from "../services/memories";
import type { ChatMessage } from "../types";
import { draftConversationIndex, updateDraftConversation } from "../utils/aiWritingFlow";
import type { InternalAppState, WorkspaceStore } from "./workspaceTypes";
import { newChatMessageMetadata, taskWithCheckpoint } from "./workspaceHelpers";
import type { NoteSync } from "./noteSync";

export function createDraftActions(useAppStore: WorkspaceStore, sync: NoteSync) {
  const { setState: set, getState: get } = useAppStore;
  const { noteSaveState } = sync;

  const actions: Pick<InternalAppState,
    "startDraft" | "openPendingDraft" | "dismissDraftWorkspace" | "closeDraft" | "consumeDraftCommand" | "setActiveDraftContext" | "requestDraftCommand" | "editDraftBrief" | "generateDraftBrief"> = {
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
          memoryEnabled: isMemoryEnabled(),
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
        memoryEnabled: isMemoryEnabled(), feedback: "", brief, messageId } });
    },
  };
  return { actions };
}
