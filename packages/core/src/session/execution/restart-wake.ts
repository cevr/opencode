export * as RestartWake from "./restart-wake.js"

// Fork feature (shell-restart-wake): a background shell's end notice that a restart recovers wakes its idle owner, as
// the notice would have woken it had the server not stopped. Upstream admits it with `resume: false` and leaves the
// session waiting for its next prompt (664c8f0990); the owner chose the wake (2026-11-22). Shells only: every other
// recovered tool job keeps upstream's behavior.
//
// A command the restart itself killed wakes its session only when work still waits on it (`isAwaited`). Any other
// killed command's notice is admitted without a wake: it stays in the session's durable inbox (session_inbox), which no
// restart or compaction empties, until the session's next turn takes it, once (its ID).

import { and, desc, eq } from "drizzle-orm"
import { Clock, Effect, type Scope } from "effect"
import { Automation } from "@opencode/schema/automation"
import { duration } from "@opencode/util/duration"
import type { Database } from "../../database/database.js"
import type { Job } from "../../job.js"
import { JobTable } from "../../job/sql.js"
import type { KV } from "../../kv.js"
import { ShellResult } from "../../shell/result.js"
import { SessionExecution } from "../execution.js"
import { SessionAdmission } from "../admission.js"
import { SessionInbox } from "../inbox.js"
import { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import { SessionMessageTable } from "../sql.js"
import type { SessionStore } from "../store.js"

/**
 * The durable mark of a recovered notice its owner is owed a wake for, keyed by the notice's ID. It is written before
 * the notice is admitted and outlives the wake: it is cleared once the notice is seen gone from the inbox (a turn took
 * it) or its owner is owed nothing. A crash anywhere in between leaves the mark and the undelivered notice, so the next
 * sweep wakes the owner again: the wake is at least once, the notice is delivered once (its ID makes admission
 * idempotent), and a notice already delivered never wakes anyone.
 */
const MARK = "session.restart-wake:"

type DB = Database.Interface["db"]

/** What the stored rows say of a command the restart killed. */
export type Killed = {
  /**
   * Its session: a root, or a subagent that still owes its parent a report or has given it (`owesReport`). What a
   * reported one runs for a notice since then is nobody's to wait on.
   */
  readonly owner: "root" | "owing" | "reported"
  /** It has a job row: it ran in the background. Without one it was a foreground call that outlived its turn. */
  readonly background: boolean
  /** Its call said it is not waited for. */
  readonly detached: boolean
  /** False for a call an older server recorded: a cancel left that record, so it may have been cancelled long ago. */
  readonly cancelClears: boolean
  readonly startedAt: number
  /** When its session's newest user message was delivered; undefined if it has none. */
  readonly askedAt: number | undefined
}

/**
 * Whether work still waits on a command the restart killed, so its notice starts a turn: a plain command of a subagent
 * that owes its parent a report, or a root's plain background command of its newest task (started since the newest user message, which a turn another
 * notice started does not move). Otherwise its session is told at its next turn. A session cut mid-turn is not asked
 * about: it goes on by its claim.
 */
export const isAwaited = (killed: Killed) =>
  !killed.detached &&
  killed.cancelClears &&
  (killed.owner === "owing" ||
    (killed.owner === "root" &&
      killed.background &&
      (killed.askedAt === undefined || killed.startedAt >= killed.askedAt)))

/**
 * Whether the end of a subagent's work would give its parent a report, by the stored rows SubagentReport itself goes by:
 * its subagent job is still running, no report of it was ever given (no `SessionExecution.TOLD` mark), or it was given
 * a task after the last one.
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
  const mark = yield* kv.get(SessionExecution.TOLD + sessionID)
  return typeof mark !== "number" || (yield* SessionExecution.isTasked(db, sessionID, mark))
})

/** Marks `notificationID` as owed a wake if work waits on its killed command (`isAwaited`). */
const markAwaited = Effect.fnUntraced(function* (
  kv: KV.Interface,
  db: DB,
  store: SessionStore.Interface,
  sessionID: SessionSchema.ID,
  notificationID: SessionMessage.ID,
  killed: Omit<Killed, "askedAt" | "owner">,
) {
  const session = yield* store.get(sessionID)
  // An automation's run hangs under a session that waits for no report of it.
  const subagent = session?.parentID !== undefined && !Automation.isRunSession(sessionID)
  const asked = yield* db
    .select({ at: SessionMessageTable.time_created })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "user")))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  const owner = !subagent ? "root" : (yield* owesReport(kv, db, sessionID)) ? "owing" : "reported"
  if (isAwaited({ ...killed, owner, askedAt: asked?.at })) yield* kv.set(MARK + notificationID, sessionID)
})

