export * as SessionExecution from "./execution.js"

import { Cause, Clock, Context, DateTime, Effect, Exit, Layer, Option, Schema, type Scope } from "effect"
import { Bus } from "../bus.js"
import { CodeModeJob } from "../codemode/job.js"
import { Database } from "../database/database.js"
import { Flag } from "../flag.js"
import { Job } from "../job.js"
import { Instance } from "../instance/service.js"
import { JobTable } from "../job/sql.js"
import { KV } from "../kv.js"
import { KVTable } from "../kv/sql.js"
import { SessionBackground } from "./background.js"
import { SessionCompaction } from "./compaction.js"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { OwnedError, type StepFailedError } from "./error.js"
import { SessionDoorbell } from "./doorbell.js"
import { SessionEvent } from "./event.js"
import { SessionInbox } from "./inbox.js"
import { SessionOwnership } from "./ownership.js"
import { SubagentReport } from "./execution/subagent-report.js"
import { SessionProjector } from "./projector.js"
import { SessionRunCoordinator } from "./run-coordinator.js"
import { SessionRunner } from "./runner/index.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionStopTree } from "./stop-tree.js"
import { SessionStore } from "./store.js"
import { ShellInflight } from "../shell/inflight.js"
import { SessionInboxTable, SessionMessageTable } from "./sql.js"
import { and, asc, desc, eq, gt, gte, lt, lte, ne, sql } from "drizzle-orm"
import { SubagentCompletion } from "./subagent-completion.js"
import { SessionHistory } from "./history.js"
import { SessionSynthetic } from "./synthetic.js"
import { toSessionError } from "./to-session-error.js"
import { ExternalAgent } from "../external-agent.js"

export interface Interface {
  /** Snapshots active execution owned by this process. */
  readonly active: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  /** Checks process-local ownership, including interruption cleanup and terminal settlement. */
  readonly isActive: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /**
   * Starts execution while idle or joins the active execution. `continued` picks up a turn a
   * restart interrupted, so queued prompts keep waiting until that turn ends.
   */
  readonly resume: (
    sessionID: SessionSchema.ID,
    options?: { readonly continued?: boolean },
  ) => Effect.Effect<void, SessionRunner.RunError>
  /**
   * Continues a turn a dead server left claimed (the restart sweep's resume). Unlike `resume` it is not new work:
   * it never ends a stop. A Session stopped when its turn's first drain begins (marked before the sweep looked, or
   * after) is never drained: the turn settles as the stop's user interruption, claim released and the stop's one
   * report given, and `recover` succeeds. `recovery.onRunnable` is the restart's deferred budget charge for a turn it
   * found waiting: every drain of the run carries it to the runner (SessionRunner `onRunnable`).
   */
  readonly recover: (sessionID: SessionSchema.ID, recovery?: Recovery) => Effect.Effect<void, SessionRunner.RunError>
  /**
   * Rings the Session's doorbell for newly recorded work, then pokes it. Repeated wakeups may
   * coalesce. Callers whose admission already rang the doorbell in its own transaction poke instead.
   */
  readonly wake: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Starts a drain if the Session's doorbell rings and nothing is draining it. Never rings. */
  readonly poke: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /**
   * Fork (RestartWake, settled child stays settled): from now until the returned effect runs, or the scope closes, no
   * `wake` or `poke` starts one of these Sessions. The doorbell still rings, durably, and those asked for meanwhile
   * start then, if anything is still behind their bell. A scope closed by an interruption starts none: the next server
   * hears the bells. A user's prompt that comes meanwhile starts its turn at once, an active turn takes what comes, and
   * `recover` and `resume` are not held.
   */
  readonly holdStarts?: (
    sessionIDs: Iterable<SessionSchema.ID>,
  ) => Effect.Effect<Effect.Effect<void>, never, Scope.Scope>
  /**
   * Interrupt active work owned by this process, silencing its doorbell even when idle. Nothing
   * revives afterwards unless `resume` finds control work to continue and rings the doorbell; once
   * rung, queued prompts drain in normal order after that work finishes. Resolves once the interruption
   * is accepted; cleanup settles asynchronously in the execution fiber. Returns whether an active
   * execution was interrupted. Compose with `awaitIdle` when settlement matters.
   */
  readonly interrupt: (
    sessionID: SessionSchema.ID,
    options?: {
      readonly resume?: boolean
    },
  ) => Effect.Effect<boolean>
  /** Resolves once this process owns no active execution for the Session. Returns immediately when idle and never starts work. */
  readonly awaitIdle: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /**
   * Stops the Session until it is given work again: marks it stopped (durably), cancels the background work it owns
   * (its shells, its own subagents' jobs; not its own subagent job), interrupts its active work and waits for that
   * to settle. A running subagent child settles as cancelled and reports that to its parent once. While stopped, a
   * notice admitted to it does not wake it, and a later period of it (its owner prompting it) reports nothing to its
   * parent. A `resume` (a parent's subagent tool giving it a new task) ends the stop. Returns whether active work was
   * interrupted. Queued input is the Session's to drop (`Session.stop`).
   */
  readonly stop: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /** Whether the Session was stopped and not resumed since. */
  readonly stopped: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /**
   * Fork (quiet reports): resolves once the child's report is claimed. A period that ended with the child's own
   * background work still running reported nothing and left its Job open; a later period's report, or a stop,
   * settles it. Returns at once otherwise.
   */
  readonly reported?: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Rechecks a held subagent report after blocking work settles or is cancelled. */
  readonly recheckSubagent?: (
    sessionID: SessionSchema.ID,
    options?: { readonly restart?: boolean; readonly poke?: () => boolean },
  ) => Effect.Effect<void>
  /** Clears a ringing doorbell when the inbox has nothing drainable left. */
  readonly silenceIdle?: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /** Rechecks every held subagent report after blocking inbox work is cancelled. */
  readonly recheckSubagentReports?: () => Effect.Effect<void>
  /**
   * Fork (waiting report): delivers, once, each finished child's answer its parent never got, and settles open tasks
   * nothing will wake. For a server's start, after its restart sweep. Runs on in the background.
   */
  readonly redeliverSubagentReports?: () => Effect.Effect<void>
  /**
   * Restores held-report bookkeeping for a rehydrated unclaimed subagent row after restart.
   * Global rechecks skip the entry until `recheckSubagent(sessionID, { restart: true })` runs.
   */
  readonly restoreHeldSubagent?: (sessionID: SessionSchema.ID, afterSeq?: number) => Effect.Effect<void>
  /** Stops a cancelled idle held subagent's tree and optionally delivers its cancelled report. */
  readonly cancelIdleSubagent?: (
    sessionID: SessionSchema.ID,
    stop: Effect.Effect<void>,
    options: { readonly report: boolean },
  ) => Effect.Effect<void>
}

