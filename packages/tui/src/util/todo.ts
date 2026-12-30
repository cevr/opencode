import type {
  SessionMessageAssistantTool,
  SessionMessageInfo,
  SessionMessageToolStateCompleted,
} from "@opencode/client"
import { isRecord } from "./record"

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled"

export type Todo = {
  content: string
  status: TodoStatus
}

const statuses = new Set<unknown>(["pending", "in_progress", "completed", "cancelled"])

export function parseTodos(value: unknown): Todo[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!isRecord(item) || typeof item.content !== "string" || !item.content) return []
    return [{ content: item.content, status: statuses.has(item.status) ? (item.status as TodoStatus) : "pending" }]
  })
}

export function todoMarker(status: TodoStatus, ascii = false) {
  if (status === "completed") return ascii ? "[x]" : "[✓]"
  if (status === "in_progress") return ascii ? "[>]" : "[•]"
  if (status === "cancelled") return "[-]"
  return "[ ]"
}

/** What a run of the history says of the current list: its latest list, and whether the revert boundary cut it there. */
type TodoRun = { readonly todos?: Todo[]; readonly cut: boolean }

/** The current list is the input of the latest completed `todowrite` call before the revert boundary. */
export function latestTodos(runs: ReadonlyArray<TodoRun>): Todo[] {
  const cut = runs.findIndex((run) => run.cut)
  return (cut === -1 ? runs : runs.slice(0, cut + 1)).findLast((run) => run.todos !== undefined)?.todos ?? []
}

export function todoRun(messages: ReadonlyArray<SessionMessageInfo>, boundary?: string): TodoRun {
  const boundaryIndex = boundary ? messages.findIndex((message) => message.id === boundary) : -1
  const tool = messages
    .slice(0, boundaryIndex === -1 ? messages.length : boundaryIndex)
    .flatMap((message) => (message.type === "assistant" ? message.content : []))
    .findLast(
      (item): item is SessionMessageAssistantTool & { state: SessionMessageToolStateCompleted } =>
        item.type === "tool" && item.name === "todowrite" && item.state.status === "completed",
    )
  return { todos: tool && parseTodos(tool.state.input.todos), cut: boundaryIndex !== -1 }
}
