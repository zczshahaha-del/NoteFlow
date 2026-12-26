import { create } from "zustand";
import type { FileNode } from "../types";
import { findFileById } from "../workspaceTree";
import { clearKnowledgeBase, loadKnowledgeBase, migrateKnowledgeBase, type KnowledgeBaseSnapshot } from "../services/knowledgeBase";
import { createCategory, deleteCategory, listCategories, updateCategory } from "../services/categories";
import { createNote, deleteNote, getNote, listIndexJobs, loadCatalog, notePage, NoteVersionConflictError, reindexNote as reindexNoteRequest, restoreNote, restoreNoteVersion as restoreNoteVersionRequest, updateNote } from "../services/notes";
import { hasRemoteConflict, getOfflineNoteEdit, listOfflineNoteEdits, queueOfflineNoteEdit, removeOfflineNoteEdit, type OfflineNoteEdit } from "../services/offlineQueue";
import { buildTreeFromRecords, collectFileIds, collectFolderIds, findNode, findParentFolderId, insertNode, moveNodeToParent, noteName, reconcilePersistedNoteRecord, removeNode, renameNode, replaceNoteRecordInTree, titleFromNodeName, togglePinned, updateFileContentInTree, updateFileMetadata, updateNodeIndexStatus } from "./tree";
import { type PendingCreation, savePendingCreation, clearPendingCreation, type PendingNoteEdit, unboundNoteEdits, isBundledDemoSnapshot, clearLocalNoteContentIfMatches, clearRecoveredNoteEdit, hasPendingLocalNoteContent, listRecoverableNoteEdits, readRecoverableNoteEdit, rebaseLocalNoteContent, resolveSelectedFileId, saveLocalSnapshot, saveLocalNoteContent } from "./persistence";
import { noteJournalScope, withInactiveNoteJournal } from "./noteJournalScope";
import type { NoteSaveStatus, NoteSaveState, AppState, InternalAppState, WorkspaceStore } from "./workspaceTypes";
import { taskWithCheckpoint } from "./workspaceHelpers";

