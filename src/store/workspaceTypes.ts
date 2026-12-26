import type { ChatMessage, ChatSource, ChatSessionSummary, FileNode, NoteSaveConflict, SelectionSurroundings } from "../types";
import { type DraftOutcome, type DraftWritingStage } from "../utils/aiWritingFlow";
import type { DraftBrief } from "../utils/draftBrief";
import type { ChatPageState } from "../services/aiStream";
import { type KnowledgeBaseSnapshot } from "../services/knowledgeBase";
import { type EditTargetType, type NoteEditPreviewRecord } from "../services/edits";
import { type EditPreviewDraft } from "./editPreviewDrafts";
import { type AgentCheckpointRecord, type AgentTaskSnapshot } from "../services/agent";

export type NoteSaveStatus = "idle" | "unsaved" | "saving" | "saved" | "offline" | "error";
export type CenterMode = "note" | "draft" | "edit";
export type ChatMode = "chat" | "ask_notes";

export interface DraftCommand {
  memoryEnabled: boolean;
  id: string;
  action: "generate_outline" | "regenerate_outline" | "revise_body" | "generate_all" | "stop" | "cancel";
  draftId?: string;
  expectedUpdatedAt?: string;
  seed: string;
  feedback: string;
  brief?: DraftBrief;
  messageId?: string;
}

export interface ChatSelectionContext {
  id: string;
  text: string;
  noteId: string | null;
  noteTitle: string;
  surroundings?: SelectionSurroundings;
  createdAt: string;
}

export interface ActiveDraftContext {
  id: string;
  title: string;
  topic: string;
  stage: DraftWritingStage;
  busy: boolean;
  statusText: string;
  errorText: string;
  completedSections: number;
  totalSections: number;
  hasBody?: boolean;
}

export interface NoteSaveState {
  status: NoteSaveStatus;
  message?: string;
  updatedAt?: string;
  conflict?: NoteSaveConflict;
}

export interface WorkspaceIssue { id: string; label: string; message: string; busy: boolean }

export interface DeletedNoteItem {
  id: string;
  title: string;
  deletedAt: string | null;
}

export interface EditorSelectionRequest {
  id: string;
  noteId: string;
  markdown: string;
  mode: "select" | "caret-start";
}