/** How the restart sweep (SessionRestart) recovered a claim. */
export interface Recovery {
  /**
   * Present when the claimed turn was waiting (a held Step) and the boot left its recovery budget uncharged: the
   * runner runs it once, as the turn leaves that wait for its first runnable work. It charges the budget and fails
   * the turn once the budget is spent. Idempotent.
   */
  readonly onRunnable?: Effect.Effect<void, StepFailedError>
  /**
   * Fork (shell-lost-at-restart): the Session was archived when the boot found its turn. The turn settles at its first
   * drain as a stop's would (the user's interruption, claim released, a child's one report to its parent), never
   * drained: an archived Session takes no turn and receives nothing from a restart.
   */
  readonly archived?: true
}

/** The KV key prefix of a stopped Session's mark. */
const STOPPED = "session.stopped:"
/** Fork (report after cancel): the KV key prefix of a child's report mark (SubagentReport `told`). */
export const TOLD = "subagent.told:"
/** Fork (waiting report): the KV key prefix of a child's hand-over record (SubagentReport `Given`). */
export const GIVEN = "subagent.given:"
/** How far back the guard looks at a server's start: an answer lost longer ago is stale news to its parent. */
const UNPROVEN_FOR = 7 * 24 * 60 * 60 * 1000

/** Whether the Session was given a task (a stored `user` message, not a notice's `synthetic` one) after `afterSeq`. */
export const isTasked = (db: Database.Interface["db"], sessionID: SessionSchema.ID, afterSeq: number) =>
  db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "user"),
        gt(SessionMessageTable.seq, afterSeq),
      ),
    )
    .limit(1)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.length > 0),
    )

/** Routes execution from a Session ID to its selected instance's runner. */
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionExecution") {}

type InterruptReason = "user" | "shutdown"

const decodeGiven = Schema.decodeUnknownOption(
  Schema.Struct({
    seq: Schema.Number,
    id: Schema.optionalKey(SessionMessage.ID),
    from: Schema.optionalKey(Schema.Number),
    held: Schema.optionalKey(Schema.Boolean),
    open: Schema.optionalKey(Schema.Boolean),
  }),
)

/** Fork (waiting report): whether the child's task is still open after what its parent was last given: progress, not a result. */
export const isOpen = (kv: KV.Interface, sessionID: SessionSchema.ID) =>
  kv.get(GIVEN + sessionID).pipe(Effect.map((value) => Option.getOrUndefined(decodeGiven(value))?.open === true))

const Carried = { source: Schema.optionalKey(Schema.String), childID: Schema.optionalKey(Schema.String) }
/** What is read of a synthetic message to know whose report it carries (SubagentCompletion.deliver, a digest). */
const decodeCarrier = Schema.decodeUnknownOption(
  Schema.Struct({
    text: Schema.String,
    metadata: Schema.optionalKey(
      Schema.Struct({
        ...Carried,
        results: Schema.optionalKey(
          Schema.Array(Schema.Struct({ metadata: Schema.optionalKey(Schema.Struct(Carried)) })),
        ),
      }),
    ),
  }),
)

/** Rolls back `Execution.Started` when a stop silenced the doorbell before the start could take it. */
class Silenced {
  readonly _tag = "Silenced" as const
}

export function terminal(exit: Exit.Exit<void, SessionRunner.RunError>, reason?: InterruptReason) {
  if (Exit.isSuccess(exit)) return { type: "succeeded" as const }
  if (Cause.hasInterrupts(exit.cause)) return { type: "interrupted" as const, reason: reason ?? "shutdown" }
  return { type: "failed" as const, error: toSessionError(Cause.squash(exit.cause)) }
}

/**
 * Resumes after the event loop's next timer phase, past pending I/O: queued socket writes go out
 * first. A host timer, not the Clock, so a test clock never holds it.
 */
const nextTurn = Effect.callback<void>((resume) => {
  const timer = setTimeout(() => resume(Effect.void), 0)
  return Effect.sync(() => clearTimeout(timer))
})