export function createNoteSync(useAppStore: WorkspaceStore) {
  const { setState: set, getState: get } = useAppStore;
  const noteSaveTimers = new Map<string, ReturnType<typeof window.setTimeout>>();
  const indexJobPollTimers = new Map<string, ReturnType<typeof window.setTimeout>>();
  const noteSavesInFlight = new Map<string, Promise<void>>();
  let workspaceEpoch = 0;
  const noteMutationQueues = new Map<string, Promise<void>>();
  const noteOpenRequests = new Map<string, object>();
  const localNoteEdits = new Map<string, PendingNoteEdit & { userId: string | null }>();
  const ownOfflineFallbacks = new Map<string, OfflineNoteEdit>();
  const noteCreationRequests = new Map<string, object>();
  let workspaceLoadRequest: object | null = null;
  let partialCatalog: { userId: string; baseline: KnowledgeBaseSnapshot } | null = null;
  const workspaceOperations = new Map<string, { nodeId: string; deletedIds: Set<string>; run: () => Promise<void>; busy: boolean }>();

  function runWorkspaceOperation<T>(id: string, nodeId: string, label: string, operation: (active: () => boolean, retrying: boolean) => Promise<T>, success?: (value: T) => void, deletedIds = new Set<string>()) {
    const userId = useAppStore.getState().hydratedUserId, epoch = workspaceEpoch;
    const task = { nodeId, deletedIds, busy: false, run: async () => {} };
    let retrying = false;
    const active = () => workspaceOperations.get(id) === task && useAppStore.getState().hydratedUserId === userId && workspaceEpoch === epoch;
    task.run = async () => {
      if (task.busy || !active()) return;
      task.busy = true;
      useAppStore.setState(state => ({ workspaceIssues: state.workspaceIssues.map(issue => issue.id === id ? { ...issue, busy: true } : issue) }));
      try {
        const value = await operation(active, retrying);
        if (!active()) return;
        success?.(value);
        workspaceOperations.delete(id);
        useAppStore.setState(state => ({ workspaceIssues: state.workspaceIssues.filter(issue => issue.id !== id), workspaceError: null }));
        persistLocalCurrentState();
      } catch (error) {
        if (!active()) return;
        retrying = true;
        const message = error instanceof Error ? error.message : `${label}未完成`;
        useAppStore.setState(state => ({ workspaceIssues: [...state.workspaceIssues.filter(issue => issue.id !== id), { id, label, message, busy: false }], workspaceError: message }));
      } finally { task.busy = false; }
    };
    workspaceOperations.set(id, task);
    void task.run();
  }

  function startNoteCreation(initial: PendingCreation) {
    const { id } = initial;
    const ownerId = get().hydratedUserId;
    const creation = {};
    noteCreationRequests.set(id, creation);
    const ownsCreation = () => get().hydratedUserId === ownerId && noteCreationRequests.get(id) === creation &&
      Boolean(findFileById(get().treeData, id));
    runWorkspaceOperation(`create:${id}`, id, '创建笔记', (active) => enqueueNoteMutation(id,
      () => active() && ownsCreation() ? createNote(initial) : Promise.resolve(null)), (note) => {
        if (!ownsCreation()) return;
        if (!note || note.id !== id) throw new Error("创建响应与当前笔记不匹配，请重试。");
        const current = get();
        const currentNode = findFileById(current.treeData, id)!;
        const content = localNoteEdits.has(id) ? (current.fileContents[id] ?? note.content) : note.content;
        const merged = { ...note, content,
          title: titleFromNodeName(currentNode.name) !== initial.title ? titleFromNodeName(currentNode.name) : note.title,
          indexStatus: content !== note.content ? 'outdated' : note.indexStatus };
        set({
          fileContents: { ...current.fileContents, [note.id]: content },
          treeData: replaceNoteRecordInTree(current.treeData, merged),
        });
        persistLocalCurrentState();
        if (content === note.content) {
          if (ownerId) clearLocalNoteContentIfMatches(ownerId, id, content);
          clearScheduledNoteSave(id); localNoteEdits.delete(id); setNoteSaveState(id, noteSaveState('saved'));
        } else {
          advanceEditBase(id, { updatedAt: note.updatedAt, contentHash: note.creationContentHash ?? note.contentHash });
          setNoteSaveState(id, noteSaveState('unsaved')); scheduleNoteSave(id, content);
        }
        noteCreationRequests.delete(id);
        if (ownerId) clearPendingCreation(ownerId, id);
      });
  }

  function retryPendingCreations() {
    for (const id of noteCreationRequests.keys()) void workspaceOperations.get(`create:${id}`)?.run();
  }

  function mergeWorkspaceRefresh(remote: KnowledgeBaseSnapshot, started: KnowledgeBaseSnapshot, current: KnowledgeBaseSnapshot, userId: string, creatingAtStart: Set<string>) {
    const flatten = (nodes: FileNode[], parentId: string | null = null, result = new Map<string, { node: FileNode; parentId: string | null }>()) => {
      for (const node of nodes) { result.set(node.id, { node, parentId }); if (node.children) flatten(node.children, node.id, result); }
      return result;
    };
    const before = flatten(started.treeData), local = flatten(current.treeData), next = flatten(remote.treeData);
    const pendingNodes = new Set([...workspaceOperations.values()].map(task => task.nodeId));
    const pendingDeletes = new Set([...workspaceOperations.values()].flatMap(task => [...task.deletedIds]));
    const dirty = (id: string) => localNoteEdits.get(id)?.userId === userId ||
      current.fileContents[id] !== started.fileContents[id];
    for (const [id, entry] of next) {
      const previous = before.get(id), latest = local.get(id);
      if (pendingDeletes.has(id) || (previous && !latest)) { next.delete(id); delete remote.fileContents[id]; continue; }
      if (!latest) continue;
      const node = { ...entry.node };
      if (latest.node.type === 'file' && dirty(id)) {
        node.content = current.fileContents[id] ?? latest.node.content ?? '';
        node.contentHash = latest.node.contentHash;
        node.updatedAt = latest.node.updatedAt;
        node.indexStatus = 'outdated';
        remote.fileContents[id] = node.content;
      } else if (latest.node.type === 'file' && node.content === undefined &&
                 node.updatedAt && node.updatedAt === latest.node.updatedAt && current.fileContents[id] !== undefined) {
        node.content = current.fileContents[id];
        node.contentHash = latest.node.contentHash;
        remote.fileContents[id] = node.content;
      }
      for (const field of ['name', 'pinned', 'favorite', 'tags'] as const) {
        if (pendingNodes.has(id) || (previous && latest.node[field] !== previous.node[field])) Object.assign(node, { [field]: latest.node[field] });
      }
      next.set(id, { node, parentId: pendingNodes.has(id) || (previous && latest.parentId !== previous.parentId) ? latest.parentId : entry.parentId });
    }
    const keepLocal = (id: string) => {
      if (next.has(id)) return;
      const entry = local.get(id); if (!entry) return;
      next.set(id, { node: { ...entry.node }, parentId: entry.parentId });
      if (entry.node.type === 'file') remote.fileContents[id] = current.fileContents[id] ?? entry.node.content ?? '';
      if (entry.parentId) keepLocal(entry.parentId);
    };
    for (const [id, entry] of local) {
      if (!before.has(id) || creatingAtStart.has(id) || pendingNodes.has(id) || noteCreationRequests.has(id) || (entry.node.type === 'file' && dirty(id))) keepLocal(id);
    }
    const roots: FileNode[] = [];
    for (const entry of next.values()) if (entry.node.type === 'folder') entry.node.children = [];
    for (const entry of next.values()) {
      const parent = entry.parentId ? next.get(entry.parentId)?.node : null;
      if (parent?.type === 'folder') parent.children!.push(entry.node); else roots.push(entry.node);
    }
    return { ...remote, treeData: roots };
  }

  function enqueueNoteMutation<T>(noteId: string, operation: () => Promise<T>): Promise<T> {
    const previous = noteMutationQueues.get(noteId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(operation);
    const settled = result.then(
      () => undefined,
      () => undefined
    );
    noteMutationQueues.set(noteId, settled);
    void settled.finally(() => {
      if (noteMutationQueues.get(noteId) === settled) noteMutationQueues.delete(noteId);
    });
    return result;
  }

  function snapshotFromState(state: InternalAppState): KnowledgeBaseSnapshot {
    return {
      treeData: state.treeData,
      fileContents: state.fileContents,
      selectedFileId: state.selectedFileId,
    };
  }

  function noteSaveState(status: NoteSaveStatus, message?: string): NoteSaveState {
    return {
      status,
      message,
      updatedAt: status === "saved" ? new Date().toISOString() : undefined,
    };
  }

  let localStateCheckpoint: { userId: string; snapshot: KnowledgeBaseSnapshot } | null = null;
  function persistLocalCurrentState() {
    const state = useAppStore.getState();
    // Partial trees must never compact the edit journal or overwrite offline data.
    if (partialCatalog?.userId === state.hydratedUserId) return;
    if (state.hydratedUserId) {
      const snapshot = snapshotFromState(state);
      if (saveLocalSnapshot(state.hydratedUserId, snapshot, new Set(localNoteEdits.keys()))) {
        localStateCheckpoint = { userId: state.hydratedUserId, snapshot };
      }
    }
  }

  function clearScheduledNoteSave(noteId?: string) {
    for (const [id, timer] of noteSaveTimers) if (!noteId || id === noteId) {
      window.clearTimeout(timer); noteSaveTimers.delete(id);
    }
  }

  function setNoteSaveState(noteId: string, value: NoteSaveState) {
    useAppStore.setState(state => ({
      noteSaveStates: { ...state.noteSaveStates, [noteId]: value },
      ...(state.selectedFileId === noteId ? { noteSaveState: value } : {}),
    }));
  }

  function startPersistNoteContent(noteId: string, content: string) {
    const promise = persistNoteContent(noteId, content);
    noteSavesInFlight.set(noteId, promise);
    void promise.finally(() => {
      if (noteSavesInFlight.get(noteId) === promise) noteSavesInFlight.delete(noteId);
    });
  }

  function scheduleNoteSave(noteId: string, content: string) {
    clearScheduledNoteSave(noteId);
    const ownerId = useAppStore.getState().hydratedUserId, epoch = workspaceEpoch;
    noteSaveTimers.set(noteId, window.setTimeout(() => {
      noteSaveTimers.delete(noteId);
      if (useAppStore.getState().hydratedUserId !== ownerId || workspaceEpoch !== epoch || !findFileById(useAppStore.getState().treeData, noteId)) return;
      startPersistNoteContent(noteId, content);
    }, 700));
  }

  function clearOwnOfflineFallback(userId: string, noteId: string) {
    const edit = ownOfflineFallbacks.get(noteId);
    if (edit?.userId !== userId) return;
    ownOfflineFallbacks.delete(noteId);
    void removeOfflineNoteEdit(edit).catch(() => undefined);
  }

  // Only a write in this tab's own edit chain can advance an outstanding draft.
  function advanceEditBase(noteId: string, note: Pick<PendingNoteEdit, "contentHash" | "updatedAt">) {
    const edit = localNoteEdits.get(noteId);
    if (!edit) return;
    const base = { updatedAt: note.updatedAt ?? null, contentHash: note.contentHash ?? null };
    Object.assign(edit, base);
    if (edit.userId) rebaseLocalNoteContent(edit.userId, noteId, edit.content, base);
  }

  async function persistNoteContent(noteId: string, content: string) {
    const ownerId = useAppStore.getState().hydratedUserId, epoch = workspaceEpoch;
    const ownsNote = () => useAppStore.getState().hydratedUserId === ownerId && workspaceEpoch === epoch && Boolean(findFileById(useAppStore.getState().treeData, noteId));
    if (!ownsNote() || useAppStore.getState().fileContents[noteId] !== content) return;
    const editOwner = localNoteEdits.get(noteId);
    let baseUpdatedAt: string | null = null;
    let baseContentHash: string | null = null;
    setNoteSaveState(noteId, noteSaveState("saving"));
    try {
      const note = await enqueueNoteMutation(noteId, async () => {
        const beforeSave = useAppStore.getState();
        if (!ownsNote() || beforeSave.fileContents[noteId] !== content || localNoteEdits.get(noteId) !== editOwner) return null;
        if (noteCreationRequests.has(noteId)) throw new Error('笔记尚未创建成功，请先重试创建；当前正文已保留。');
        const beforeSaveNote = editOwner ?? findFileById(beforeSave.treeData, noteId);
        baseUpdatedAt = beforeSaveNote?.updatedAt ?? null;
        baseContentHash = beforeSaveNote?.contentHash ?? null;
        return updateNote(noteId, {
          content,
          source: "auto_save",
          changeSummary: "自动保存正文",
          expectedUpdatedAt: baseUpdatedAt,
          expectedContentHash: baseContentHash,
        });
      });
      if (!note || !ownsNote() || note.id !== noteId) return;
      const current = useAppStore.getState();
      if (current.fileContents[noteId] !== content || localNoteEdits.get(noteId) !== editOwner) {
        const latestLocalContent = current.fileContents[note.id] ?? note.content;
        useAppStore.setState({
          treeData: updateNodeIndexStatus(reconcilePersistedNoteRecord(current.treeData, note, latestLocalContent), noteId, 'outdated'),
        });
        advanceEditBase(noteId, note);
        persistLocalCurrentState();
        return;
      }
      useAppStore.setState({
        fileContents: { ...current.fileContents, [note.id]: note.content },
        treeData: replaceNoteRecordInTree(current.treeData, note),
      });
      setNoteSaveState(noteId, noteSaveState("saved"));
      if (localNoteEdits.get(noteId) === editOwner) {
        if (ownerId) {
          clearLocalNoteContentIfMatches(ownerId, noteId, content);
          clearOwnOfflineFallback(ownerId, noteId);
        }
        localNoteEdits.delete(noteId);
      }
      persistLocalCurrentState();
    } catch (error) {
      if (!ownsNote() || useAppStore.getState().fileContents[noteId] !== content || localNoteEdits.get(noteId) !== editOwner) return;
      const current = useAppStore.getState();
      const message = error instanceof Error ? error.message : "保存失败";
      const isNetworkFailure =
        (typeof navigator !== "undefined" && !navigator.onLine) ||
        error instanceof TypeError ||
        /failed to fetch|networkerror|network request failed/i.test(message);
      if (isNetworkFailure && current.hydratedUserId) {
        try {
          if (!hasPendingLocalNoteContent(current.hydratedUserId, noteId, content)) {
            const queued = await queueOfflineNoteEdit({ userId: current.hydratedUserId, noteId, content, baseUpdatedAt, baseContentHash, tabId: noteJournalScope() });
            if (ownsNote()) ownOfflineFallbacks.set(noteId, queued);
          }
          if (!ownsNote() || useAppStore.getState().fileContents[noteId] !== content || localNoteEdits.get(noteId) !== editOwner) return;
          setNoteSaveState(noteId, noteSaveState("offline", "已离线保存在本机，联网后会自动同步。"));
          persistLocalCurrentState();
          return;
        } catch {}
      }
      if (error instanceof NoteVersionConflictError && current.hydratedUserId) {
        try {
          await preserveConflictCopy(current.hydratedUserId, noteId, content, { baseVersion: baseContentHash ?? baseUpdatedAt });
          return;
        } catch {
          if (ownsNote() && useAppStore.getState().fileContents[noteId] === content && localNoteEdits.get(noteId) === editOwner) {
            setNoteSaveState(noteId, noteSaveState("error", "另一处已保存更新。你的修改仍在当前页面，重试可以保存为副本。"));
          }
          return;
        }
      }
      if (ownsNote() && useAppStore.getState().fileContents[noteId] === content && localNoteEdits.get(noteId) === editOwner) setNoteSaveState(noteId, noteSaveState("error", message));
    }
  }

  function noteHasPendingWrites(state: AppState, noteId: string) {
    const status = state.noteSaveStates[noteId]?.status;
    return localNoteEdits.has(noteId) || noteCreationRequests.has(noteId) || noteMutationQueues.has(noteId) ||
      status === "unsaved" || status === "saving" || status === "offline" || status === "error";
  }

  async function readOpenedNote(noteId: string, background = false) {
    const opened = useAppStore.getState();
    const node = findFileById(opened.treeData, noteId);
    if (!node || (background && (noteOpenRequests.has(noteId) || noteHasPendingWrites(opened, noteId)))) return;
    const content = opened.fileContents[noteId];
    const epoch = workspaceEpoch;
    const request = {};
    noteOpenRequests.set(noteId, request);
    const ownsRequest = () => noteOpenRequests.get(noteId) === request &&
      workspaceEpoch === epoch && useAppStore.getState().hydratedUserId === opened.hydratedUserId;
    try {
      const note = await getNote(noteId);
      const current = useAppStore.getState();
      if (!ownsRequest() || note.id !== noteId || (background && current.selectedFileId !== noteId) ||
          findFileById(current.treeData, noteId) !== node || current.fileContents[noteId] !== content ||
          noteHasPendingWrites(current, noteId)) return;
      if (note.content === content && note.contentHash === node.contentHash &&
          note.updatedAt === node.updatedAt && note.indexStatus === node.indexStatus) return;
      if (partialCatalog?.userId === current.hydratedUserId) {
        // A body fetched on demand is clean. Only later edits should win a refresh.
        partialCatalog.baseline.fileContents[noteId] = note.content;
      }
      useAppStore.setState({
        fileContents: { ...current.fileContents, [noteId]: note.content },
        treeData: replaceNoteRecordInTree(current.treeData, note),
        ...(current.noteOpenError?.noteId === noteId ? { noteOpenError: null } : {}),
      });
      persistLocalCurrentState();
    } catch {
      if (!background && ownsRequest() && useAppStore.getState().selectedFileId === noteId) {
        useAppStore.setState({ noteOpenError: { noteId } });
      }
    } finally {
      if (noteOpenRequests.get(noteId) === request) noteOpenRequests.delete(noteId);
    }
  }

  async function contentFingerprint(value: string): Promise<string> {
    if (typeof crypto !== "undefined" && crypto.subtle) {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return `fallback-${(hash >>> 0).toString(16)}-${value.length}`;
  }

  async function preserveConflictCopy(userId: string, noteId: string, localContent: string,
                                      { recovered = false, baseVersion = null }: { recovered?: boolean; baseVersion?: string | null } = {}) {
    const epoch = workspaceEpoch;
    const localEdit = localNoteEdits.get(noteId);
    const ownsNote = () => {
      const state = useAppStore.getState();
      return state.hydratedUserId === userId && workspaceEpoch === epoch && Boolean(findFileById(state.treeData, noteId));
    };
    const isCurrentEdit = () => localNoteEdits.get(noteId) === localEdit &&
      useAppStore.getState().fileContents[noteId] === localContent;

    const remote = await getNote(noteId);
    if (!ownsNote() || remote.id !== noteId || (!recovered && !isCurrentEdit())) return false;
    let copy = null;
    if (remote.content !== localContent) {
      const fingerprint = await contentFingerprint(`${noteId}\n${baseVersion ?? remote.contentHash}\n${localContent}`);
      if (!ownsNote() || (!recovered && !isCurrentEdit())) return false;
      const suffix = "（同步冲突）";
      copy = await createNote({
        title: remote.title.slice(0, 255 - suffix.length) + suffix,
        categoryId: remote.categoryId,
        summary: "保留与已保存版本冲突的修改。",
        tags: Array.from(new Set([...(remote.tags ?? []), "同步冲突"])),
        content: localContent,
        idempotencyKey: `sync-conflict:${fingerprint}`,
      });
    }
    if (!ownsNote()) return false;
    const current = useAppStore.getState();
    let treeData = current.treeData;
    const fileContents = { ...current.fileContents };
    if (copy && !findFileById(treeData, copy.id)) {
      const node = buildTreeFromRecords([], [copy]).treeData[0];
      const parent = copy.categoryId && findNode(treeData, copy.categoryId);
      treeData = parent && parent.type === "folder" ? insertNode(treeData, parent.id, node) : [...treeData, node];
      fileContents[copy.id] = copy.content;
    }
    // A later edit or navigation during the request cannot be replaced by an
    // earlier save result. The copy, if created, remains in the workspace.
    const editStillCurrent = !recovered && isCurrentEdit();
    const canResolveHere = editStillCurrent || (!localNoteEdits.has(noteId) && fileContents[noteId] === remote.content);
    if (canResolveHere) {
      if (editStillCurrent) {
        clearLocalNoteContentIfMatches(userId, noteId, localContent);
        clearOwnOfflineFallback(userId, noteId);
      }
      localNoteEdits.delete(noteId);
      fileContents[noteId] = remote.content;
      treeData = replaceNoteRecordInTree(treeData, remote);
      const saved: NoteSaveState = noteSaveState("saved");
      if (copy) saved.conflict = { copyId: copy.id, remoteContent: remote.content, localContent };
      useAppStore.setState({
        treeData, fileContents,
        noteSaveStates: { ...current.noteSaveStates, [noteId]: saved },
        ...(current.selectedFileId === noteId ? { noteSaveState: saved } : {}),
      });
    } else if (treeData !== current.treeData) {
      useAppStore.setState({ treeData, fileContents });
    }
    persistLocalCurrentState();
    return true;
  }

  async function replayRecoveredNoteEdit(
    userId: string, noteId: string, content: string, baseUpdatedAt: string | null, baseContentHash: string | null,
  ): Promise<boolean> {
    return enqueueNoteMutation(noteId, async () => {
      const available = () => useAppStore.getState().hydratedUserId === userId && !localNoteEdits.has(noteId);
      const remote = await getNote(noteId);
      if (!available()) return false;
      if (remote.content === content) return true;
      const preserveCopy = () => preserveConflictCopy(userId, noteId, content, {
        recovered: true, baseVersion: baseContentHash ?? baseUpdatedAt,
      });
      if ((!baseContentHash && !baseUpdatedAt) || hasRemoteConflict(
        baseContentHash, remote.contentHash, baseUpdatedAt, remote.updatedAt, remote.content, content,
      )) return preserveCopy();
      try {
        await updateNote(noteId, {
          content,
          source: "auto_save",
          changeSummary: "离线队列恢复",
          expectedUpdatedAt: remote.updatedAt,
          expectedContentHash: remote.contentHash,
        });
        return true;
      } catch (error) {
        if (error instanceof NoteVersionConflictError && available()) return preserveCopy();
        throw error;
      }
    });
  }

  async function flushOfflineNoteQueue(userId: string) {
    let changed = false;
    const dbEdits = typeof indexedDB === "undefined" ? [] : await listOfflineNoteEdits(userId).catch(() => []);
    for (const edit of dbEdits) {
      if (useAppStore.getState().hydratedUserId !== userId || !navigator.onLine) return;
      const replay = async () => {
        if (localNoteEdits.has(edit.noteId)) return;
        const latest = await getOfflineNoteEdit(edit.key);
        if (latest && await replayRecoveredNoteEdit(userId, latest.noteId, latest.content, latest.baseUpdatedAt, latest.baseContentHash ?? null)) {
          await removeOfflineNoteEdit(latest);
          changed = true;
        }
      };
      try {
        if (edit.tabId && edit.tabId !== noteJournalScope()) await withInactiveNoteJournal(edit.tabId, replay);
        else await replay();
      } catch {}
    }
    for (const { noteId, scope } of listRecoverableNoteEdits(userId)) {
      if (useAppStore.getState().hydratedUserId !== userId || !navigator.onLine) return;
      try {
        await withInactiveNoteJournal(scope, async () => {
          if (localNoteEdits.has(noteId)) return;
          const edit = readRecoverableNoteEdit(userId, noteId, scope);
          if (edit && await replayRecoveredNoteEdit(userId, noteId, edit.content, edit.updatedAt, edit.contentHash)) {
            clearRecoveredNoteEdit(userId, noteId, scope, edit);
            changed = true;
          }
        });
      } catch {}
    }
    if (changed && useAppStore.getState().hydratedUserId === userId) {
      await loadStructuredWorkspace(userId, useAppStore.getState().selectedFileId);
    }
  }

  async function syncNoteContentBeforeAiEdit(noteId: string) {
    const hadScheduledSave = noteSaveTimers.has(noteId);
    clearScheduledNoteSave(noteId);
    await noteSavesInFlight.get(noteId)?.catch(() => null);

    const current = useAppStore.getState();
    const shouldPersist =
      hadScheduledSave ||
      ['unsaved', 'saving', 'offline', 'error'].includes((current.noteSaveStates[noteId] ?? current.noteSaveState).status);
    if (!shouldPersist) return;

    const content = current.fileContents[noteId];
    if (content === undefined) return;

    await persistNoteContent(noteId, content);
    const latest = useAppStore.getState();
    if (latest.hydratedUserId !== current.hydratedUserId || latest.fileContents[noteId] !== content ||
      (latest.noteSaveStates[noteId]?.status ?? latest.noteSaveState.status) !== 'saved') throw new Error('正文尚未同步完成，请重试后再应用 AI 修改。');
  }

  async function syncKnowledgeBeforeBackup() {
    const owner=useAppStore.getState().hydratedUserId;
    if(workspaceOperations.size)throw new Error('目录或笔记尚未同步，请同步完成后再导出。');
    const ids=new Set([...localNoteEdits.keys(),...noteSaveTimers.keys(),...noteSavesInFlight.keys()]);
    for(const id of ids)await syncNoteContentBeforeAiEdit(id);
    const state=useAppStore.getState();
    if(state.hydratedUserId!==owner)throw new Error('账号已变化，请重新导出。');
    if(Object.entries(state.noteSaveStates).some(([id,value])=>findFileById(state.treeData,id) && ['unsaved','saving','offline','error'].includes(value.status)))
      throw new Error('仍有正文未同步，请同步完成后再导出。');
  }

  let trashRequest = 0;

  async function loadTrash(cursor?: string) {
    const owner = useAppStore.getState().hydratedUserId;
    const request = ++trashRequest;
    if (!owner) return;
    let page;
    try {
      page = await notePage("trash", cursor, "current");
    } catch (error) {
      if (request !== trashRequest || owner !== get().hydratedUserId) return;
      if (!cursor || !(error instanceof NoteVersionConflictError)) throw error;
      cursor = undefined;
      page = await notePage("trash", undefined, "current");
    }
    if (request !== trashRequest || owner !== useAppStore.getState().hydratedUserId) return;
    useAppStore.setState(state => {
      const notes = new Map((cursor ? state.deletedNotes : []).map(n => [n.id, n]));
      for (const { id, title, deletedAt } of page.notes) {
        if (deletedAt) notes.set(id, { id, title, deletedAt });
      }
      return { deletedNotes: [...notes.values()] };
    });
    return page.nextCursor || undefined;
  }

  let unboundEdits = new Map<string, PendingNoteEdit>();
  function restorePendingEdits(userId: string, pending: Map<string, PendingNoteEdit>) {
    unboundEdits = unboundNoteEdits(userId);
    for (const [id, edit] of pending) {
      localNoteEdits.set(id, { ...edit, userId });
      unboundEdits.delete(id);
    }
  }

  // Only attach edits after the server has confirmed a live, owned note.
  // Keep its original save condition even if the remote body has since changed.
  function restoreCatalogEdits(userId: string, snapshot: KnowledgeBaseSnapshot) {
    for (const [id, edit] of unboundEdits) {
      if (!findFileById(snapshot.treeData, id)) continue;
      unboundEdits.delete(id);
      if (localNoteEdits.has(id)) continue;
      localNoteEdits.set(id, { ...edit, userId });
      snapshot.fileContents[id] = edit.content;
      snapshot.treeData = updateFileMetadata(updateFileContentInTree(snapshot.treeData, id, edit.content), id, {
        contentHash: edit.contentHash ?? undefined, updatedAt: edit.updatedAt ?? undefined,
      });
      if (!hasPendingLocalNoteContent(userId, id, edit.content)) {
        saveLocalNoteContent(userId, id, edit.content, edit);
      }
      setNoteSaveState(id, noteSaveState("offline", "未同步的正文已恢复，联网后会自动提交。"));
    }
  }

  async function loadStructuredWorkspace(userId: string, preferredSelectedFileId?: string | null) {
    const request = {};
    workspaceLoadRequest = request;
    const creatingAtStart = new Set(noteCreationRequests.keys());
    let started = snapshotFromState(useAppStore.getState());
    const ownsRequest = () => workspaceLoadRequest === request && useAppStore.getState().hydratedUserId === userId;
    useAppStore.getState().setWorkspaceLoading(true);
    useAppStore.getState().setWorkspaceError(null);

    try {
      let { categories, notes } = await loadCatalog(ownsRequest, (folders, first) => {
        // Existing cached workspaces are already interactive. Preserve them until
        // the entire replacement is verified, including on a 409 retry.
        if (!ownsRequest() || started.treeData.length || get().treeData.length || !first.length) return;
        const initial = buildTreeFromRecords(folders, first);
        initial.selectedFileId = preferredSelectedFileId && findFileById(initial.treeData, preferredSelectedFileId)
          ? preferredSelectedFileId : null;
        started = { ...initial, fileContents: { ...initial.fileContents } };
        partialCatalog = { userId, baseline: started };
        restoreCatalogEdits(userId, initial);
        get().replaceSnapshot(initial);
        if (initial.selectedFileId) void readOpenedNote(initial.selectedFileId);
      });
      if (!ownsRequest()) return;

      if (categories.length === 0 && notes.length === 0) {
        const legacySnapshot = await loadKnowledgeBase(userId);
        if (!ownsRequest()) return;
        if (legacySnapshot && legacySnapshot.treeData.length > 0) {
          if (isBundledDemoSnapshot(legacySnapshot)) {
            await clearKnowledgeBase().catch(() => {});
          } else {
            await migrateKnowledgeBase();
            ({ categories, notes } = await loadCatalog(ownsRequest));
            if (!ownsRequest()) return;
          }
        }
      }

      if (!ownsRequest()) return;
      partialCatalog = null;
      if (categories.length > 0 || notes.length > 0) {
        const current = snapshotFromState(useAppStore.getState());
        const snapshot = mergeWorkspaceRefresh(buildTreeFromRecords(categories, notes), started, current, userId, creatingAtStart);
        restoreCatalogEdits(userId, snapshot);
        snapshot.selectedFileId = resolveSelectedFileId(
          snapshot.treeData,
          current.selectedFileId !== started.selectedFileId ? current.selectedFileId : preferredSelectedFileId ?? current.selectedFileId
        );
        useAppStore.getState().replaceSnapshot(snapshot);
        if (snapshot.selectedFileId && snapshot.fileContents[snapshot.selectedFileId] === undefined) {
          void readOpenedNote(snapshot.selectedFileId);
        }
        await clearKnowledgeBase().catch(() => {});
      } else {
        const current = snapshotFromState(useAppStore.getState());
        const emptySnapshot = mergeWorkspaceRefresh({
          treeData: [],
          fileContents: {},
          selectedFileId: null,
        }, started, current, userId, creatingAtStart);
        emptySnapshot.selectedFileId = resolveSelectedFileId(emptySnapshot.treeData, current.selectedFileId);
        useAppStore.getState().replaceSnapshot(emptySnapshot);
      }

      if (ownsRequest()) useAppStore.getState().setServerSyncReady(true);
    } catch (error) {
      if (!ownsRequest()) return;
      const message = error instanceof Error ? error.message : "结构化笔记加载失败";
      const isOffline =
        (typeof navigator !== "undefined" && !navigator.onLine) ||
        error instanceof TypeError ||
        /failed to fetch|networkerror|network request failed/i.test(message);
      useAppStore
        .getState()
        .setWorkspaceError(
          isOffline
            ? "当前处于离线状态，正在使用本机缓存；联网后可重新同步。"
            : message
        );
    } finally {
      if (ownsRequest()) useAppStore.getState().setWorkspaceLoading(false);
    }
  }

  function reset() {
      workspaceEpoch += 1;
      clearScheduledNoteSave();
      noteSavesInFlight.clear();
      workspaceOperations.clear();
      workspaceLoadRequest = null;
      partialCatalog = null;
      noteCreationRequests.clear();
      noteOpenRequests.clear();
      localNoteEdits.clear();
      unboundEdits.clear();
      ownOfflineFallbacks.clear();
      trashRequest++;
      localStateCheckpoint = null;
      for (const timer of indexJobPollTimers.values()) window.clearTimeout(timer);
      indexJobPollTimers.clear();
      noteMutationQueues.clear();
  }
  const actions: Pick<InternalAppState,
    "retryNoteSave" | "retryWorkspaceOperation" | "replaceSnapshot" | "setServerSyncReady" | "setWorkspaceLoading" | "setWorkspaceError" | "reloadWorkspace" | "setSelectedFileId" | "toggleFolder" | "updateFileContent" | "addNode" | "updateNodeName" | "deleteNode" | "restoreDeletedNote" | "reindexNote" | "restoreNoteVersion" | "moveNode" | "toggleNodePinned" | "toggleNodeFavorite" | "setNoteTags"> = {
    retryNoteSave: (noteId) => {
      const creation = workspaceOperations.get(`create:${noteId}`);
      if (noteCreationRequests.has(noteId) && creation) { void creation.run(); return; }
      if (noteSavesInFlight.has(noteId)) return;
      const content = get().fileContents[noteId];
      if (content === undefined || !findFileById(get().treeData, noteId)) return;
      clearScheduledNoteSave(noteId); startPersistNoteContent(noteId, content);
    },
    retryWorkspaceOperation: (id) => { void workspaceOperations.get(id)?.run(); },
    replaceSnapshot: (snapshot) => {
      set((state) => ({
        selectedFileId: snapshot.selectedFileId,
        ...(state.selectedFileId !== snapshot.selectedFileId ? {
          noteSaveState: state.noteSaveStates[snapshot.selectedFileId ?? ""] ?? noteSaveState("idle"),
        } : {}),
        noteOpenError: null,
        fileContents: snapshot.fileContents,
        treeData: snapshot.treeData,
        expandedFolderIds:
          state.expandedFolderIds.size > 0
            ? state.expandedFolderIds
            : new Set(collectFolderIds(snapshot.treeData)),
      }));
      persistLocalCurrentState();
    },

    setServerSyncReady: (ready) => set({ serverSyncReady: ready }),
    setWorkspaceLoading: (loading) => set({ workspaceLoading: loading }),
    setWorkspaceError: (message) => set({ workspaceError: message }),

    reloadWorkspace: (preferredSelectedFileId, successMessage) => {
      const userId = get().hydratedUserId;
      if (!userId) return;
      void loadStructuredWorkspace(userId, preferredSelectedFileId ?? null).then(() => {
        if (!successMessage) return;
        const current = get();
        if (current.hydratedUserId === userId && !current.workspaceError && current.selectedFileId &&
          (!preferredSelectedFileId || current.selectedFileId === preferredSelectedFileId) && !localNoteEdits.has(current.selectedFileId)) {
          setNoteSaveState(current.selectedFileId, noteSaveState("saved", successMessage));
        }
      });
    },

    setSelectedFileId: (id) => {
      set((state) => {
        const keepBackgroundDraft =
          state.pendingCheckpoint?.checkpointType === "draft_workspace" &&
          Boolean(state.activeDraftContext);
        return {
          selectedFileId: id,
          noteOpenError: null,
          treeData: id
            ? updateFileMetadata(state.treeData, id, { lastOpenedAt: new Date().toISOString() })
            : state.treeData,
          centerMode: "note",
          draftSeed: keepBackgroundDraft ? state.draftSeed : "",
          draftCommand: null,
          activeDraftContext: keepBackgroundDraft ? state.activeDraftContext : null,
          activeEditPreview: null,
          pendingCheckpoint: keepBackgroundDraft ? state.pendingCheckpoint : null,
          agentTask: keepBackgroundDraft
            ? state.agentTask
            : taskWithCheckpoint(state.agentTask, null),
          pendingSourceFocus: null,
          pendingEditorSelection: null,
          noteSaveState: id ? state.noteSaveStates[id] ?? noteSaveState("idle") : noteSaveState("idle"),
        };
      });
      persistLocalCurrentState();
      if (!id) return;
      void readOpenedNote(id);
    },

    toggleFolder: (id) =>
      set((state) => {
        const next = new Set(state.expandedFolderIds);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return { expandedFolderIds: next };
      }),

    updateFileContent: (id, content) => {
      const unsaved = noteSaveState("unsaved");
      const base = localNoteEdits.get(id) ?? findFileById(get().treeData, id);
      set((state) => ({
        fileContents: { ...state.fileContents, [id]: content },
        treeData: updateFileContentInTree(state.treeData, id, content),
        noteSaveStates: { ...state.noteSaveStates, [id]: unsaved },
        ...(state.selectedFileId === id ? { noteSaveState: unsaved } : {}),
      }));
      const userId = get().hydratedUserId;
      const version = { updatedAt: base?.updatedAt ?? null, contentHash: base?.contentHash ?? null };
      localNoteEdits.set(id, { userId, content, ...version });
      if (userId && saveLocalNoteContent(userId, id, content, version)) {
        localStateCheckpoint = { userId, snapshot: snapshotFromState(get()) };
      }
      scheduleNoteSave(id, content);
    },

    addNode: (parentId, node) => {
      const ownerId = get().hydratedUserId;
      set((state) => {
        const now = new Date().toISOString();
        const nextNode = node.type === "file"
          ? {
              ...node,
              createdAt: node.createdAt ?? now,
              updatedAt: node.updatedAt ?? now,
              indexStatus: node.indexStatus ?? "pending",
            }
          : node;
        const nextExpanded = parentId
          ? new Set(state.expandedFolderIds).add(parentId)
          : state.expandedFolderIds;
        const nextTreeData = parentId
          ? insertNode(state.treeData, parentId, nextNode)
          : [...state.treeData, nextNode];
        const nextFileContents =
          node.type === "file"
            ? { ...state.fileContents, [node.id]: node.content ?? "" }
            : state.fileContents;
        return {
          treeData: nextTreeData,
          fileContents: nextFileContents,
          expandedFolderIds: nextExpanded,
        };
      });
      if (node.type === "folder") {
        persistLocalCurrentState();
        runWorkspaceOperation(`create:${node.id}`, node.id, '创建文件夹', async (active, retrying) => {
          const latest = findNode(get().treeData, node.id);
          if (!latest) return null;
          const payload = { id: node.id, name: latest.name, parentId: findParentFolderId(get().treeData, node.id) };
          // A lost response may have committed the initial POST. Retry the same
          // identity, never create another folder or repeat an unsafe duplicate POST.
          if (retrying) {
            const existing = (await listCategories()).find(category => category.id === node.id);
            if (!active()) return null;
            if (existing) return updateCategory(node.id, payload);
          }
          return createCategory(payload);
        });
        return;
      }

      // Replaying a lost POST must not silently turn later input into a second creation.
      const initial = {
        id: node.id, title: titleFromNodeName(node.name), categoryId: parentId,
        content: node.content ?? "", idempotencyKey: `create:${ownerId}:${node.id}`,
        summary: node.summary ?? null, isPinned: Boolean(node.pinned),
        isFavorite: Boolean(node.favorite), tags: [...(node.tags ?? [])],
      };
      if (ownerId && !savePendingCreation(ownerId, initial)) {
        set({workspaceError: "无法在本机保存创建请求，请在同步完成前保持页面打开。"});
      }
      startNoteCreation(initial);
      persistLocalCurrentState();
    },

    updateNodeName: (id, name) => {
      const currentTree = get().treeData;
      const node = findNode(currentTree, id);
      const parentId = findParentFolderId(currentTree, id);
      set((state) => ({ treeData: renameNode(state.treeData, id, name) }));
      persistLocalCurrentState();
      if (!node) return;

      if (node.type === "folder") {
        runWorkspaceOperation(`rename:${id}`, id, '重命名文件夹', () => updateCategory(id, {
          id,
          name,
          parentId,
        }));
        return;
      }

      runWorkspaceOperation(`rename:${id}`, id, '重命名笔记', (active) => enqueueNoteMutation(id, () =>
        active() ? updateNote(id, {
          title: titleFromNodeName(name),
          source: "manual_edit",
          changeSummary: "重命名笔记",
        }) : Promise.resolve(null)
      ), (note) => {
        if (!note || note.id !== id) return;
        set(state => ({ treeData: renameNode(state.treeData, id, noteName(note.title)) }));
      });
    },

    deleteNode: (id) => {
      const nodeToDelete = findNode(get().treeData, id);
      if (!nodeToDelete) return;
      set((state) => {
        const nextTree = removeNode(state.treeData, id);
        const deletedFileIds = new Set(collectFileIds(nodeToDelete));
        const nextContents = { ...state.fileContents };
        const nextSaveStates = { ...state.noteSaveStates };
        deletedFileIds.forEach((fileId) => {
          delete nextContents[fileId];
          delete nextSaveStates[fileId];
          localNoteEdits.delete(fileId);
          noteOpenRequests.delete(fileId);
          if (state.hydratedUserId) clearPendingCreation(state.hydratedUserId, fileId);
          noteCreationRequests.delete(fileId);
          clearScheduledNoteSave(fileId);
        });

        return {
          treeData: nextTree,
          fileContents: nextContents,
          noteSaveStates: nextSaveStates,
          noteSaveState: nextSaveStates[state.selectedFileId && !deletedFileIds.has(state.selectedFileId) ? state.selectedFileId : resolveSelectedFileId(nextTree, null) ?? ''] ?? noteSaveState('idle'),
          deletedNotes:
            nodeToDelete.type === "file"
              ? [
                  {
                    id: nodeToDelete.id,
                    title: titleFromNodeName(nodeToDelete.name),
                    deletedAt: new Date().toISOString(),
                  },
                  ...state.deletedNotes.filter((note) => note.id !== nodeToDelete.id),
                ]
              : state.deletedNotes,
          selectedFileId:
            state.selectedFileId && deletedFileIds.has(state.selectedFileId)
              ? resolveSelectedFileId(nextTree, null)
              : state.selectedFileId,
        };
      });
      persistLocalCurrentState();

      const removedIds = new Set<string>();
      const collect = (node: FileNode) => { removedIds.add(node.id); node.children?.forEach(collect); }; collect(nodeToDelete);
      for (const [key, task] of workspaceOperations) if (removedIds.has(task.nodeId)) workspaceOperations.delete(key);
      set(state => ({ workspaceIssues: state.workspaceIssues.filter(issue => workspaceOperations.has(issue.id)) }));
      runWorkspaceOperation(`delete:${id}`, id, nodeToDelete.type === 'folder' ? '删除文件夹' : '删除笔记', () => nodeToDelete.type === "folder" ? deleteCategory(id) : deleteNote(id), undefined, removedIds);
    },

    restoreDeletedNote: (id) => {
      const userId = get().hydratedUserId;
      if (!userId) return;
      void restoreNote(id)
        .then(() => {
          if (get().hydratedUserId !== userId) return;
          set(state => ({ deletedNotes: state.deletedNotes.filter(n => n.id !== id) }));
          return loadStructuredWorkspace(userId, id);
        })
        .catch((error) => {
          set({ workspaceError: error instanceof Error ? error.message : "恢复笔记失败" });
        });
    },

    reindexNote: (id) => {
      const previousPollTimer = indexJobPollTimers.get(id);
      if (previousPollTimer) {
        window.clearTimeout(previousPollTimer);
        indexJobPollTimers.delete(id);
      }
      set((state) => ({ treeData: updateNodeIndexStatus(state.treeData, id, "indexing") }));
      const epoch = workspaceEpoch;
      const active = () => epoch === workspaceEpoch && Boolean(findFileById(get().treeData, id));
      void reindexNoteRequest(id)
        .then(({ job }) => {
          if (!active()) return;
          let attempts = 0;
          const pollJob = () => {
            void listIndexJobs(id)
              .then((jobs) => {
                if (!active()) return;
                const currentJob = jobs.find((candidate) => candidate.id === job.id) ?? jobs[0];
                if (!currentJob) return;
                if (currentJob.status === "success") {
                  indexJobPollTimers.delete(id);
                  if (!localNoteEdits.has(id)) set((state) => ({ treeData: updateNodeIndexStatus(state.treeData, id, "indexed") }));
                  persistLocalCurrentState();
                  return;
                }
                if (currentJob.status === "failed") {
                  indexJobPollTimers.delete(id);
                  set((state) => ({
                    treeData: updateNodeIndexStatus(state.treeData, id, "failed"),
                    workspaceError: currentJob.errorMessage || "重新索引失败",
                  }));
                  return;
                }
                attempts += 1;
                if (attempts < 45) {
                  indexJobPollTimers.set(id, window.setTimeout(pollJob, 1000));
                }
              })
              .catch(() => {
                if (!active()) return;
                attempts += 1;
                if (attempts < 45) {
                  indexJobPollTimers.set(id, window.setTimeout(pollJob, 1000));
                }
              });
          };
          pollJob();
        })
        .catch((error) => {
          if (!active()) return;
          set((state) => ({
            treeData: updateNodeIndexStatus(state.treeData, id, "failed"),
            workspaceError: error instanceof Error ? error.message : "重新索引失败",
          }));
        });
    },

    restoreNoteVersion: async (noteId, versionId) => {
      const { hydratedUserId, fileContents } = get();
      const epoch = workspaceEpoch;
      const content = fileContents[noteId];
      const current = () => epoch === workspaceEpoch && hydratedUserId === get().hydratedUserId &&
        content !== undefined && get().fileContents[noteId] === content && Boolean(findFileById(get().treeData, noteId));
      const edit = localNoteEdits.get(noteId);
      const priorConflict = get().noteSaveStates[noteId]?.conflict;
      const interrupted = "正文已变化或尚未同步，请检查当前内容后再恢复。";
      if (!current()) throw new Error(interrupted);
      clearScheduledNoteSave(noteId);
      await noteSavesInFlight.get(noteId);
      if (!current()) throw new Error(interrupted);
      if (edit && localNoteEdits.get(noteId) === edit) {
        await persistNoteContent(noteId, content);
      }
      await enqueueNoteMutation(noteId, async () => {
        const base = findFileById(get().treeData, noteId)?.contentHash;
        if (!current() || !base || localNoteEdits.has(noteId) || noteCreationRequests.has(noteId) ||
            get().noteSaveStates[noteId]?.conflict !== priorConflict) throw new Error(interrupted);
        const note = await restoreNoteVersionRequest(noteId, versionId, base);
        // Typing while the request was in flight still refers to the pre-restore
        // text. Keep it on that base so normal conflict handling preserves both.
        if (!current() || note.id !== noteId || localNoteEdits.has(noteId)) return;
        set(state => ({
          fileContents: { ...state.fileContents, [noteId]: note.content },
          treeData: replaceNoteRecordInTree(state.treeData, note),
        }));
        setNoteSaveState(noteId, noteSaveState("saved"));
        persistLocalCurrentState();
      });
    },

    moveNode: (id, parentId) => {
      const node = findNode(get().treeData, id);
      set((state) => ({
        treeData: moveNodeToParent(state.treeData, id, parentId),
        expandedFolderIds: parentId
          ? new Set(state.expandedFolderIds).add(parentId)
          : state.expandedFolderIds,
      }));
      persistLocalCurrentState();
      if (!node) return;

      if (node.type === "folder") {
        runWorkspaceOperation(`move:${id}`, id, '移动文件夹', () => updateCategory(id, {
          id,
          name: node.name,
          parentId,
        }));
        return;
      }

      runWorkspaceOperation(`move:${id}`, id, '移动笔记', active => enqueueNoteMutation(id, () => active() ? updateNote(id, {
        categoryId: parentId,
        source: "manual_edit",
        changeSummary: "移动笔记",
      }) : Promise.resolve(null)));
    },

    toggleNodePinned: (id) => {
      const node = findNode(get().treeData, id);
      if (!node) return;
      set((state) => ({ treeData: togglePinned(state.treeData, id) }));
      persistLocalCurrentState();
      if (node.type !== "file") return;
      const changeSummary = node.pinned ? "取消置顶" : "置顶笔记";
      runWorkspaceOperation(`pin:${id}`, id, changeSummary, (active) => enqueueNoteMutation(id, () =>
        active() ? updateNote(id, { isPinned: !node.pinned, source: "manual_edit", changeSummary }) : Promise.resolve(null)
      ));
    },

    toggleNodeFavorite: (id) => {
      const node = findNode(get().treeData, id);
      if (!node || node.type !== "file") return;
      const nextFavorite = !node.favorite;
      set((state) => ({
        treeData: updateFileMetadata(state.treeData, id, { favorite: nextFavorite }),
      }));
      persistLocalCurrentState();
      const changeSummary = nextFavorite ? "收藏笔记" : "取消收藏";
      runWorkspaceOperation(`favorite:${id}`, id, changeSummary, (active) => enqueueNoteMutation(id, async () => {
        if (!active()) return null;
        try {
          return await updateNote(id, { isFavorite: nextFavorite, source: "manual_edit", changeSummary });
        } catch (error) {
          if (active()) {
            set((state) => ({ treeData: updateFileMetadata(state.treeData, id, { favorite: !nextFavorite }) }));
            persistLocalCurrentState();
          }
          throw error;
        }
      }), (note) => {
        if (note) {
          set((state) => ({
            treeData: updateFileMetadata(state.treeData, id, {
              favorite: note.isFavorite,
            }),
          }));
        }
      });
    },

    setNoteTags: (id, tags) => {
      const node = findNode(get().treeData, id);
      if (!node || node.type !== "file") return;
      const previousTags = node.tags ?? [];
      const normalized = Array.from(
        new Set(tags.map((tag) => tag.trim().replace(/^#/, "")).filter(Boolean))
      )
        .map((tag) => tag.slice(0, 24))
        .slice(0, 12);
      set((state) => ({
        treeData: updateFileMetadata(state.treeData, id, { tags: normalized }),
      }));
      persistLocalCurrentState();
      runWorkspaceOperation(`tags:${id}`, id, '更新标签', active => enqueueNoteMutation(id, async () => {
        if (!active()) return null;
        try {
          return await updateNote(id, { tags: normalized, source: "manual_edit", changeSummary: "更新标签" });
        } catch (error) {
          if (active()) set(state => ({ treeData: updateFileMetadata(state.treeData, id, { tags: previousTags }) }));
          throw error;
        }
      }), note => {
        if (note?.id === id) set(state => ({ treeData: updateFileMetadata(state.treeData, id, { tags: note.tags }) }));
      });
    },
  };
  return { actions, startNoteCreation, retryPendingCreations, restorePendingEdits, noteSavesInFlight, noteOpenRequests, localNoteEdits, noteSaveState, get localStateCheckpoint() { return localStateCheckpoint; }, persistLocalCurrentState, clearScheduledNoteSave, readOpenedNote, flushOfflineNoteQueue, syncNoteContentBeforeAiEdit, syncKnowledgeBeforeBackup, loadTrash, loadStructuredWorkspace, reset };
}
export type NoteSync = ReturnType<typeof createNoteSync>;