/**
 * For a shell job the restart recovers with no command left to watch: marks its notice as owed a wake (a cancel or a
 * stop is owed none, nor is a command the restart killed that nothing waits on), and gives the notice of a command the
 * restart stopped, or undefined for upstream's own notice of one that ended before it.
 */
export const recover = Effect.fnUntraced(function* (
  kv: KV.Interface,
  db: DB,
  store: SessionStore.Interface,
  background: Job.Background,
  recovery: Extract<Job.Recovery, { kind: "shell" }>,
) {
  if (background.status === "cancelled") return undefined
  if (background.status !== "running") {
    yield* kv.set(MARK + background.notificationID, recovery.sessionID)
    return undefined
  }
  // Read before the row is completed: when the command started.
  const row = yield* db
    .select({ started: JobTable.time_created })
    .from(JobTable)
    .where(eq(JobTable.notification_id, background.notificationID))
    .get()
    .pipe(Effect.orDie)
  const now = yield* Clock.currentTimeMillis
  yield* markAwaited(kv, db, store, recovery.sessionID, background.notificationID, {
    background: true,
    detached: recovery.detached === true,
    cancelClears: true,
    startedAt: row?.started ?? now,
  })
  return {
    description: recovery.command,
    ...ShellResult.notification({
      jobID: background.id,
      shellID: recovery.shellID,
      command: recovery.command,
      state: "cancelled",
      text: cancelled({ shellID: recovery.shellID, startedAt: row?.started, now }),
    }),
  }
})

/**
 * Fork (shell-lost-at-restart): the notice of a foreground call's command the restart ended (ShellInflight), which no
 * job row recorded, marked as owed a wake as a recovered job's is (`isAwaited`). Its own notification ID, as no row gave it one.
 */
export const lost = Effect.fnUntraced(function* (
  kv: KV.Interface,
  db: DB,
  store: SessionStore.Interface,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly shellID: string
    readonly command: string
    readonly file: string
    readonly startedAt: number
    readonly cancelClears?: boolean
  },
) {
  const id = SessionMessage.ID.create()
  const now = yield* Clock.currentTimeMillis
  yield* markAwaited(kv, db, store, input.sessionID, id, {
    background: false,
    detached: false,
    cancelClears: input.cancelClears === true,
    startedAt: input.startedAt,
  })
  return {
    id,
    description: input.command,
    ...ShellResult.notification({
      jobID: input.shellID,
      shellID: input.shellID,
      command: input.command,
      state: "cancelled",
      text: [
        cancelled({ shellID: input.shellID, startedAt: input.startedAt, now }),
        `Its output up to the restart is in ${input.file}.`,
      ].join("\n"),
    }),
  }
})

/** The body of the notice of a background command the restart stopped. */
const cancelled = (input: { readonly shellID: string; readonly startedAt?: number; readonly now: number }) =>
  [
    [
      input.shellID,
      "cancelled",
      ...(input.startedAt === undefined
        ? []
        : [`started ${duration(Math.max(0, input.now - input.startedAt))} before this notice`]),
    ].join(" · "),
    // Upstream's words first, so what reads them still matches.
    "Command cancelled because the server restarted (a reboot, a crash or a service stop), partway through; how long it ran before that is not known. Nothing was rerun: check what it left behind, and run it again if it is still needed.",
  ].join("\n")

type Owed = {
  readonly kv: KV.Interface
  readonly db: DB
  readonly store: SessionStore.Interface
  readonly execution: SessionExecution.Interface
}

/**
 * Whether a marked notice is still owed a wake: it is still in its owner's inbox (no turn took it) and the owner is
 * there to be woken (not gone, archived, reverted or stopped). An archived owner's mark is retired for good: it is
 * not woken now, nor at a later boot, nor when unarchived; the notice stays queued for its next turn.
 */
