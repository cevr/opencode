export * as RestartWake from "./restart-wake.js"

// Fork feature (shell-restart-wake): a background shell's end notice that a restart recovers wakes its idle owner, as
// the notice would have woken it had the server not stopped. Upstream admits it with `resume: false` and leaves the
// session waiting for its next prompt (664c8f0990); the owner chose the wake (2026-11-22). Shells only: every other
// recovered tool job keeps upstream's behavior.
//
// A command the sweep finds over, killed by the restart, lost by the process daemon or ended by itself, wakes its
// session only when work still waits on it (`isAwaited`, which every path of the sweep asks). Any other's notice is
// admitted without a wake: it stays in the session's durable inbox (session_inbox), which no
// restart or compaction empties, until the session's next turn takes it, once (its ID). The same is asked at the end of
// a command it found running, if the restart still accounts for that end: it came before the server was ready, or it
// finishes a stop from before the restart.
//
// A command no daemon knows is cancelled only once its process group is gone (ProcessGroup): a server or a daemon
// killed outright leaves it running. No server will see the end of one still running, so its session is told that, once,
// by the notice and the wake the cancellation would have had, and nothing of running it again.
//
// One lost command gives its session one turn. The sweep holds the starts of every session it may tell of a command
// (`owners`, SessionExecution.holdStarts) until it has told them all, so what a plugin writes to one of them meanwhile
// is read in the same turn as the notice, whichever of the two starts it.

import { eq } from "drizzle-orm"
import { Clock, Effect, Option, type Scope } from "effect"
import { duration } from "@opencode/util/duration"
import type { Database } from "../../database/database.js"
import type { Job } from "../../job.js"
import { JobTable } from "../../job/sql.js"
import type { KV } from "../../kv.js"
import { ProcessGroup } from "../../shell/process-group.js"
import { ShellInflight } from "../../shell/inflight.js"
import { ShellResult } from "../../shell/result.js"
import type { SessionExecution } from "../execution.js"
import { SessionAdmission } from "../admission.js"
import { SessionInbox } from "../inbox.js"
import { JobTool } from "../job-tool.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import type { SessionStore } from "../store.js"
import { SessionAwaited } from "./awaited.js"

/**
 * The durable mark of a recovered notice its owner is owed a wake for, keyed by the notice's ID. It is written before
 * the notice is admitted and outlives the wake: it is cleared once the notice is seen gone from the inbox (a turn took
 * it) or its owner is owed nothing. A crash anywhere in between leaves the mark and the undelivered notice, so the next
 * sweep wakes the owner again: the wake is at least once, the notice is delivered once (its ID makes admission
 * idempotent), and a notice already delivered never wakes anyone.
 */
const MARK = "session.restart-wake:"

type DB = Database.Interface["db"]

