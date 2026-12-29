export * as SessionAwaited from "./awaited.js"

// Fork feature (session-awaited): whether a session's work is still waited on, by the stored rows. The restart sweep
// decides by it which killed command wakes its session (RestartWake), and plugins read it (`ctx.session.awaited`), so
// what a plugin sends after a restart follows the host's own answer.

import { and, desc, eq } from "drizzle-orm"
import { Effect } from "effect"
import { Automation } from "@opencode/schema/automation"
import type { Database } from "../../database/database.js"
import { JobTable } from "../../job/sql.js"
import type { KV } from "../../kv.js"
import { SessionExecution } from "../execution.js"
import { SessionInbox } from "../inbox.js"
import type { SessionSchema } from "../schema.js"
import { SessionMessageTable } from "../sql.js"
import type { SessionStore } from "../store.js"

type DB = Database.Interface["db"]

/** A root, or a subagent that still owes its parent a report or has given it (`owesReport`). */
export type Owner = "root" | "owing" | "reported"

/**
 * Whether the end of a subagent's work would give its parent a report, by the stored rows SubagentReport itself goes by:
 * its subagent job is still running, no report of it was ever given (no `SessionExecution.TOLD` mark), what it was last
 * given was progress of a task still open (`SessionExecution.isOpen`), or it was given a task after the last one.
 */
const owesReport = Effect.fnUntraced(function* (kv: KV.Interface, db: DB, sessionID: SessionSchema.ID) {
  const job = yield* db
    .select({ id: JobTable.id })
    .from(JobTable)
    .where(and(eq(JobTable.child_session_id, sessionID), eq(JobTable.kind, "subagent"), eq(JobTable.status, "running")))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (job !== undefined) return true
  // Fork (waiting report): its parent was given progress, not the result.
  if (yield* SessionExecution.isOpen(kv, sessionID)) return true
  const mark = yield* kv.get(SessionExecution.TOLD + sessionID)
  return typeof mark !== "number" || (yield* SessionExecution.isTasked(db, sessionID, mark))
})

/** Who waits on the session's work, and when its newest user message was delivered (undefined if it has none). */
export const standing = Effect.fnUntraced(function* (
  kv: KV.Interface,
  db: DB,
  sessionID: SessionSchema.ID,
  parentID: SessionSchema.ID | undefined,
) {
  // An automation's run hangs under a session that waits for no report of it.
  const subagent = parentID !== undefined && !Automation.isRunSession(sessionID)
  const asked = yield* db
    .select({ at: SessionMessageTable.time_created })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "user")))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const owner: Owner = !subagent ? "root" : (yield* owesReport(kv, db, sessionID)) ? "owing" : "reported"
  // Fork (waiting report): its last turn ended on lasting work, whose end its task waits for.
  const open = owner === "owing" && (yield* SessionExecution.isOpen(kv, sessionID))
  return { owner, open, askedAt: asked?.at }
})

const STATES = ["completed", "error", "cancelled", "running", "unknown"] as const

/** The shells whose notice waits in the session's inbox for a turn to take it, and what each notice says, oldest first. */
const waitingShells = (db: DB, sessionID: SessionSchema.ID) =>
  SessionInbox.listWithRefs(db, sessionID).pipe(
    Effect.map((items) =>
      items.flatMap((item) => {
        if (item.type !== "synthetic" || item.payload.metadata?.source !== "shell") return []
        const { shellID, endFollows } = item.payload.metadata
        const state = STATES.find((each) => each === item.payload.metadata?.state)
        return typeof shellID === "string"
          ? [{ shellID, state: state ?? "unknown", endFollows: endFollows === true }]
          : []
      }),
    ),
  )

/** `standing`, whether the session holds an execution claim (the ones the sweep resumes), and its waiting shell notices. */
export const read = Effect.fnUntraced(function* (
  kv: KV.Interface,
  db: DB,
  store: SessionStore.Interface,
  session: Pick<SessionSchema.Info, "id" | "parentID">,
) {
  const { owner, askedAt } = yield* standing(kv, db, session.id, session.parentID)
  const commands = yield* waitingShells(db, session.id)
  return {
    owner,
    ...(askedAt === undefined ? {} : { askedAt }),
    claimed: (yield* store.listSuspended()).includes(session.id),
    notices: commands.map((command) => command.shellID),
    commands,
  }
})
