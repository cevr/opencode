export * as SubagentReport from "./subagent-report.js"

import { Automation } from "@opencode/schema/automation"
import { CodeModeAgents } from "../../codemode/agents.js"
import { Clock, Deferred, Effect, Result } from "effect"
import type { Bus } from "../../bus.js"
import type { Database } from "../../database/database.js"
import type { Job } from "../../job.js"
import { SessionAdmission } from "../admission.js"
import { SessionBackground } from "../background.js"
import { SessionInbox } from "../inbox.js"
import { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import type { SessionStore } from "../store.js"
import { SubagentCompletion } from "../subagent-completion.js"

export type Outcome =
  | { readonly type: "succeeded" }
  | { readonly type: "failed"; readonly error: { readonly message: string } }
  | { readonly type: "interrupted"; readonly reason: "user" | "shutdown" }

export type Period = {
  readonly startedSeq: number
  readonly boundGeneration?: number
}

export type Deps = {
  readonly store: Pick<SessionStore.Interface, "get" | "lastAssistantAfter" | "release">
  readonly jobs: Job.Interface
  readonly inbox: Inbox
  readonly wake: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly draining: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  /**
   * Whether the Session was stopped (`SessionExecution.stop`) and not given work since. A stopped child reports to
   * its parent only what a Job promised (the stop's own cancelled settlement), and a report does not wake it.
   */
  readonly stopped: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /**
   * Fork (synthetic-archived): the database the report's admission decides in (SessionAdmission): the parent is woken
   * inside the admitting transaction, and an archived parent holds the report without a wake. Without it, upstream's
   * wake after the admission.
   */
  readonly db?: Database.Interface["db"]
  /**
   * Fork (quiet reports): whether the Session was given a new task (a user message) after `afterSeq`.
   * A child that already reported, with no Job to report, reports a later period with no new task since that report
   * (woken only by its own work's notices, or resumed by a restart) to no one.
   * Absent, every period counts as a task.
   */
  readonly tasked?: (sessionID: SessionSchema.ID, afterSeq: number) => Effect.Effect<boolean>
  /**
   * Fork (report after cancel): the child's durable report mark, the seq of the terminal event whose report its parent
   * was last given (r2: or of the last period settled as not its parent's to hear). `set` runs inside that terminal's commit (pure SQL), so the mark and the report's outbox row commit
   * together and a restart reads what the parent was given. Absent, a mark kept in memory.
   */
  /**
   * Fork (report after cancel r2): the text of each answer the child gave to the task its parent has not yet been
   * answered on, in order: from the first task (a user message) after `afterSeq` (the report mark: the period last
   * reported, or settled as not its parent's to hear), or from its first task when it has none. An answer is a finished reply that called no tool; one without text is left out. Absent, a
   * report carries its period's last answer only.
   */
  readonly answers?: (sessionID: SessionSchema.ID, afterSeq: number | undefined) => Effect.Effect<ReadonlyArray<string>>
  readonly told?: {
    readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<number | undefined>
    readonly set: (sessionID: SessionSchema.ID, seq: number) => Effect.Effect<void>
  }
}

/** Narrow inbox admission so delivery does not depend on the full lifecycle service shape. */
export type Inbox = {
  readonly admit: (request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: SessionInbox.Item
    readonly commit?: Bus.PublishOptions["commit"]
  }) => Effect.Effect<unknown, SessionInbox.LifecycleConflict>
}

/** Fork (report after cancel r2): what separates the turns of one report: a blank line. */
export const ANSWER_JOIN = "\n\n"

type PostCommit =
  | { readonly type: "none" }
  | { readonly type: "cleanup"; readonly notificationID: SessionMessage.ID }
  | { readonly type: "deliver"; readonly report: Job.SubagentOutboxReport }