export interface AppState {
  centerMode: CenterMode;
  draftSeed: string;
  draftCommand: DraftCommand | null;
  activeDraftContext: ActiveDraftContext | null;
  chatSelection: ChatSelectionContext | null;
  activeEditPreview: NoteEditPreviewRecord | null;
  editPreviewError: string;
  editPreviewDrafts: Record<string, EditPreviewDraft>;
  updateEditPreviewDraft: (content: string) => void;
  flushEditPreviewDraft: (previewId?: string) => Promise<void>;
  flushAllEditPreviewDrafts: () => Promise<void>;
  pendingCheckpoint: AgentCheckpointRecord | null;
  pendingSourceFocus: ChatSource | null;
  pendingEditorSelection: EditorSelectionRequest | null;
  activeEditorSectionId: string | null;
  startDraft: (seed?: string) => void;
  openPendingDraft: () => void;
  dismissDraftWorkspace: () => void;
  openPendingEditPreview: () => void;
  setActiveDraftContext: (context: ActiveDraftContext | null) => void;
  requestDraftCommand: (action: DraftCommand["action"], feedback?: string) => void;
  editDraftBrief: (messageId: string, patch: { title?: string; requirements?: string; generatedBrief?: DraftBrief; requestPending?: boolean }) => void;
  generateDraftBrief: (messageId: string) => void;
  consumeDraftCommand: (id: string) => void;
  addSelectionToChat: (selection: { text: string; noteId?: string | null; noteTitle?: string; surroundings?: SelectionSurroundings }) => void;
  clearChatSelection: () => void;
  closeDraft: (outcome?: DraftOutcome) => void;
  createEditPreviewRequest: (
    instruction: string,
    selectedText?: string,
    targetType?: EditTargetType | null,
    sectionId?: string | null
  ) => void;
  reviseEditPreviewRequest: (instruction: string) => Promise<boolean>;
  restoreEditPreviewRevisionRequest: (revisionId: string) => Promise<void>;
  applyEditPreviewRequest: (chatAction?: {
    editId: string;
    noteId?: string;
    assistantMessageId: string;
  }) => Promise<void>;
  cancelEditPreviewRequest: (chatAction?: { editId: string; assistantMessageId: string }) => Promise<void>;
  closeEditPreview: () => void;
  focusChatSource: (source: ChatSource) => void;
  clearPendingSourceFocus: () => void;
  clearPendingEditorSelection: () => void;
  setActiveEditorSectionId: (sectionId: string | null) => void;
  saveMemoryFromText: (text: string) => void;
  listMemoryRequest: (text?: string) => void;
  selectedFileId: string | null;
  noteOpenError: { noteId: string } | null;
  setSelectedFileId: (id: string | null) => void;
  expandedFolderIds: Set<string>;
  toggleFolder: (id: string) => void;
  fileContents: Record<string, string>;
  updateFileContent: (id: string, content: string) => void;
  noteSaveState: NoteSaveState;
  noteSaveStates: Record<string, NoteSaveState>;
  retryNoteSave: (noteId: string) => void;
  deletedNotes: DeletedNoteItem[];
  restoreDeletedNote: (id: string) => void;
  reindexNote: (id: string) => void;
  restoreNoteVersion: (noteId: string, versionId: string) => Promise<void>;
  workspaceLoading: boolean;
  workspaceError: string | null;
  workspaceIssues: WorkspaceIssue[];
  retryWorkspaceOperation: (id: string) => void;
  reloadWorkspace: (preferredSelectedFileId?: string | null, successMessage?: string) => void;
  agentSessionId: string | null;
  agentTask: AgentTaskSnapshot | null;
  agentRunHistory: AgentTaskSnapshot[];
  agentTaskDetailOpen: boolean;
  refreshAgentTask: (sessionId?: string | null) => void;
  refreshAgentRunHistory: (sessionId?: string | null) => void;
  setAgentTaskDetailOpen: (open: boolean) => void;
  retryAgentTask: () => void;
  chatMessages: ChatMessage[];
  chatLoading: boolean;
  chatSessions: ChatSessionSummary[];
  chatSessionsLoading: boolean;
  refreshChatSessions: () => Promise<void>;
  newChatSession: () => Promise<void>;
  switchChatSession: (sessionId: string) => Promise<void>;
  renameChatSession: (sessionId: string, title: string) => Promise<void>;
  deleteChatSession: (sessionId: string, confirmation?: string) => Promise<void>;
  sendMessage: (text: string, pageState?: Partial<ChatPageState>, options?: { mode?: ChatMode; retryMessageId?: string; memoryEnabled?: boolean }) => void;
  retryChatReply: (messageId: string) => void;
  stopGeneration: () => void;
  treeData: FileNode[];
  addNode: (parentId: string | null, node: FileNode) => void;
  updateNodeName: (id: string, name: string) => void;
  deleteNode: (id: string) => void;
  moveNode: (id: string, parentId: string | null) => void;
  toggleNodePinned: (id: string) => void;
  toggleNodeFavorite: (id: string) => void;
  setNoteTags: (id: string, tags: string[]) => void;
}

export interface InternalAppState extends AppState {
  hydratedUserId: string | null;
  serverSyncReady: boolean;
  hydrate: (userId: string) => void;
  replaceSnapshot: (snapshot: KnowledgeBaseSnapshot) => void;
  setServerSyncReady: (ready: boolean) => void;
  setWorkspaceLoading: (loading: boolean) => void;
  setWorkspaceError: (message: string | null) => void;
}

export type WorkspaceStore = Pick<import("zustand").StoreApi<InternalAppState>, "getState" | "setState">;