const owed = Effect.fnUntraced(function* (input: Owed, notificationID: SessionMessage.ID, sessionID: SessionSchema.ID) {
  if ((yield* SessionInbox.find(input.db, notificationID)) === undefined) return false
  // Admitted while its owner was archived (synthetic-archived): held for the user's next prompt, owed no wake.
  if (yield* SessionAdmission.isHeld(input.db, notificationID)) return false
  const owner = yield* input.store.get(sessionID)
  if (!owner || owner.revert || owner.time.archived) return false
  return !(yield* input.execution.stopped(sessionID))
})

/**
 * Rings the owner for an owed notice in one write transaction with its admission rule (SessionAdmission.ring): an
 * archive, a delete, a revert or a stop that commits before it is seen, so no wake reaches an archived owner.
 */
const ringOwed = (input: Owed, notificationID: SessionMessage.ID, sessionID: SessionSchema.ID) =>
  SessionAdmission.ring({
    db: input.db,
    store: input.store,
    sessionID,
    inputID: notificationID,
    wake: (id) =>
      input.execution.stopped(id).pipe(Effect.flatMap((held) => (held ? Effect.void : input.execution.wake(id)))),
  })

/** Wakes for one notice, the first included, this many times at most; past that the mark waits for the next boot. */
const ATTEMPTS = 3

/**
 * Follows one owed notice until it is delivered or owed nothing, then clears its mark. Each time the owner goes idle
 * with the notice still in its inbox it is woken: the turn it was busy with may have passed its last inbox check, and
 * the user may interrupt the turn a wake started before its check. A wake rung here finds the
 * owner idle and starts its own turn, so it never doubles a model call; a turn that took the notice leaves nothing to
 * wake for.
 */
const follow = Effect.fnUntraced(function* (
  input: Owed,
  key: string,
  notificationID: SessionMessage.ID,
  sessionID: SessionSchema.ID,
  woken: number,
) {
  let attempts = woken
  while (true) {
    yield* input.execution.awaitIdle(sessionID)
    if (!(yield* owed(input, notificationID, sessionID))) return yield* input.kv.remove(key)
    // Work landed between its idle and this look: wait for that period too.
    if (yield* input.execution.isActive(sessionID)) continue
    if (attempts >= ATTEMPTS) return
    attempts++
    yield* ringOwed(input, notificationID, sessionID)
  }
})

/**
 * Wakes the owners of marked notices still in their inbox, through the same doorbell as any prompt
 * (`SessionExecution.wake`), and clears the marks of notices a turn already took or whose owner is owed nothing: gone,
 * archived, reverted, stopped, or `skip` (claimed at boot: resumed after the notice was admitted, so its first drain
 * takes it, or past its restart budget).
 *
 * An idle owner is woken now. An owner busy now (work the new server gave it while the sweep ran) is not taken as
 * proof of delivery, since its turn may be past its last inbox check: each owed notice is followed (in `scope`) and its
 * owner woken once it is idle with the notice still undelivered. Its wake is not rung into the busy period: a drain
 * that coalesced wake would add after the period's work could run after an archive or a stop landing meanwhile, and an
 * interrupt of the period drops it anyway.
 */
export const wakeOwed = Effect.fnUntraced(function* (
  input: Owed & { readonly skip: ReadonlySet<SessionSchema.ID>; readonly scope: Scope.Scope },
) {
  let after: string | undefined
  do {
    const page = yield* input.kv.scan({ prefix: MARK, after })
    for (const entry of page.entries) {
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- written by `recover` only
      const notificationID = entry.key.slice(MARK.length) as SessionMessage.ID
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- written by `recover` only
      const sessionID = entry.value as SessionSchema.ID
      if (input.skip.has(sessionID) || !(yield* owed(input, notificationID, sessionID))) {
        yield* input.kv.remove(entry.key)
        continue
      }
      const idle = !(yield* input.execution.isActive(sessionID))
      if (idle) yield* ringOwed(input, notificationID, sessionID)
      yield* follow(input, entry.key, notificationID, sessionID, idle ? 1 : 0).pipe(
        Effect.ignoreCause,
        Effect.forkIn(input.scope),
      )
    }
    after = page.next
  } while (after !== undefined)
})