/** Process-local execution: drains run in this process using the selected instance. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const instances = yield* Instance.Service
    const bus = yield* Bus.Service
    const jobs = yield* Job.Service
    const inbox = yield* SessionInbox.Service
    const scope = yield* Effect.scope
    const database = yield* Database.Service
    const db = database.db
    const kv = yield* KV.Service
    const stopped = (sessionID: SessionSchema.ID) =>
      kv.get(STOPPED + sessionID).pipe(Effect.map((mark) => mark !== undefined))
    const logLifecycle = <A>(sessionID: SessionSchema.ID, effect: Effect.Effect<A>) =>
      effect.pipe(
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logError("Failed to publish Session execution lifecycle", cause).pipe(
                Effect.annotateLogs({ sessionID }),
              ),
        ),
      )
    const reportLifecycle = <A>(sessionID: SessionSchema.ID, effect: Effect.Effect<A>) =>
      logLifecycle(sessionID, effect).pipe(Effect.asVoid)
    // Write-ahead claim: starting records the durable intent that a turn is in flight, in the same
    // transaction as the started event, and moves the doorbell into it. Terminals release it —
    // except shutdown interruption, which preserves the claim so the next server start resumes the
    // turn. A claim that survives with no terminal is the signature of a process that died without
    // teardown (crash, SIGKILL, eviction); recovery is a property of the database, never of a
    // shutdown hook that may not run. An unforced start with nothing to take was silenced by a
    // stop: it rolls back and publishes nothing.
    // A start that a stop overtook (`live` is false) takes nothing: the doorbell belongs to the
    // stop, and settlement reads it for any successor.
    // A Session another live server drains is not taken either (SessionOwnership): that start fails
    // here, before its drain settles a call or writes a word.
    const claimOnCommit = (sessionID: SessionSchema.ID, force: boolean, live: () => boolean, continued: boolean) => ({
      commit: () =>
        Effect.gen(function* () {
          // Continuing an interrupted turn keeps any doorbell admitted after the crash so a failed
          // Continue does not strand queued work behind a parked prompt.
          if (continued) {
            yield* store.claim(sessionID)
            return
          }
          if (!live()) {
            if (!force) return yield* Effect.fail(new Silenced())
            yield* store.claim(sessionID)
            return
          }
          const taken = yield* SessionOwnership.take(database, sessionID, { bell: true })
          if (!force && !taken) return yield* Effect.fail(new Silenced())
          if (!taken) yield* store.claim(sessionID)
        }),
    })
    // Clears a ringing doorbell when the inbox has nothing for it to drain, in one transaction so an
    // admission either lands before the check (and keeps it ringing) or rings again after it.
    const silenceIdle = (sessionID: SessionSchema.ID) =>
      db
        .transaction(() =>
          Effect.gen(function* () {
            if (!(yield* SessionDoorbell.peek(db, sessionID))) return false
            const boundary = yield* SessionInbox.boundary(db, sessionID, "input")
            if (boundary._tag !== "Empty") return false
            yield* SessionDoorbell.silence(db, sessionID)
            return true
          }),
        )
        .pipe(Effect.orDie)
    // Each answer the child gave (a finished reply that called no tool), as a single-turn report reads its last.
    const answersBetween = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, after: number, through?: number) {
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "assistant"),
            gt(SessionMessageTable.seq, after),
            through === undefined ? undefined : lte(SessionMessageTable.seq, through),
          ),
        )
        .orderBy(asc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      return (yield* SessionHistory.decodeMessageRows(db, rows).pipe(Effect.orDie)).flatMap((message) => {
        if (
          message.type !== "assistant" ||
          message.time.completed === undefined ||
          message.error !== undefined ||
          message.finish === "tool-calls"
        )
          return []
        const text = SubagentCompletion.text(message)
        if (text === SubagentCompletion.NO_TEXT) return []
        return [{ completed: DateTime.toEpochMillis(message.time.completed), text }]
      })
    })
    // Fork (waiting report): the durable facts the re-delivery guard decides by.
    const lastOf = (sessionID: SessionSchema.ID, type: "user" | "idle", through: number) =>
      db
        .select({
          seq: SessionMessageTable.seq,
          time: SessionMessageTable.time_created,
          outcome: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.outcome')`,
        })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, type),
            lte(SessionMessageTable.seq, through),
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
    const marks = (prefix: string) =>
      db
        .select({ key: KVTable.key, value: KVTable.value, time: KVTable.time_updated })
        .from(KVTable)
        .where(and(gte(KVTable.key, prefix), lt(KVTable.key, `${prefix}\uffff`)))
        .all()
        .pipe(Effect.orDie)
    // The synthetic messages a parent holds since `since` that carry a child's report, alone or folded in a digest.
    const reportsSince = Effect.fnUntraced(function* (parentID: SessionSchema.ID, since: number) {
      const delivered = yield* db
        .select({ data: SessionMessageTable.data, time: SessionMessageTable.time_created })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, parentID),
            eq(SessionMessageTable.type, "synthetic"),
            gte(SessionMessageTable.time_created, since),
            sql`instr(${SessionMessageTable.data}, '"subagent"') > 0`,
          ),
        )
        .orderBy(asc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      const pending = yield* db
        .select({ data: SessionInboxTable.payload, time: SessionInboxTable.time_created })
        .from(SessionInboxTable)
        .where(and(eq(SessionInboxTable.session_id, parentID), eq(SessionInboxTable.type, "synthetic")))
        .orderBy(asc(SessionInboxTable.enqueued_seq))
        .all()
        .pipe(Effect.orDie)
      const found = new Map<string, { readonly time: number; readonly running: boolean }>()
      for (const row of [...delivered, ...pending]) {
        const message = Option.getOrUndefined(decodeCarrier(row.data))
        if (message?.metadata === undefined) continue
        const carried = [
          message.metadata,
          ...(message.metadata.results ?? []).flatMap((result) => result.metadata ?? []),
        ]
        for (const metadata of carried) {
          if (metadata.source !== "subagent" || metadata.childID === undefined) continue
          // The report's own heading (SubagentCompletion.deliver), not what the child said.
          const running = message.text.includes(
            `<background-result kind="subagent" sessionID="${metadata.childID}" state="running"`,
          )
          found.set(metadata.childID, { time: row.time, running })
        }
      }
      return found
    })
    const reportEvidence: SubagentReport.Evidence = {
      unproven: Effect.gen(function* () {
        const since = (yield* Clock.currentTimeMillis) - UNPROVEN_FOR
        const given = new Map(
          (yield* marks(GIVEN)).map((row) => [
            row.key.slice(GIVEN.length),
            Option.getOrUndefined(decodeGiven(row.value)),
          ]),
        )
        return (yield* marks(TOLD)).flatMap((row) => {
          const last = given.get(row.key.slice(TOLD.length))
          const proven = last?.held === true && typeof row.value === "number" && last.seq >= row.value
          if (last?.open !== true && (proven || row.time < since)) return []
          return [SessionSchema.ID.make(row.key.slice(TOLD.length))]
        })
      }),
      holds: (parentID, id) =>
        Effect.gen(function* () {
          if ((yield* SessionInbox.find(db, id)) !== undefined) return true
          // A digest names the messages it folded, pending or delivered. It is younger than what it folds.
          const own = yield* db
            .select({ id: SessionMessageTable.id })
            .from(SessionMessageTable)
            .where(eq(SessionMessageTable.id, id))
            .get()
            .pipe(Effect.orDie)
          if (own) return true
          const folded = yield* db
            .select({ id: SessionMessageTable.id })
            .from(SessionMessageTable)
            .where(
              and(
                eq(SessionMessageTable.session_id, parentID),
                eq(SessionMessageTable.type, "synthetic"),
                sql`instr(${SessionMessageTable.data}, ${id}) > 0`,
              ),
            )
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          if (folded) return true
          const pending = yield* db
            .select({ id: SessionInboxTable.id })
            .from(SessionInboxTable)
            .where(and(eq(SessionInboxTable.session_id, parentID), sql`instr(${SessionInboxTable.payload}, ${id}) > 0`))
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          return pending !== undefined
        }),
      outbox: (childID) =>
        db
          .select({ id: JobTable.notification_id })
          .from(JobTable)
          .where(and(eq(JobTable.child_session_id, childID), ne(JobTable.status, "running")))
          .limit(1)
          .get()
          .pipe(
            Effect.orDie,
            Effect.map((row) => row !== undefined),
          ),
      ended: Effect.fnUntraced(function* (childID, through, after) {
        const idle = yield* lastOf(childID, "idle", through)
        if (!idle) return undefined
        const task = yield* lastOf(childID, "user", through)
        const from = after ?? task?.seq
        return {
          outcome: idle.outcome ?? undefined,
          task: task?.time,
          answers: from === undefined ? [] : yield* answersBetween(childID, from, through),
        }
      }),
      reports: () => {
        const read = new Map<
          SessionSchema.ID,
          { readonly since: number; readonly found: Effect.Success<ReturnType<typeof reportsSince>> }
        >()
        return Effect.fnUntraced(function* (parentID, childID, since) {
          const known = read.get(parentID)
          if (known && known.since <= since) {
            const last = known.found.get(childID)
            return last && last.time >= since ? last : undefined
          }
          const found = yield* reportsSince(parentID, since)
          read.set(parentID, { since, found })
          return found.get(childID)
        })
      },
      due: (sessionID) =>
        Effect.gen(function* () {
          return (yield* SessionDoorbell.peek(db, sessionID)) || (yield* SessionInbox.has(db, sessionID, "input"))
        }),
    }
    // Fork: the Sessions held by `holdStarts`: whether a start was asked for, and the user's prompts from before the hold.
    type Held = { asked: boolean; prompts: ReadonlySet<string> }
    const heldStarts = new Map<SessionSchema.ID, Held>()
    // The report coordinator is built first so the run coordinator's hooks can use it, while its
    // poke and draining dependencies bind late to the coordinator the hooks belong to.
    const holder: {
      coordinator?: SessionRunCoordinator.Coordinator<SessionSchema.ID, SessionRunner.RunError, InterruptReason>
      interrupt?: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
      recheckAll?: () => Effect.Effect<void>
    } = {}
    const userPrompts = (sessionID: SessionSchema.ID) =>
      SessionInbox.list(db, sessionID).pipe(
        Effect.map((items) => items.filter((item) => item.type === "user").map((item) => item.id)),
      )
    const poke = (sessionID: SessionSchema.ID): Effect.Effect<void> =>
      Effect.gen(function* () {
        const coordinator = holder.coordinator
        if (!coordinator) return
        const held = heldStarts.get(sessionID)
        if (held) {
          const starts =
            (yield* coordinator.isActive(sessionID)) ||
            (yield* userPrompts(sessionID)).some((id) => !held.prompts.has(id))
          // Let go while it was read: nothing pokes it after this.
          if (!starts && heldStarts.get(sessionID) === held) {
            held.asked = true
            return
          }
        }
        yield* coordinator.poke(sessionID)
      })
    const wake = (sessionID: SessionSchema.ID) =>
      SessionDoorbell.ring(db, sessionID).pipe(Effect.andThen(poke(sessionID)))
    const holdStarts = Effect.fnUntraced(function* (sessionIDs: Iterable<SessionSchema.ID>) {
      const mine = new Map<SessionSchema.ID, Held>()
      const letGo = Effect.sync(() => {
        const asked = [...mine].flatMap(([sessionID, held]) => (held.asked ? [sessionID] : []))
        for (const sessionID of mine.keys()) heldStarts.delete(sessionID)
        mine.clear()
        return asked
      })
      // The turn the sweep continued may have taken what was written: a bell with nothing behind it starts nothing.
      const start = letGo.pipe(
        Effect.flatMap(
          Effect.forEach(
            (sessionID) =>
              silenceIdle(sessionID).pipe(
                Effect.flatMap((silenced) => (silenced ? Effect.void : poke(sessionID))),
                Effect.ignoreCause({ log: "Warn", message: "Failed to start a held Session" }),
              ),
            { discard: true },
          ),
        ),
      )
      yield* Effect.addFinalizer((exit) => (Exit.hasInterrupts(exit) ? letGo : start))
      for (const sessionID of sessionIDs) {
        if (heldStarts.has(sessionID)) continue
        const held: Held = { asked: false, prompts: new Set() }
        mine.set(sessionID, held)
        heldStarts.set(sessionID, held)
      }
      for (const [sessionID, held] of mine) held.prompts = new Set(yield* userPrompts(sessionID))
      return start
    })
    // A stopped Session keeps a notice for its next task instead of running on it (stop).
    const wakeUnlessStopped = (sessionID: SessionSchema.ID) =>
      stopped(sessionID).pipe(Effect.flatMap((held) => (held ? Effect.void : wake(sessionID))))
    const awaitIdle = (sessionID: SessionSchema.ID) =>
      Effect.suspend<void, never, never>(() =>
        holder.coordinator ? holder.coordinator.awaitIdle(sessionID) : Effect.void,
      )
    const interruptHeld = (sessionID: SessionSchema.ID) =>
      Effect.suspend<boolean, never, never>(() =>
        holder.interrupt ? holder.interrupt(sessionID) : Effect.succeed(false),
      )
    const { stopTree } = SessionStopTree.make(
      {
        inbox: (sessionID) => inbox.list(sessionID),
        cancelInbox: ({ sessionID, inboxID }) =>
          inbox
            .cancel({ sessionID, id: inboxID })
            .pipe(Effect.tap(() => (holder.recheckAll ? holder.recheckAll() : Effect.void))),
        list: (filter) => store.list(filter).pipe(Effect.map((data) => ({ data }))),
        interrupt: interruptHeld,
        wait: awaitIdle,
        active: Effect.suspend<ReadonlySet<SessionSchema.ID>, never, never>(() =>
          holder.coordinator ? holder.coordinator.active : Effect.succeed(new Set<SessionSchema.ID>()),
        ),
      },
      jobs,
    )
    const background = CodeModeJob.make(jobs, yield* SessionSynthetic.make(wakeUnlessStopped), scope)
    const subagentReport = SubagentReport.make({
      store,
      jobs,
      inbox,
      poke,
      ring: (sessionID) => SessionDoorbell.ring(db, sessionID),
      draining: Effect.suspend<ReadonlySet<SessionSchema.ID>, never, never>(() =>
        holder.coordinator ? holder.coordinator.draining : Effect.succeed(new Set<SessionSchema.ID>()),
      ),
      stopped,
      db,
      tasked: (sessionID, afterSeq) => isTasked(db, sessionID, afterSeq),
      answers: (sessionID, afterSeq, open) =>
        Effect.gen(function* () {
          if (open && afterSeq !== undefined)
            return (yield* answersBetween(sessionID, afterSeq)).map((answer) => answer.text)
          const task = yield* db
            .select({ seq: SessionMessageTable.seq })
            .from(SessionMessageTable)
            .where(
              and(
                eq(SessionMessageTable.session_id, sessionID),
                eq(SessionMessageTable.type, "user"),
                afterSeq === undefined ? undefined : gt(SessionMessageTable.seq, afterSeq),
              ),
            )
            .orderBy(asc(SessionMessageTable.seq))
            .limit(1)
            .get()
            .pipe(Effect.orDie)
          if (!task) return []
          return (yield* answersBetween(sessionID, task.seq)).map((answer) => answer.text)
        }),
      given: {
        get: (sessionID) =>
          kv.get(GIVEN + sessionID).pipe(Effect.map((value) => Option.getOrUndefined(decodeGiven(value)))),
        set: (sessionID, given) => kv.set(GIVEN + sessionID, given),
      },
      evidence: reportEvidence,
      scope,
      told: {
        get: (sessionID) =>
          kv.get(TOLD + sessionID).pipe(Effect.map((mark) => (typeof mark === "number" ? mark : undefined))),
        set: (sessionID, seq) => kv.set(TOLD + sessionID, seq),
      },
      active: Effect.suspend<ReadonlySet<SessionSchema.ID>, never, never>(() =>
        holder.coordinator ? holder.coordinator.activeNonStopping : Effect.succeed(new Set<SessionSchema.ID>()),
      ),
      isActive: (sessionID) =>
        Effect.suspend<boolean, never, never>(() =>
          holder.coordinator ? holder.coordinator.isActive(sessionID) : Effect.succeed(false),
        ),
      awaitIdle,
      // SessionExecution is Global-scoped while Flag.Service is Location-scoped; resolve the predicate
      // through the Session's Location. Tests without a Flag location default to the flag off.
      subagentJoinEnabled: SubagentReport.subagentJoinEnabledFor(store, instances),
      pending: (sessionID) => SessionBackground.pendingInbox(db, store, sessionID, { skipIdleNotices: true }),
      holds: SubagentReport.heldByPlugin(instances),
      stopTree,
      interrupt: interruptHeld,
    })
    // One terminal observation of a busy period: the parent's report, committed with the terminal event.
    const settle = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      outcome: Exclude<ReturnType<typeof terminal>, { readonly type: "interrupted"; readonly reason: "shutdown" }>,
    ) {
      // Fork (waiting report): an answer from before this period that the parent never got goes first, before this
      // period's report replaces its record.
      yield* subagentReport.redeliver(sessionID)
      // Claim the Job generation before cancelling it so the settlement commit owns its outbox row.
      const settlement = yield* subagentReport.prepare(sessionID, outcome)
      if (outcome.type === "interrupted") yield* jobs.cancel(sessionID)
      const publish: Effect.Effect<unknown> = publishTerminal(bus, sessionID, outcome, settlement.commit)
      // A claimed Job skips its own persistence. If both publications roll back, save
      // the idle summary, claim release and outbox together without the event.
      const fallback = Effect.fnUntraced(function* (error: unknown) {
        yield* Effect.logError("Failed to publish subagent terminal event", { sessionID, error })
        const time = yield* Clock.currentTimeMillis
        yield* db
          .transaction(
            () =>
              SessionProjector.setIdle(db, sessionID, { outcome: outcome.type, time }).pipe(
                Effect.andThen(() => settlement.commit()),
              ),
            { behavior: "immediate" },
          )
          .pipe(Effect.orDie)
      })
      yield* settlement.mode === "background"
        ? publish.pipe(
            Effect.catchDefect(() => publish.pipe(Effect.delay("100 millis"))),
            Effect.catchDefect(fallback),
          )
        : publish
      // Post-commit delivery is best effort: a retained outbox marker is recovered on the
      // next restart, and a delivery defect must not fail the settled hook.
      yield* settlement.deliver.pipe(Effect.ignoreCause({ log: "Error", message: "Subagent report delivery failed" }))
    })
    // Sessions a `recover` asked to run: their next run's first drain checks the stop mark before running the turn.
    const recovering = new Set<SessionSchema.ID>()
    // A recovered waiting turn's deferred budget charge, carried to each drain of its run until the run settles.
    const onRunnable = new Map<SessionSchema.ID, Effect.Effect<void, StepFailedError>>()
    // Fork (shell-lost-at-restart): recovered turns of Sessions archived at boot, settled as a stop at their first drain.
    const archivedAtBoot = new Set<SessionSchema.ID>()
    holder.recheckAll = () => subagentReport.recheckAll()
    yield* Effect.acquireRelease(
      jobs.onSettled(() => subagentReport.recheckAll()),
      (unsubscribe) => unsubscribe,
    )
    // Stops the Session's background summary without booting an instance that holds none. Forked, so an interrupt
    // never waits on an instance still booting, but only after reading the Session: a removal deletes it next.
    const cancelCompaction = (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        const session = yield* store.get(sessionID)
        if (!session) return
        yield* Effect.gen(function* () {
          if (instances.live && !(yield* instances.live(session))) return
          yield* SessionCompaction.Service.use((compaction) => compaction.cancel(sessionID)).pipe(
            instances.provide(session),
          )
        }).pipe(
          Effect.ignoreCause({ log: "Warn", message: "Failed to stop background compaction" }),
          Effect.forkIn(scope),
        )
      })
    // Why a Session's execution is being interrupted, read from the coordinator once it exists.
    let interruption: (sessionID: SessionSchema.ID) => InterruptReason | undefined = () => undefined
    // Stops a running execution as a user's stop, silencing its doorbell without resuming control work.
    const stop = (sessionID: SessionSchema.ID, reason: InterruptReason) =>
      db
        .transaction(() =>
          Effect.gen(function* () {
            yield* SessionDoorbell.silence(db, sessionID)
            return yield* coordinator.interrupt(sessionID, reason)
          }),
        )
        .pipe(Effect.orDie)
    const drain = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      at: SessionRunner.Position,
    ): Effect.fn.Return<boolean, SessionRunner.RunError> {
      const session = yield* store.get(sessionID)
      if (!session) return yield* Effect.die(new Error(`Session not found: ${sessionID}`))
      const result = yield* Effect.gen(function* () {
        const subagentJoin = Option.match(yield* Effect.serviceOption(Flag.Service), {
          onNone: () => false,
          onSome: (flags) => flags.current().subagent_join.enabled,
        })
        subagentReport.setJoin(sessionID, subagentJoin)
        return yield* SessionRunner.Service.use((runner) =>
          runner.drain({
            sessionID,
            at,
            promotable: "input",
            interruption: () => interruption(sessionID),
            onRunnable: onRunnable.get(sessionID),
            stopReason: (reason) => stop(sessionID, reason),
          }),
        )
      }).pipe(
        Effect.provideServiceEffect(CodeModeJob.Current, background),
        instances.provide(session),
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logError("Failed to drain Session", cause).pipe(Effect.annotateLogs({ sessionID })),
        ),
      )
      return yield* SessionRunner.DrainResult.$match(result, {
        Complete: () => Effect.succeed(false),
        TurnEnded: () => Effect.succeed(true),
        Moved: (result) => drain(sessionID, result.at),
        Reloaded: (result) => drain(sessionID, result.at),
      })
    })
    const coordinator = yield* SessionRunCoordinator.make<SessionSchema.ID, SessionRunner.RunError, InterruptReason>({
      doorbell: {
        ring: (sessionID) => SessionDoorbell.ring(db, sessionID),
        // A bell that rings for another live server's Session is that server's to hear, as its turn ends.
        peek: Effect.fnUntraced(function* (sessionID) {
          if (!(yield* SessionDoorbell.peek(db, sessionID))) return false
          return (yield* SessionOwnership.heldBy(database, sessionID)) === undefined
        }),
        // Serialized with `interrupt`'s transaction, so a stop either precedes the take (and the
        // doorbell is the stop's) or follows it (and the taken work belongs to the stopped intent).
        take: (sessionID, live) =>
          db
            .transaction(() =>
              Effect.suspend(() => (live() ? SessionDoorbell.take(db, sessionID) : Effect.succeed(false))),
            )
            .pipe(Effect.orDie),
      },
      started: (sessionID, force, live, continued) =>
        Effect.gen(function* () {
          // Bind before the started publication yields to SQLite so a cancel arriving during
          // that window still matches this generation.
          const before = yield* jobs.currentGeneration(sessionID)
          const event = yield* bus
            .publish(SessionEvent.Execution.Started, { sessionID }, claimOnCommit(sessionID, force, live, continued))
            .pipe(
              Effect.catchTag("Silenced", () => Effect.succeed("silenced" as const)),
              // No failure of the lifecycle: handed to the coordinator, whose callers hear it.
              Effect.catchTag("Session.OwnedError", (error) => Effect.succeed(error)),
            )
          if (event === "silenced" || event instanceof OwnedError) return event
          const bound = before?.running ? before : yield* jobs.currentGeneration(sessionID)
          subagentReport.started(sessionID, {
            startedSeq: event.durable.seq,
            boundGeneration: bound?.running ? bound.generation : undefined,
          })
          return true
        }).pipe(
          (effect) => logLifecycle(sessionID, effect),
          Effect.flatMap((started) => (started instanceof OwnedError ? Effect.fail(started) : Effect.succeed(started))),
        ),
      // A drain starts on the next turn of the event loop, not inside the wake: loading the history
      // and building the request is one long synchronous stretch (tens to hundreds of ms on a large
      // session), and the events and replies of what woke it (an answer's message, its form closing)
      // would otherwise reach their clients only after it.
      drain: (sessionID, force, continued) =>
        nextTurn.pipe(
          Effect.andThen(
            Effect.gen(function* () {
              // A recovered turn reads the stop mark here, at its first drain, and not before its run starts:
              // a stop that lands before this read is seen, and one after it finds the turn active and
              // interrupts it. Either way the turn settles as the stop's user interruption, never drained.
              if (
                force &&
                recovering.delete(sessionID) &&
                (archivedAtBoot.delete(sessionID) || (yield* stopped(sessionID)))
              ) {
                yield* Effect.suspend(() => holder.coordinator?.interrupt(sessionID, "user") ?? Effect.void)
                return yield* Effect.never
              }
              const at: SessionRunner.Position = continued
                ? { _tag: "Continue", step: 1 }
                : { _tag: "Fresh", forced: force }
              const reach = SessionRunner.reach(at, true, "input")
              const before = yield* SessionInbox.boundary(db, sessionID, reach)
              const exit = yield* drain(sessionID, at).pipe(Effect.exit)
              if (Exit.isFailure(exit) && !Cause.hasInterrupts(exit.cause)) {
                // A failed drain that consumed work can leave a control item or a queued prompt behind
                // with no ring of its own, so settlement would end the busy period and strand it. Ring
                // for it; an untouched head would only repeat what just failed. Serialized with stop
                // in one transaction so a user interrupt that raced the failure cannot be re-rung.
                yield* db
                  .transaction(() =>
                    Effect.gen(function* () {
                      if (interruption(sessionID) !== undefined) return
                      const after = yield* SessionInbox.boundary(db, sessionID, reach)
                      if (
                        SessionInbox.head(before)?.id !== SessionInbox.head(after)?.id &&
                        SessionInbox.drainable(after)
                      )
                        yield* SessionDoorbell.ring(db, sessionID)
                    }),
                  )
                  .pipe(Effect.orDie)
              }
              return yield* exit
            }),
          ),
        ),
      // Fork (turn ends when the model stops): input left at a root's turn end starts its next turn, as the ended
      // execution would have taken it.
      ready: (sessionID) => SessionInbox.has(db, sessionID, "input"),
      silenceIdle,
      // Recheck once a session leaves activeNonStopping so held ancestors waiting on a descendant
      // that emitted no report (e.g. compaction-only or empty wake) do not stay held.
      idle: () => subagentReport.recheckAll(),
      // One terminal observation per busy period, covering every coalesced drain.
      settled: (sessionID, exit, reason) =>
        reportLifecycle(
          sessionID,
          Effect.gen(function* () {
            onRunnable.delete(sessionID)
            const outcome = terminal(exit, reason)
            if (outcome.type === "interrupted" && outcome.reason === "shutdown") {
              subagentReport.clear(sessionID)
              // Shutdown keeps the claim and the running Job row for restart continuity.
              yield* bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: "shutdown" })
              return
            }
            yield* settle(sessionID, outcome)
          }),
        ),
    })
    holder.coordinator = coordinator
    // Fork (shell-lost-at-restart): registered after the coordinator, whose Locations outlive it, so a server's stop is
    // known before it interrupts any call (finalizers run last to first).
    yield* Effect.addFinalizer(() => ShellInflight.stop(jobs))
    // Fork (agent kinds): an external agent's plugin hears that its child stopped, idle or not.
    const releaseExternal = (sessionID: SessionSchema.ID) =>
      store.get(sessionID).pipe(
        Effect.flatMap((session) =>
          session
            ? ExternalAgent.Service.use((agents) => agents.release(sessionID)).pipe(instances.provide(session))
            : Effect.void,
        ),
        Effect.ignoreCause({ log: "Warn", message: "External agent release failed" }),
      )

    interruption = coordinator.interruption
    const interrupt: Interface["interrupt"] = (sessionID, options) =>
      Effect.gen(function* () {
        const { interrupted, resumable } = yield* db
          .transaction(() =>
            Effect.gen(function* () {
              // `resume` checks the control boundary to decide whether to ring. Once rung, the
              // boolean doorbell drains queued prompts in order after the control work finishes.
              const next = options?.resume ? yield* SessionInbox.boundary(db, sessionID, "control") : undefined
              const resumable = next?._tag === "Control" || next?._tag === "Promote"
              // Another live server's Session keeps its bell: its turn is not this server's to stop.
              if ((yield* SessionOwnership.heldBy(database, sessionID)) === undefined)
                yield* SessionDoorbell.silence(db, sessionID)
              if (resumable) yield* SessionDoorbell.ring(db, sessionID)
              return { interrupted: yield* coordinator.interrupt(sessionID, "user"), resumable }
            }),
          )
          .pipe(Effect.orDie)
        // An interrupted execution starts the successor when it settles. Otherwise the Session
        // was idle, settling or already stopping: poke it so the ring is heard.
        if (resumable) yield* coordinator.poke(sessionID)
        // A background summary outlives the turn that started it, so stop it even when the Session is idle.
        yield* cancelCompaction(sessionID)
        return interrupted
      })
    holder.interrupt = (sessionID) => interrupt(sessionID)
    return Service.of({
      active: coordinator.active,
      isActive: coordinator.isActive,
      interrupt,
      // New work ends a stop: the mark goes before the run starts, so its period reports as any other.
      resume: (sessionID, options) =>
        kv.remove(STOPPED + sessionID).pipe(Effect.andThen(coordinator.run(sessionID, options))),
      // Only a run's first drain consumes the flag (see `drain`). One left by a recover that joined a running
      // period is read by the next run's first drain, after a resume removed the mark or as the stop it is.
      recover: (sessionID, recovery) =>
        Effect.sync(() => {
          recovering.add(sessionID)
          if (recovery?.onRunnable) onRunnable.set(sessionID, recovery.onRunnable)
          if (recovery?.archived) archivedAtBoot.add(sessionID)
        }).pipe(
          // A recovered turn continues: queued prompts stay parked until it ends (upstream's `continued`).
          Effect.andThen(coordinator.run(sessionID, { continued: true })),
          // A stop that settled the recovered turn is its outcome, not an interruption of the caller.
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? recovery?.archived
                ? Effect.void
                : Effect.flatMap(stopped(sessionID), (mark) => (mark ? Effect.void : Effect.failCause(cause)))
              : Effect.failCause(cause),
          ),
        ),
      wake,
      poke,
      holdStarts,
      awaitIdle: coordinator.awaitIdle,
      stop: (sessionID) =>
        Effect.gen(function* () {
          // Marked first: a notice its cancelled work admits, or a report of its own subagents, must not wake it.
          yield* kv.set(STOPPED + sessionID, true)
          yield* jobs.cancelOwned(sessionID)
          // The doorbell goes quiet with the interrupt, atomically, as `interrupt`'s does: nothing rung so far revives it.
          const interrupted = yield* stop(sessionID, "user")
          yield* coordinator.awaitIdle(sessionID)
          // Fork (quiet reports): an idle child whose Job a quiet period left open settles as the stop's cancelled report.
          if (!interrupted && subagentReport.waiting(sessionID))
            yield* reportLifecycle(sessionID, settle(sessionID, { type: "interrupted", reason: "user" }))
          // Fork (waiting report): a stop ends an open task no Job stands for too.
          yield* subagentReport.close(sessionID)
          yield* releaseExternal(sessionID)
          return interrupted
        }),
      stopped,
      reported: subagentReport.wait,
      silenceIdle,
      recheckSubagent: (sessionID, options) =>
        subagentReport
          .recheck(sessionID, options)
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("Failed to recheck held subagent", { sessionID, cause }).pipe(Effect.asVoid),
            ),
          ),
      recheckSubagentReports: () => subagentReport.recheckAll(),
      redeliverSubagentReports: () =>
        subagentReport
          .reconcile()
          .pipe(
            Effect.ignoreCause({ log: "Warn", message: "Failed to look for undelivered subagent answers" }),
            Effect.forkIn(scope),
            Effect.asVoid,
          ),
      restoreHeldSubagent: (sessionID, afterSeq) => subagentReport.restoreHeld(sessionID, afterSeq),
      cancelIdleSubagent: (sessionID, stop, options) =>
        subagentReport
          .cancelIdle(sessionID, stop, options.report)
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("Failed to cancel held subagent", { sessionID, cause }).pipe(Effect.asVoid),
            ),
          ),
    })
  }),
)

/** Publishes the terminal event with the settlement's atomic commit. */
function publishTerminal(
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  outcome: ReturnType<typeof terminal>,
  commit: (seq: number) => Effect.Effect<void>,
) {
  if (outcome.type === "succeeded") return bus.publish(SessionEvent.Execution.Succeeded, { sessionID }, { commit })
  if (outcome.type === "interrupted") {
    return bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: outcome.reason }, { commit })
  }
  return bus.publish(SessionEvent.Execution.Failed, { sessionID, error: outcome.error }, { commit })
}

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [SessionStore.node, Instance.node, Bus.node, Database.node, Job.node, SessionInbox.node, KV.node],
})

/** Low-level compatibility layer for callers that only need durable Session recording. */
export const noopLayer = Layer.succeed(
  Service,
  Service.of({
    active: Effect.succeed(new Set()),
    isActive: () => Effect.succeed(false),
    resume: () => Effect.void,
    recover: () => Effect.void,
    wake: () => Effect.void,
    poke: () => Effect.void,
    interrupt: () => Effect.succeed(false),
    awaitIdle: () => Effect.void,
    stop: () => Effect.succeed(false),
    stopped: () => Effect.succeed(false),
    silenceIdle: () => Effect.succeed(false),
  }),
)
