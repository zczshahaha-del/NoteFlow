import { useEffect, type ReactNode } from "react";
import { create } from "zustand";
import { findFileById, initialWorkspaceTree } from "../workspaceTree";
import { reconcilePersistedNoteRecord } from "./tree";
import { clearSyncedNotes, loadPendingCreations, loadLocalSnapshot, loadPendingNoteEdits } from "./persistence";
import { prepareNoteJournal } from "./noteJournalScope";
import type { AppState, InternalAppState } from "./workspaceTypes";
import { createNoteSync } from "./noteSync";
import { createEditPreviewActions } from "./editPreviewActions";
import { createDraftActions } from "./draftActions";
import { createChatSessionActions } from "./chatSessionActions";
import { generateId } from "./workspaceHelpers";

export { reconcilePersistedNoteRecord };
export { generateId } from "./workspaceHelpers";

let abortCurrent: () => void;
export let lockLocalWorkspace: () => void;
let sync: ReturnType<typeof createNoteSync>;
export const syncKnowledgeBeforeBackup = () => sync.syncKnowledgeBeforeBackup();
export const loadTrash = (cursor?: string) => sync.loadTrash(cursor);

export const useAppStore = create<InternalAppState>((set, get, api) => {
  const useAppStore = api;
  sync = createNoteSync(useAppStore);
  const preview = createEditPreviewActions(useAppStore, sync);
  const draft = createDraftActions(useAppStore, sync);
  const chat = createChatSessionActions(useAppStore, sync);
  abortCurrent = chat.abortCurrent;
  lockLocalWorkspace = () => {
    const state = get();
    if (!state.hydratedUserId) return;
    preview.retainedEditPreviewDrafts.set(state.hydratedUserId,
      Object.fromEntries(Object.entries(state.editPreviewDrafts).filter(([, draft]) => draft.status !== "saved")));
    abortCurrent();
    sync.reset();
    set(api.getInitialState(), true);
  };
  const { localNoteEdits, noteSaveState } = sync;
  return {
    ...sync.actions,
    ...preview.actions,
    ...draft.actions,
    ...chat.actions,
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

    hydrate: (userId) => {
      preview.retainedEditPreviewDrafts.set(get().hydratedUserId, get().editPreviewDrafts);
      const retainedDrafts = preview.retainedEditPreviewDrafts.get(userId) ?? {};
      sync.reset();
      const creations = loadPendingCreations(userId);
      const snapshot = loadLocalSnapshot(userId, creations);
      const pending = loadPendingNoteEdits(userId, snapshot.treeData);
      const restored = noteSaveState("offline", "未同步的正文已恢复，联网后会自动提交。");
      sync.restorePendingEdits(userId, pending);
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
          generation: preview.nextGeneration(),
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
      for (const initial of creations) sync.startNoteCreation(initial);
      void get().refreshChatSessions()
        .then(async () => {
          if (get().hydratedUserId !== userId) return;
          const latestSession = get().chatSessions[0];
          if (latestSession) {
            await get().switchChatSession(latestSession.id);
          } else {
            set({ agentSessionId: null, chatMessages: [], chatSessionsLoading: false });
          }
        })
        .catch(() => set({ chatSessionsLoading: false }));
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
      abortCurrent();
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
    const reconnect = () => {
      if (useAppStore.getState().hydratedUserId !== userId) return;
      sync.retryPendingCreations();
      requestSync();
    };
    window.addEventListener("online", reconnect);
    window.addEventListener("focus", requestSync);
    requestSync();
    return () => {
      active = false;
      window.removeEventListener("online", reconnect);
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

export async function clearSyncedNotesForLogout() {
  const state = useAppStore.getState();
  const userId = state.hydratedUserId;
  if (!userId) throw new Error("请等工作区加载完成。");
  await syncKnowledgeBeforeBackup();
  await state.flushAllEditPreviewDrafts();
  if (useAppStore.getState().hydratedUserId !== userId || sync.localNoteEdits.size) {
    throw new Error("笔记或账号已发生变化，请重新检查。");
  }
  await clearSyncedNotes(userId);
}
