import type { JobInfo, ModelInfo, SessionMessageInfo } from "@opencode/client"
import { lastAssistantWithUsage } from "@opencode/client/solid"
import { Locale } from "./locale"

type SessionNode = {
  id: string
  parentID?: string | null
}

export function sessionFamily<T extends SessionNode>(sessions: readonly T[], sessionID: string) {
  const byID = new Map(sessions.map((session) => [session.id, session]))
  const current = byID.get(sessionID)
  if (!current) return []

  const children = new Map<string, T[]>()
  sessions.forEach((session) => {
    if (!session.parentID) return
    const group = children.get(session.parentID)
    if (group) group.push(session)
    else children.set(session.parentID, [session])
  })

  function root(session: T): T {
    const parent = session.parentID ? byID.get(session.parentID) : undefined
    return parent ? root(parent) : session
  }

  function walk(parentID: string, ancestors: boolean[]): Array<{ session: T; prefix: string }> {
    const group = children.get(parentID) ?? []
    return group.flatMap((session, index) => {
      const last = index === group.length - 1
      const prefix =
        ancestors.length === 0
          ? ""
          : ancestors
              .slice(1)
              .map((ancestor) => (ancestor ? "   " : "│  "))
              .join("") + (last ? "└─ " : "├─ ")
      return [{ session, prefix }, ...walk(session.id, [...ancestors, last])]
    })
  }

  return walk(root(current).id, [])
}

export type SessionActivity = "running" | "waiting"

/**
 * How each session works now, from live state only: `running` while its turn runs, `waiting` while
 * it is idle yet a shell it started still runs or a session under it works. Undefined for one that
 * does not. A background call whose completion notice never arrives keeps nothing working.
 */
export function sessionActivity<T extends SessionNode>(
  sessions: readonly T[],
  status: (sessionID: string) => "idle" | "running",
  runningShells: (sessionID: string) => number,
) {
  const children = new Map<string, string[]>()
  sessions.forEach((session) => {
    if (session.parentID) children.set(session.parentID, [...(children.get(session.parentID) ?? []), session.id])
  })
  const known = new Map<string, SessionActivity | undefined>()
  function of(sessionID: string, path: ReadonlySet<string>): SessionActivity | undefined {
    if (known.has(sessionID)) return known.get(sessionID)
    if (path.has(sessionID)) return undefined
    const inner = new Set([...path, sessionID])
    const activity: SessionActivity | undefined =
      status(sessionID) === "running"
        ? "running"
        : runningShells(sessionID) > 0 ||
            (children.get(sessionID) ?? []).some((child) => of(child, inner) !== undefined)
          ? "waiting"
          : undefined
    known.set(sessionID, activity)
    return activity
  }
  return (sessionID: string) => of(sessionID, new Set())
}

/**
 * What a step's assistant message says of a model the catalogue may lack: an external agent's runner names its own
 * model with a display name and context limit (`metadata.model`). The latest message on that model wins.
 */
export function stepModelFacts(
  messages: ReadonlyArray<SessionMessageInfo>,
  model: { readonly providerID: string; readonly id: string },
): { readonly name?: string; readonly contextLimit?: number } {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.type !== "assistant") continue
    if (message.model.providerID !== model.providerID || message.model.id !== model.id) continue
    const facts = message.metadata?.model
    if (!facts || typeof facts !== "object") continue
    const { name, contextLimit } = facts as Record<string, unknown>
    return {
      ...(typeof name === "string" ? { name } : {}),
      ...(typeof contextLimit === "number" && contextLimit > 0 ? { contextLimit } : {}),
    }
  }
  return {}
}

export function contextUsage(
  messages: ReadonlyArray<SessionMessageInfo>,
  models: ReadonlyArray<ModelInfo> | undefined,
  boundary?: string,
) {
  const last = lastAssistantWithUsage(messages, boundary)
  if (!last) return
  const tokens =
    last.tokens.input + last.tokens.output + last.tokens.reasoning + last.tokens.cache.read + last.tokens.cache.write
  if (tokens <= 0) return
  const model = models?.find((model) => model.providerID === last.model.providerID && model.id === last.model.id)
  const limit = model?.limit.context || stepModelFacts(messages, last.model).contextLimit
  return {
    tokens,
    percent: limit ? Math.round((tokens / limit) * 100) : undefined,
  }
}

export function formatContextUsage(tokens: number, percent?: number) {
  const value = Locale.number(tokens)
  return percent === undefined ? value : `${value} (${percent}%)`
}

// Running jobs in a session's tree. A subagent job belongs to the child it runs.
export function ownedJobs(jobs: readonly JobInfo[], sessionID: string, parentID: (id: string) => string | undefined) {
  return jobs.filter((job) => {
    const seen = new Set<string>()
    let current: string | undefined = job.kind === "subagent" ? job.childSessionID : job.sessionID
    while (current && !seen.has(current)) {
      if (current === sessionID) return true
      seen.add(current)
      // A subagent job runs in the direct child of the session that started it.
      current =
        parentID(current) ?? (job.kind === "subagent" && current === job.childSessionID ? job.sessionID : undefined)
    }
    return false
  })
}

// A script moved to the background ends its execute call with the job's id; its first line of code names it.
export function scriptLabel(messages: readonly SessionMessageInfo[], job: JobInfo) {
  const code = messages
    .flatMap((message) => (message.type === "assistant" ? message.content : []))
    .flatMap((part) =>
      part.type === "tool" &&
      part.name === "execute" &&
      part.state.status === "completed" &&
      part.state.metadata?.jobID === job.id &&
      typeof part.state.input.code === "string"
        ? [part.state.input.code]
        : [],
    )
    .at(-1)
  const line = code
    ?.split("\n")
    .map((item) => item.trim())
    .find((item) => item.length > 0)
  return line ?? job.title ?? "Script"
}