export const make = (deps: Deps) => {
  const periods = new Map<SessionSchema.ID, Period>()

  const started = (sessionID: SessionSchema.ID, period: Period) => {
    periods.set(sessionID, period)
  }

  const clear = (sessionID: SessionSchema.ID) => {
    periods.delete(sessionID)
  }

  // Fork (report after cancel): where the parent was last given a report, durable when the execution gives a store.
  const toldInMemory = new Map<SessionSchema.ID, number>()
  const told = deps.told ?? {
    get: (sessionID: SessionSchema.ID) => Effect.sync(() => toldInMemory.get(sessionID)),
    set: (sessionID: SessionSchema.ID, seq: number) => Effect.sync(() => void toldInMemory.set(sessionID, seq)),
  }
  /**
   * Fork (report after cancel): whether the child owes its parent a report: it was never reported, or was given a task
   * after its last report. Every task is answered once, whichever period ends it: a period that ends with its own work
   * still running (withheld) leaves the task owed for the period that ends after that work, a cancelled report does not
   * cover a task given after it, and a period woken only by notices or a restart, after the report, owes nothing.
   */
  const owed = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const mark = yield* told.get(sessionID)
    return mark === undefined || deps.tasked === undefined || (yield* deps.tasked(sessionID, mark))
  })
  // Fork (quiet reports): children whose Job a quiet period kept open, until a later period reports.
  const waiting = new Map<SessionSchema.ID, Deferred.Deferred<void>>()
  const wait = (sessionID: SessionSchema.ID) =>
    Effect.suspend(() => {
      const done = waiting.get(sessionID)
      return done ? Deferred.await(done) : Effect.void
    })
  const release = (sessionID: SessionSchema.ID) =>
    Effect.suspend(() => {
      const done = waiting.get(sessionID)
      waiting.delete(sessionID)
      return done ? Deferred.succeed(done, undefined) : Effect.void
    })

  const resolveBody = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    outcome: Exclude<Outcome, { readonly type: "interrupted"; readonly reason: "shutdown" }>,
    startedSeq: number | undefined,
    mode: "background" | "none",
  ): Effect.fn.Return<{ readonly status: Exclude<Job.Status, "running">; readonly body: string } | undefined> {
    if (outcome.type === "failed") return { status: "error", body: outcome.error.message }
    if (outcome.type === "interrupted") return { status: "cancelled", body: "Subagent cancelled" }
    // Fork (report after cancel r2): every unreported answer of the task, so an answer withheld while the child's own
    // work ran is not replaced by what its end's notice drew. One answer reads as before.
    if (deps.answers) {
      const turns = yield* deps.answers(sessionID, yield* told.get(sessionID))
      if (turns.length > 0) return { status: "completed", body: turns.join(ANSWER_JOIN) }
    }
    // A corrupt message row must not abort the release or skip the outbox row.
    const assistant = yield* deps.store.lastAssistantAfter({ sessionID, afterSeq: startedSeq }).pipe(Effect.result)
    if (Result.isFailure(assistant)) return { status: "error", body: assistant.failure.message }
    if (assistant.success !== undefined) {
      return { status: "completed", body: SubagentCompletion.text(assistant.success) }
    }
    // An empty wake or control-only period has no result to report unless a Job promised one.
    if (mode === "background") return { status: "completed", body: SubagentCompletion.NO_TEXT }
    return undefined
  })

  const hasInactiveWorkerAncestor = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const seen = new Set<SessionSchema.ID>()
    let current: SessionSchema.ID | undefined = sessionID
    while (current !== undefined && !seen.has(current)) {
      seen.add(current)
      if (CodeModeAgents.isStopping(current)) return true
      const session: SessionSchema.Info | undefined = yield* deps.store.get(current)
      if (!session) return false
      if (CodeModeAgents.isClosedWorker(session.id, session.metadata)) return true
      current = session.parentID
    }
    return false
  })

  const deliverReport = Effect.fnUntraced(function* (report: Job.SubagentOutboxReport) {
    const parentID = report.recovery.parentSessionID
    if (
      !(yield* deps.store.get(parentID)) ||
      CodeModeAgents.isStopping(report.recovery.childSessionID) ||
      (yield* hasInactiveWorkerAncestor(parentID))
    ) {
      yield* deps.jobs.completeBackground(report.notificationID)
      return
    }
    const wakeParent = (id: SessionSchema.ID) =>
      deps.stopped(id).pipe(Effect.flatMap((held) => (held ? Effect.void : deps.wake(id))))
    const db = deps.db
    const parentSession = yield* deps.store.get(parentID)
    const delivered = yield* SubagentCompletion.deliver(
      {
        synthetic: (notice) => {
          const id = notice.id ?? report.notificationID
          const decide =
            db &&
            SessionAdmission.commit({
              db,
              store: deps.store,
              sessionID: notice.sessionID,
              inputID: id,
              rule: SessionAdmission.rule("subagent"),
            })
          return deps.inbox.admit({
            id,
            sessionID: notice.sessionID,
            item: {
              type: "synthetic",
              payload: SessionInbox.SyntheticPayload.make({
                text: notice.text,
                description: notice.description,
                metadata: notice.metadata,
              }),
              // Fork (root turn stays short): a child's report waits for a root parent's turn to end.
              delivery: parentSession ? SessionInbox.backgroundDelivery(parentSession) : "steer",
            },
            commit: decide,
          })
        },
      },
      deps.jobs,
      report,
    ).pipe(
      Effect.as(true),
      // Retain the outbox row: the conflict proves the notification ID is already
      // owned elsewhere, so deleting it would lose the report without admitting anything.
      Effect.catchTag("SessionInbox.LifecycleConflict", (conflict) =>
        Effect.logWarning("Subagent report notification ID conflicted in parent inbox", {
          childSessionID: report.recovery.childSessionID,
          parentSessionID: parentID,
          notificationID: report.notificationID,
          conflict,
        }).pipe(Effect.as(false)),
      ),
      // The parent may be deleted in the microsecond after the read above, which surfaces as a
      // foreign-key defect from admission. Treat a missing parent as acknowledged work.
      Effect.catchDefect((defect) =>
        deps.store
          .get(parentID)
          .pipe(
            Effect.flatMap((parent) =>
              parent === undefined
                ? deps.jobs.completeBackground(report.notificationID).pipe(Effect.as(false))
                : Effect.die(defect),
            ),
          ),
      ),
    )
    if (!delivered) return
    if (db) {
      // Rung once the report is committed (a retried outbox row's too), under the same rule, for its row only: one held by
      // an archived parent, or already taken, rings nothing.
      yield* SessionAdmission.ring({
        db,
        store: deps.store,
        sessionID: parentID,
        wake: wakeParent,
        inputID: report.notificationID,
      })
      return
    }
    const parent = yield* deps.store.get(parentID)
    if (parent && !parent.revert && !(yield* deps.stopped(parentID)) && !(yield* hasInactiveWorkerAncestor(parentID)))
      yield* deps.wake(parentID)
  })

  /**
   * Fork (report withheld): tells the parent once, without a report and without waking it (held, SessionInbox.HELD_SOURCE), that its child ended its
   * turn with its own background work still running: who, since when, and on what, so it can end that work or the child.
   */
  const tellWaiting = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    child: SessionSchema.Info | undefined,
    period: Period | undefined,
    outstanding: ReadonlyArray<SessionBackground.OutstandingItem>,
  ) {
    if (!child?.parentID || Automation.isRunSession(sessionID)) return
    if (CodeModeAgents.sessionMarker(sessionID, child.metadata) !== undefined) return
    if (yield* deps.stopped(sessionID)) return
    // Only a period that ended with an answer of its own has a turn end to tell: a notice-only one would say nothing.
    const answer = yield* deps.store.lastAssistantAfter({ sessionID, afterSeq: period?.startedSeq }).pipe(Effect.result)
    if (Result.isFailure(answer) || answer.success === undefined) return
    const id = SessionMessage.ID.create()
    const now = yield* Clock.currentTimeMillis
    yield* deps.inbox
      .admit({
        id,
        sessionID: child.parentID,
        item: {
          type: "synthetic",
          payload: SessionInbox.SyntheticPayload.make({
            text: SubagentCompletion.waiting(sessionID, child.title ?? "Subagent", now, outstanding),
            description: child.title ?? "Subagent",
            metadata: {
              // Fork (held notices): held input (SessionInbox.HELD_SOURCE): it starts no turn and steers none, and rides
              // with the parent's next turn other input starts, unless this child's own news supersedes it first.
              source: SessionInbox.HELD_SOURCE,
              childID: sessionID,
              agent: child.agent ?? "subagent",
              state: "waiting",
            },
          }),
          delivery: "steer",
        },
        commit: deps.db
          ? SessionAdmission.commit({
              db: deps.db,
              store: deps.store,
              sessionID: child.parentID,
              inputID: id,
              rule: SessionAdmission.rule("subagent"),
            })
          : undefined,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to tell a parent its child ends its turn waiting", {
            childSessionID: sessionID,
            cause,
          }),
        ),
      )
  })

  const prepare = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    outcome: Exclude<Outcome, { readonly type: "interrupted"; readonly reason: "shutdown" }>,
  ) {
    const period = periods.get(sessionID)
    periods.delete(sessionID)
    const initial = yield* deps.store.get(sessionID)
    const outstanding = () =>
      initial?.parentID
        ? deps.draining.pipe(
            Effect.flatMap((draining) => SessionBackground.outstanding(deps.jobs, deps.store, sessionID, draining)),
          )
        : Effect.succeed([])
    let running = yield* outstanding()
    // Fork (quiet reports): a period that ends with the child's own background work still running reports nothing.
    // Its Job stays open (SubagentJob waits on `wait`), so the child reports once, when a period ends with nothing
    // outstanding. A shell started detached holds nothing back: the report lists it as still running.
    if (outcome.type === "succeeded" && running.some((item) => !(item.kind === "shell" && item.detached === true))) {
      if ((yield* deps.jobs.currentGeneration(sessionID))?.running && !waiting.has(sessionID))
        waiting.set(sessionID, yield* Deferred.make<void>())
      return {
        commit: () => deps.store.release(sessionID),
        // Fork (report withheld): the parent hears once that the child waits, so a command nothing ends cannot leave it
        // silent for as long as that command lives. Not a report, and no wake: the notice waits for the parent's next
        // turn (a working child stays quiet to its parent), and the report still comes from the period that ends after
        // the work does.
        deliver: tellWaiting(sessionID, initial, period, running),
      }
    }
    let reaped: ReadonlyArray<SessionBackground.OutstandingItem> = []
    // Fork (subagent end closes shell jobs): a child that reports leaves no background shell of its own running but
    // one started detached: a failed turn reports while one runs, and is never to report again. Each is ended, its row
    // closed, untold, and the report names it. (A cut child's shell runs on: its end drives the child's next report.)
    if (
      outcome.type === "failed" &&
      initial?.parentID &&
      !Automation.isRunSession(sessionID) &&
      CodeModeAgents.sessionMarker(sessionID, initial.metadata) === undefined &&
      running.some((item) => item.kind === "shell" && item.sessionID === sessionID && item.detached !== true)
    ) {
      yield* deps.jobs.cancelOwned(sessionID, { reap: true })
      const before = running
      running = yield* outstanding()
      const still = new Set(running.flatMap((item) => (item.kind === "shell" ? [item.shellID] : [])))
      reaped = before.filter((item) => item.kind === "shell" && item.sessionID === sessionID && !still.has(item.shellID))
    }
    const jobState = yield* deps.jobs.prepareSubagentReport(sessionID, period?.boundGeneration)
    // Claimed (or not the Job's to report): the open Job may settle now.
    yield* release(sessionID)
    // An automation run's child or a Code Mode agent() child finishes quietly; only a follow-up the parent sent through a Job reports back.
    // A stopped child's later periods, woken by its owner or a stray notice, are not its parent's to hear.
    // Fork (quiet reports): nor are a child's periods after its report that carry no new task since it, only its own
    // notices or a restart's resume (report after cancel: also after a cancelled report, and across a restart).
    if (
      jobState.mode === "none" &&
      (!initial?.parentID ||
        Automation.isRunSession(sessionID) ||
        CodeModeAgents.sessionMarker(sessionID, initial.metadata) !== undefined ||
        (yield* deps.stopped(sessionID)) ||
        !(yield* owed(sessionID)))
    ) {
      return {
        // Fork (report after cancel r2): a child's period its parent is not to hear is settled all the same: the next
        // report carries only answers to tasks given after it.
        commit: (seq: number) =>
          deps.store
            .release(sessionID, period?.startedSeq)
            .pipe(Effect.andThen(initial?.parentID ? told.set(sessionID, seq) : Effect.void)),
        deliver: Effect.void,
      }
    }
    const box: { postCommit: PostCommit } = { postCommit: { type: "none" } }

    // Runs inside Bus.publish's BEGIN IMMEDIATE transaction: pure flat db.* + Clock only.
    // Never touch Job's SynchronizedRef or open a nested transaction here.
    const commit = (seq: number) =>
      Effect.gen(function* () {
        box.postCommit = { type: "none" }
        yield* deps.store.release(sessionID, period?.startedSeq)
        const child = yield* deps.store.get(sessionID)
        const parent = child?.parentID ? yield* deps.store.get(child.parentID) : undefined
        if (
          !child?.parentID ||
          !parent ||
          CodeModeAgents.isStopping(sessionID) ||
          (yield* hasInactiveWorkerAncestor(parent.id))
        ) {
          if (jobState.mode === "background") {
            yield* deps.jobs.deleteBackgroundRow(jobState.notificationID)
            box.postCommit = { type: "cleanup", notificationID: jobState.notificationID }
          }
          return
        }
        const resolved = yield* resolveBody(sessionID, outcome, period?.startedSeq, jobState.mode)
        if (!resolved) return
        const recovery =
          jobState.mode === "background"
            ? jobState.recovery
            : {
                kind: "subagent" as const,
                parentSessionID: child.parentID,
                childSessionID: child.id,
                agent: child.agent ?? "subagent",
                description: child.title ?? "Subagent",
              }
        const report: Job.SubagentOutboxReport = {
          notificationID: jobState.mode === "background" ? jobState.notificationID : SessionMessage.ID.create(),
          recovery: { ...recovery, outstanding: running, ...(reaped.length > 0 ? { ended: reaped } : {}) },
          status: resolved.status,
          ...(resolved.status === "completed" ? { output: resolved.body } : { error: resolved.body }),
          ...(jobState.mode === "background" ? { startedAt: jobState.startedAt } : {}),
        }
        yield* deps.jobs.recordSubagentReport(report)
        // Fork (report after cancel): the parent is given this period's report: a task after it is owed a new one.
        yield* told.set(sessionID, seq)
        box.postCommit = { type: "deliver", report }
      })

    const deliver = Effect.uninterruptible(
      Effect.suspend(() => {
        const current = box.postCommit
        if (current.type === "none") return Effect.void
        if (current.type === "cleanup") return deps.jobs.completeBackground(current.notificationID)
        return deliverReport(current.report)
      }),
    )

    return { commit, deliver }
  })

  return { started, clear, prepare, wait, waiting: (sessionID: SessionSchema.ID) => waiting.has(sessionID) }
}
