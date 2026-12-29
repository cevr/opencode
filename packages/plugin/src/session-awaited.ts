import type { Session } from "@opencode/schema/session"

export interface SessionAwaitedInput {
  readonly sessionID: Session.ID
}

/** Whether a Session's work is still waited on, as the host's own restart recovery decides it. Experimental. */
export interface SessionAwaited {
  /**
   * `root`: no parent waits for a report of it (a Session of its own, or an automation's run). `owing`: a subagent
   * whose parent is still due a report. `reported`: a subagent whose parent has its report and gave it no task since.
   */
  readonly owner: "root" | "owing" | "reported"
  /** When its newest user message was delivered, in epoch milliseconds; absent if it has none. A notice is not one. */
  readonly askedAt?: number
  /**
   * It holds an execution claim: a turn is in flight, one waiting on a foreground call included, or was when the server
   * stopped. After a restart the host resumes it, unless it is archived or spent its restart budget.
   */
  readonly claimed: boolean
  /** The IDs of the shells whose end notice waits in its inbox for its next turn, oldest first. */
  readonly notices: string[]
  /**
   * What each of those notices says of its command, in the same order; absent on a host from before it. `state`:
   * `completed`, `error` or `cancelled` once it is over; `running` or `unknown` if a restart lost it while it is still
   * alive, or cannot tell. `endFollows`: a later notice will tell its end. The notice itself carries both under the same
   * names in its metadata, for once a turn took it.
   */
  readonly commands?: ReadonlyArray<{
    readonly shellID: string
    readonly state: "completed" | "error" | "cancelled" | "running" | "unknown"
    readonly endFollows: boolean
  }>
}
