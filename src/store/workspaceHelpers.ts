import type { ChatMessage } from "../types";
import { listMemories } from "../services/memories";
import { type AgentCheckpointRecord, type AgentTaskSnapshot } from "../services/agent";

let chatMsgCounter = 0;
export function newChatMessageMetadata(): Pick<ChatMessage, "id" | "createdAt"> {
  return { id: `msg-${++chatMsgCounter}`, createdAt: new Date().toISOString() };
}

const noteReplyContextModes = new Set(["selection", "note_excerpt", "editor_transient", "rag_v2_note", "rag_v2_library"]);

export function isNoteSourcedReply(message: ChatMessage): boolean {
  return message.role === "assistant" && (
    Boolean(message.sources?.length) || noteReplyContextModes.has(message.contextMode ?? "")
  );
}

let nodeCounter = 0;
export function taskWithCheckpoint(
  task: AgentTaskSnapshot | null,
  checkpoint: AgentCheckpointRecord | null
): AgentTaskSnapshot | null {
  if (!task) return task;
  return {
    ...task,
    checkpoint,
    run: {
      ...task.run,
      status: checkpoint ? "waiting_user_confirm" : task.run.rawStatus || task.run.status,
    },
  };
}

export function checkpointFromPayload(value: unknown): AgentCheckpointRecord | null {
  if (!value || typeof value !== "object") return null;
  const checkpoint = value as Partial<AgentCheckpointRecord>;
  if (
    typeof checkpoint.id === "string" &&
    typeof checkpoint.runId === "string" &&
    typeof checkpoint.sessionId === "string" &&
    typeof checkpoint.checkpointType === "string"
  ) {
    return {
      id: checkpoint.id,
      runId: checkpoint.runId,
      sessionId: checkpoint.sessionId,
      intent: checkpoint.intent ?? "",
      status: checkpoint.status ?? "waiting_user_confirm",
      checkpointType: checkpoint.checkpointType,
      payload: checkpoint.payload ?? {},
      createdAt: checkpoint.createdAt ?? null,
      updatedAt: checkpoint.updatedAt ?? null,
      resolvedAt: checkpoint.resolvedAt ?? null,
    };
  }
  return null;
}

export function editPreviewIdFromCheckpoint(checkpoint: AgentCheckpointRecord | null): string | null {
  if (checkpoint?.checkpointType !== "edit_preview") return null;
  const payload = checkpoint.payload ?? {};
  return typeof payload.editPreviewId === "string" ? payload.editPreviewId : null;
}

export function taskWithRunStatus(
  task: AgentTaskSnapshot | null,
  runId: string,
  status: string
): AgentTaskSnapshot | null {
  if (!task || task.run.id !== runId) return task;
  return {
    ...task,
    run: {
      ...task.run,
      status,
      rawStatus: status,
      finishedAt: status === "running" ? task.run.finishedAt : new Date().toISOString(),
    },
  };
}

export function generateId(): string {
  return `node-${++nodeCounter}-${Date.now()}`;
}

export function memoryTypeLabel(type: string): string {
  const labels: Record<string, string> = {
    episode: "历史事件",
    identity: "身份称呼",
    personal_info: "个人信息",
    interest: "兴趣爱好",
    preference: "偏好",
    goal: "目标",
    writing_style: "写作风格",
    project: "项目背景",
    skill: "技能方向",
    constraint: "限制",
    workflow: "工作流",
  };
  return labels[type] ?? "记忆";
}

export function memoryLayerLabel(layer: string): string {
  const labels: Record<string, string> = {
    semantic: "用户画像",
    episodic: "历史经历",
    working: "任务状态",
    short_term: "短期上下文",
    instant: "当前上下文",
  };
  return labels[layer] ?? "记忆层";
}

export function formatMemoryList(memories: Awaited<ReturnType<typeof listMemories>>): string {
  const active = memories.filter((memory) => memory.status === "active");
  if (active.length === 0) {
    return "现在还没有保存任何记忆。";
  }

  const groups = new Map<string, typeof active>();
  active.forEach((memory) => {
    const label = `${memoryLayerLabel(memory.layer)} · ${memoryTypeLabel(memory.memoryType)}`;
    groups.set(label, [...(groups.get(label) ?? []), memory]);
  });

  return Array.from(groups.entries())
    .map(([label, items]) => {
      const lines = items
        .map((memory, index) => `${index + 1}. ${memory.content}`)
        .join("\n");
      return `**${label}**\n${lines}`;
    })
    .join("\n\n");
}