/** What is known of a command the sweep found over: killed by the restart, lost by its daemon, or `ended` by itself. */
export type Killed = {
  /**
   * Its session (`SessionAwaited.standing`). What a reported subagent runs for a notice since then is nobody's to
   * wait on.
   */
  readonly owner: SessionAwaited.Owner
  /** Fork (waiting report): a subagent whose task is open on lasting work: its detached command is what it waits on. */
  readonly open?: boolean
  /** It ended by itself, with a real result for whoever still works on it. */
  readonly ended?: boolean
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
 * Whether work still waits on a command the sweep found over, so its notice starts a turn. Nothing waits on what a
 * subagent runs once its parent has its report, nor on what a root ran for an earlier task (started before the newest
 * user message, which a turn another notice started does not move). Of the rest, a command that ended by itself is
 * waited on, and a killed one is when it is a plain command of a subagent that owes its parent a report, or a root's
 * plain background command. So is a detached one of a subagent whose task is open on it. A session not woken is told at its next turn. One cut mid-turn goes on by its claim,
 * whatever this says.
 */
export const isAwaited = (killed: Killed) => {
  if (killed.owner === "reported") return false
  if (killed.owner === "root" && killed.askedAt !== undefined && killed.startedAt < killed.askedAt) return false
  return (
    killed.ended === true ||
    ((!killed.detached || killed.open === true) && killed.cancelClears && (killed.owner === "owing" || killed.background))
  )
}

/** `isAwaited` of a command of `sessionID`: the one question every path of the sweep asks before it starts a turn. */
export const awaits = Effect.fnUntraced(function* (
  kv: KV.Interface,
  db: DB,
  store: SessionStore.Interface,
  sessionID: SessionSchema.ID,
  killed: Omit<Killed, "askedAt" | "owner">,
) {
  const session = yield* store.get(sessionID)
  return isAwaited({ ...killed, ...(yield* SessionAwaited.standing(kv, db, sessionID, session?.parentID)) })
})

/** The sessions a sweep over `pending` may tell of a command: one of a shell job, or of a call the restart cut. */
export const owners = Effect.fnUntraced(function* (kv: KV.Interface, pending: ReadonlyArray<Job.Background>) {
  const found = new Set<SessionSchema.ID>()
  for (const { recovery } of pending) if (recovery.kind === "shell") found.add(recovery.sessionID)
  for (const { mark } of yield* ShellInflight.left(kv))
    if (Option.isSome(mark)) found.add(SessionSchema.ID.make(mark.value.sessionID))
  return found
})

/** What a shell job's row says of its command. */
export const ofJob = Effect.fnUntraced(function* (
  db: DB,
  background: Job.Background,
  recovery: Extract<Job.Recovery, { kind: "shell" }>,
) {
  const row = yield* db
    .select({ started: JobTable.time_created })
    .from(JobTable)
    .where(eq(JobTable.notification_id, background.notificationID))
    .get()
    .pipe(Effect.orDie)
  return {
    background: true,
    detached: recovery.detached === true,
    cancelClears: true,
    startedAt: row?.started ?? (yield* Clock.currentTimeMillis),
  }
})

/**
 * For a shell job the restart recovers with no command left to watch: marks its notice as owed a wake (a cancel or a
 * stop is owed none, nor is a command the restart cut that nothing waits on), and gives the notice of a command the
 * restart cut, or undefined for upstream's own notice of one that ended before it.
 */
export const recover = Effect.fnUntraced(function* (
  kv: KV.Interface,
  db: DB,
  store: SessionStore.Interface,
  background: Job.Background,
  recovery: Extract<Job.Recovery, { kind: "shell" }>,
  jobTool: boolean,
) {
  if (background.status === "cancelled") return undefined
  // Read before the row is completed: when the command started.
  const command = yield* ofJob(db, background, recovery)
  const ended = background.status !== "running"
  if (yield* awaits(kv, db, store, recovery.sessionID, { ...command, ended }))
    yield* kv.set(MARK + background.notificationID, recovery.sessionID)
  if (ended) return undefined
  return {
    description: recovery.command,
    ...ShellResult.notification({
      jobID: background.id,
      shellID: recovery.shellID,
      command: recovery.command,
      ...(yield* cut({
        shellID: recovery.shellID,
        startedAt: command.startedAt,
        process: recovery.process,
        jobTool,
      })),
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
    readonly process?: ProcessGroup.Leader
    readonly jobTool: boolean
  },
) {
  const id = SessionMessage.ID.create()
  const command = {
    background: false,
    detached: false,
    cancelClears: input.cancelClears === true,
    startedAt: input.startedAt,
  }
  if (yield* awaits(kv, db, store, input.sessionID, command)) yield* kv.set(MARK + id, input.sessionID)
  const told = yield* cut(input)
  return {
    id,
    description: input.command,
    ...ShellResult.notification({
      jobID: input.shellID,
      shellID: input.shellID,
      command: input.command,
      ...told,
      text: [told.text, `Its output up to the restart is in ${input.file}.`].join("\n"),
    }),
  }
})

const STATES = { gone: "cancelled", running: "running", unknown: "unknown" } as const

/**
 * The state and body of the notice of a command the restart left to nobody: cancelled only if its process is gone.
 * `jobTool`: its session has one (JobTool), named only where a second run would not be a double.
 */
const cut = Effect.fnUntraced(function* (input: {
  readonly shellID: string
  readonly startedAt: number
  readonly process?: ProcessGroup.Leader
  readonly jobTool: boolean
}) {
  const found = yield* ProcessGroup.state(input.process)
  const state = STATES[found]
  const since = duration(Math.max(0, (yield* Clock.currentTimeMillis) - input.startedAt))
  const said = {
    // Upstream's words first, so what reads them still matches.
    gone:
      "Command cancelled because the server restarted (a reboot, a crash or a service stop), partway through; how long it ran before that is not known. Nothing was rerun: check what it left behind, and run it again if it is still needed." +
      (input.jobTool ? ` ${JobTool.RUN_AGAIN}` : ""),
    running: `The server restarted and lost track of this command, which is still running under pid ${input.process?.pid} (its process group). No record of its end will come: follow that process and what the command leaves behind.`,
    unknown:
      "The server restarted and lost track of this command. Whether it is still running is not known, and no record of its end will come: look for its process and what it left behind.",
  }[found]
  return {
    state,
    endFollows: false,
    text: [[input.shellID, state, `started ${since} before this notice`].join(" · "), said].join("\n"),
  }
})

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
