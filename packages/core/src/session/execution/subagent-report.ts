export * as SubagentReport from "./subagent-report.js"

import { Automation } from "@opencode/schema/automation"
import { CodeModeAgents } from "../../codemode/agents.js"
import { Cause, Clock, Deferred, Effect, Option, Result } from "effect"
import type { Bus } from "../../bus.js"
import type { Database } from "../../database/database.js"
import { Flag } from "../../flag.js"
import type { Instance } from "../../instance/service.js"
import type { Job } from "../../job.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { Service as PluginService } from "../../plugin/service.js"
import { SessionAdmission } from "../admission.js"
import { SessionBackground } from "../background.js"
import { SessionDoorbell } from "../doorbell.js"
import { NotFoundError } from "../error.js"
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
  readonly subagentJoin?: boolean
}

export type Deps = {
  readonly store: Pick<SessionStore.Interface, "get" | "lastAssistantAfter" | "turnFinalAssistantsAfter" | "release">
  readonly jobs: Job.Interface
  readonly inbox: Inbox
  /** Starts the parent's drain if its doorbell rings; the report's admission already rang it. */
  readonly poke: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Rings the Session's durable doorbell for its own pending inbox work. */
  readonly ring?: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Sessions genuinely draining: owned and not stopping, excluding settlement windows. */
  readonly draining: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  /** Non-stopping active executions, including their settlement window; defaults to draining. */
  readonly active?: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  /** Whether this process still owns an execution (including settlement) for the Session. */
  readonly isActive: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /** Resolves once this process owns no active execution for the Session. */
  readonly awaitIdle?: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Location-provided flag predicate; omitted in tests defaults to false. */
  readonly subagentJoinEnabled?: (
    session: SessionSchema.ID | SessionSchema.Info,
    options?: { readonly requireLive?: boolean },
  ) => Effect.Effect<boolean>
  /** Pending promotable inbox prompts in a Session's subtree; omitted in tests defaults to empty. */
  readonly pending?: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<SessionBackground.PendingInbox>>
  /**
   * Whether the Session was stopped (`SessionExecution.stop`) and not given work since. A stopped child reports to
   * its parent only what a Job promised (the stop's own cancelled settlement), and a report does not wake it.
   */
  readonly stopped?: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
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
  /**
   * Fork (plugin holds): whether a plugin of the parent's Location holds this report ({@link heldByPlugin}): it is
   * admitted as held input (SessionInbox.holding), rings nothing and is read at the parent's next turn. Never fails
   * and always answers. Absent, no report is held.
   */
  readonly holds?: (parent: SessionSchema.Info, report: Job.SubagentOutboxReport) => Effect.Effect<boolean>
  readonly told?: {
    readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<number | undefined>
    readonly set: (sessionID: SessionSchema.ID, seq: number) => Effect.Effect<void>
  }
}

/** Resolves the subagent_join flag through the Session's Location. */
export const subagentJoinEnabledFor = (
  store: Pick<SessionStore.Interface, "get">,
  instances: Pick<Instance.Interface, "provide" | "live">,
) =>
  Effect.fnUntraced(function* (
    sessionOrID: SessionSchema.ID | SessionSchema.Info,
    options?: { readonly requireLive?: boolean },
  ) {
    const session = typeof sessionOrID === "string" ? yield* store.get(sessionOrID) : sessionOrID
    if (!session) return false
    if (options?.requireLive && instances.live) {
      const live = yield* instances.live(session).pipe(Effect.catchDefect(() => Effect.succeed(false)))
      if (!live) return false
    }
    return yield* Flag.Service.use((flags) => Effect.succeed(flags.current().subagent_join.enabled)).pipe(
      instances.provide(session),
      Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(false)),
      Effect.catchDefect(() => Effect.succeed(false)),
    )
  })

/** How long a report waits for the plugins' answer before it wakes its parent as without one. */
export const HOLD_ANSWER_WITHIN = "5 seconds"

/**
 * Fork (plugin holds): asks the plugins of the parent's Location, through `experimental.subagent.report`, whether to
 * hold a report. Only the answer "held" holds it: no hook, another answer, a hook that throws and one that does not
 * answer in {@link HOLD_ANSWER_WITHIN} all leave it to wake its parent. The hooks run in a fiber of their own, since a
 * delivery cannot be interrupted: a stuck one is abandoned, and what it sets later is not read.
 */
export const heldByPlugin =
  (instances: Pick<Instance.Interface, "provide">) =>
  (parent: SessionSchema.Info, report: Job.SubagentOutboxReport): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<boolean>()
      const ask = Effect.gen(function* () {
        const hooks = yield* Effect.serviceOption(PluginHooks.Service)
        if (Option.isNone(hooks)) return false
        const plugins = yield* Effect.serviceOption(PluginService)
        if (Option.isSome(plugins)) yield* plugins.value.awaitActivation
        if (!(yield* hooks.value.has("session", "experimental.subagent.report"))) return false
        const event = yield* hooks.value.trigger("session", "experimental.subagent.report", {
          sessionID: parent.id,
          childID: report.recovery.childSessionID,
          report: {
            id: report.notificationID,
            agent: report.recovery.agent,
            description: report.recovery.description,
            status: report.status,
            text: report.output ?? report.error ?? "",
          },
        })
        return event.answer === "held"
      }).pipe(
        instances.provide(parent),
        Effect.catchCause((cause) =>
          Effect.logWarning("subagent report hook failed", { sessionID: parent.id, cause: Cause.pretty(cause) }).pipe(
            Effect.as(false),
          ),
        ),
        Effect.flatMap((held) => Deferred.succeed(answer, held)),
        Effect.interruptible,
      )
      const asking = yield* Effect.forkDetach(ask)
      const bound = yield* Effect.sleep(HOLD_ANSWER_WITHIN).pipe(
        Effect.andThen(Deferred.succeed(answer, false)),
        Effect.interruptible,
        Effect.forkDetach,
      )
      const held = yield* Deferred.await(answer)
      yield* Effect.sync(() => {
        asking.interruptUnsafe()
        bound.interruptUnsafe()
      })
      return held
    })

/**
 * The single isolated branch point for failed-turn holding: today only a succeeded turn holds
 * its report, while a failed or cancelled turn reports immediately. Change this predicate to
 * hold those too without touching the rest of the defer/recheck flow.
 */
export const shouldHoldOutcome = (outcome: Outcome): boolean => outcome.type === "succeeded"

/** Narrow inbox admission so delivery does not depend on the full lifecycle service shape. */
export type Inbox = {
  readonly admit: (request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: SessionInbox.Item
    readonly commit?: Bus.PublishOptions["commit"]
    readonly wake?: boolean
  }) => Effect.Effect<unknown, SessionInbox.LifecycleConflict | NotFoundError>
}

/** Fork (report after cancel r2): what separates the turns of one report: a blank line. */
export const ANSWER_JOIN = "\n\n"

type SettleOutcome = Exclude<Outcome, { readonly type: "interrupted"; readonly reason: "shutdown" }>

type Held = {
  readonly startedSeq: number | undefined
  readonly boundGeneration: number | undefined
  readonly outcome: SettleOutcome
}

type PostCommit =
  | { readonly type: "none" }
  | { readonly type: "cleanup"; readonly notificationID: SessionMessage.ID }
  | { readonly type: "deliver"; readonly report: Job.SubagentOutboxReport }

const buildReport = (
  jobState: Job.SubagentReportState,
  recovery: Extract<Job.Recovery, { kind: "subagent" }>,
  resolved: { readonly status: Exclude<Job.Status, "running">; readonly body: string },
  outstanding: ReadonlyArray<SessionBackground.OutstandingItem>,
): Job.SubagentOutboxReport => ({
  notificationID: jobState.mode === "background" ? jobState.notificationID : SessionMessage.ID.create(),
  recovery: { ...recovery, outstanding },
  status: resolved.status,
  ...(resolved.status === "completed" ? { output: resolved.body } : { error: resolved.body }),
  ...(jobState.mode === "background" ? { startedAt: jobState.startedAt } : {}),
})

export const make = (deps: Deps) => {
  const stopped = deps.stopped ?? (() => Effect.succeed(false))
  const periods = new Map<SessionSchema.ID, Period>()
  const held = new Map<SessionSchema.ID, Held>()
  const finishing = new Set<SessionSchema.ID>()
  const pendingRechecks = new Set<SessionSchema.ID>()
  let settledVersion = 0
  const joinEnabled = (session: SessionSchema.ID | SessionSchema.Info, options?: { readonly requireLive?: boolean }) =>
    deps.subagentJoinEnabled ? deps.subagentJoinEnabled(session, options) : Effect.succeed(false)
  const pendingFor = (sessionID: SessionSchema.ID) =>
    deps.pending ? deps.pending(sessionID) : Effect.succeed([] as ReadonlyArray<SessionBackground.PendingInbox>)
  const blockingFor = (sessionID: SessionSchema.ID) =>
    SessionBackground.blocking(sessionID, {
      jobs: deps.jobs,
      store: deps.store,
      pending: pendingFor,
      active: deps.active ?? deps.draining,
    })

  const started = (sessionID: SessionSchema.ID, period: Period) => {
    periods.set(sessionID, period)
  }

  const setJoin = (sessionID: SessionSchema.ID, subagentJoin: boolean) => {
    const period = periods.get(sessionID)
    if (period) periods.set(sessionID, { ...period, subagentJoin })
  }

  const clear = (sessionID: SessionSchema.ID) => {
    periods.delete(sessionID)
    held.delete(sessionID)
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
    outcome: SettleOutcome,
    startedSeq: number | undefined,
    mode: "background" | "none",
    join: boolean,
  ): Effect.fn.Return<{ readonly status: Exclude<Job.Status, "running">; readonly body: string } | undefined> {
    if (outcome.type === "failed") return { status: "error", body: outcome.error.message }
    if (outcome.type === "interrupted") return { status: "cancelled", body: "Subagent cancelled" }
    if (join) {
      // A corrupt message row must not abort the release or skip the outbox row.
      const assistants = yield* deps.store
        .turnFinalAssistantsAfter({ sessionID, afterSeq: startedSeq })
        .pipe(Effect.result)
      if (Result.isFailure(assistants)) return { status: "error", body: assistants.failure.message }
      if (assistants.success.length > 0) {
        // Without a start boundary (e.g. a cursorless row restored on restart), avoid replaying the whole session.
        const selected = startedSeq === undefined ? assistants.success.slice(-1) : assistants.success
        return { status: "completed", body: SubagentCompletion.texts(selected) }
      }
      if (mode === "background") return { status: "completed", body: SubagentCompletion.NO_TEXT }
      return undefined
    }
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

  const deliverReport = Effect.fnUntraced(function* (
    report: Job.SubagentOutboxReport,
    join: boolean,
    options?: { readonly poke?: boolean },
  ) {
    const parentID = report.recovery.parentSessionID
    // The parent while the report is still owed to it; one owed to nobody is acknowledged without an admission.
    const owedTo = Effect.gen(function* () {
      const parent = yield* deps.store.get(parentID)
      if (
        parent &&
        !CodeModeAgents.isStopping(report.recovery.childSessionID) &&
        !(yield* hasInactiveWorkerAncestor(parentID))
      )
        return parent
      yield* deps.jobs.completeBackground(report.notificationID)
      return undefined
    })
    const asked = yield* owedTo
    if (!asked) return
    const unhold = Effect.gen(function* () {
      const info = yield* deps.jobs.get(report.recovery.childSessionID)
      if (info?.status === "running") yield* deps.jobs.unhold(report.recovery.childSessionID)
    })
    yield* Effect.gen(function* () {
      const db = deps.db
      // Rung inside SessionAdmission.ring's transaction (a stopped parent keeps the report without a ring); the poke
      // waits for a restart's deferred pokes as upstream's (`options.poke`).
      const wakeParent = (id: SessionSchema.ID) =>
        stopped(id).pipe(
          Effect.flatMap((held) =>
            held || !db
              ? Effect.void
              : SessionDoorbell.ring(db, id).pipe(
                  Effect.andThen(options?.poke === false ? Effect.void : deps.poke(id)),
                ),
          ),
        )
      // Fork (plugin holds): asked before the admission, which an archived parent holds by itself. The answer can take
      // a while, so the parent is read again after it.
      const holds = deps.holds !== undefined && !asked.time.archived && (yield* deps.holds(asked, report))
      const parentSession = yield* owedTo
      if (!parentSession) return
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
                // The report's wake commits with it (upstream's doorbell durability): a crash after its acknowledgement
                // still finds the parent rung. A stopped parent keeps the report unrung.
                ring: stopped(notice.sessionID).pipe(
                  Effect.flatMap((held) => (held || holds ? Effect.void : SessionDoorbell.ring(db, notice.sessionID))),
                ),
              })
            return deps.inbox.admit({
              id,
              sessionID: notice.sessionID,
              item: {
                type: "synthetic",
                payload: SessionInbox.SyntheticPayload.make({
                  text: notice.text,
                  description: notice.description,
                  metadata: holds ? { ...notice.metadata, held: true } : notice.metadata,
                }),
                // Fork (root turn stays short): a child's report waits for a root parent's turn to end.
                delivery: SessionInbox.backgroundDelivery(parentSession),
              },
              commit: decide,
              // Fork (synthetic-archived): with a database the report rings after its commit, under the rule (below).
              wake: db || holds ? undefined : true,
            })
          },
        },
        deps.jobs,
        report,
        { join },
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
        // The parent may be deleted in the microsecond after the read above. Treat a missing parent
        // as acknowledged work (catch both typed NotFoundError from admission and any residual defect).
        Effect.catchTag("Session.NotFoundError", () =>
          deps.jobs.completeBackground(report.notificationID).pipe(Effect.as(false)),
        ),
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
        // an archived parent or by a plugin, or already taken, rings nothing.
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
      if (
        !holds &&
        parent &&
        !parent.revert &&
        options?.poke !== false &&
        !(yield* stopped(parentID)) &&
        !(yield* hasInactiveWorkerAncestor(parentID))
      )
        yield* deps.poke(parentID)
    }).pipe(Effect.ensuring(unhold))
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
    if (yield* stopped(sessionID)) return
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

  const settleHeldReport = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    record: Held,
    options: {
      readonly outcome: "held" | "cancelled"
      readonly stopTree?: Effect.Effect<void>
      readonly poke?: boolean
    },
  ) {
    if (finishing.has(sessionID)) {
      if (options.stopTree) yield* options.stopTree
      return
    }
    finishing.add(sessionID)
    yield* Effect.gen(function* () {
      const jobState = yield* deps.jobs.prepareSubagentReport(sessionID, record.boundGeneration)
      if (options.stopTree) yield* options.stopTree
      const child = yield* deps.store.get(sessionID)
      const parent = child?.parentID ? yield* deps.store.get(child.parentID) : undefined
      if (
        !child?.parentID ||
        !parent ||
        (options.outcome === "cancelled" && jobState.mode === "none") ||
        CodeModeAgents.isStopping(sessionID) ||
        (yield* hasInactiveWorkerAncestor(parent.id))
      ) {
        held.delete(sessionID)
        if (jobState.mode === "background") {
          yield* deps.jobs.deleteBackgroundRow(jobState.notificationID)
          yield* deps.jobs.completeBackground(jobState.notificationID)
        }
        return
      }
      const resolved =
        options.outcome === "cancelled"
          ? ({ status: "cancelled" as const, body: "Subagent cancelled" } as const)
          : yield* resolveBody(sessionID, record.outcome, record.startedSeq, jobState.mode, true)
      if (!resolved) {
        held.delete(sessionID)
        if (jobState.mode === "background") yield* deps.jobs.completeBackground(jobState.notificationID)
        return
      }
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
      const report = buildReport(jobState, recovery, resolved, [])
      yield* deps.jobs.recordSubagentReport(report)
      held.delete(sessionID)
      yield* deliverReport(report, true, options.poke === undefined ? undefined : { poke: options.poke })
    }).pipe(Effect.ensuring(Effect.sync(() => void finishing.delete(sessionID))))
  })

  const finishHeld = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    record: Held,
    options?: { readonly poke?: boolean },
  ) {
    yield* settleHeldReport(sessionID, record, {
      outcome: "held",
      ...(options?.poke === undefined ? {} : { poke: options.poke }),
    })
  })

  const recheck: (
    sessionID: SessionSchema.ID,
    options?: { readonly restart?: boolean; readonly poke?: () => boolean },
  ) => Effect.Effect<void> = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    options?: { readonly restart?: boolean; readonly poke?: () => boolean },
  ) {
    const record = held.get(sessionID)
    if (!record || CodeModeAgents.isStopping(sessionID)) return
    if (yield* deps.isActive(sessionID)) {
      if (!deps.awaitIdle || pendingRechecks.has(sessionID)) return
      pendingRechecks.add(sessionID)
      yield* deps.awaitIdle(sessionID).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            pendingRechecks.delete(sessionID)
            return recheck(sessionID, options)
          }),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("Failed to recheck held subagent report after settlement", {
                sessionID,
                cause,
              }).pipe(Effect.asVoid),
        ),
        Effect.forkDetach({ startImmediately: true }),
      )
      return
    }
    const poke = options?.poke ? options.poke() : true
    const pending = yield* pendingFor(sessionID)
    if (options?.restart === true && pending.length > 0) {
      const own = pending.filter((item) => item.sessionID === sessionID)
      if (own.length === 0) return
      if (deps.ring) yield* deps.ring(sessionID)
      if (poke) yield* deps.poke(sessionID)
      return
    }
    const blocking = yield* blockingFor(sessionID)
    if (blocking.length > 0) return
    yield* finishHeld(sessionID, record, { poke })
  })

  const recheckAll = Effect.fn("SubagentReport.recheckAll")(function* () {
    settledVersion++
    for (const sessionID of [...held.keys()]) {
      yield* recheck(sessionID).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("Failed to recheck held subagent report", { sessionID, cause }).pipe(Effect.asVoid),
        ),
      )
    }
  })

  const restoreHeld = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, afterSeq?: number) {
    if (held.has(sessionID)) return
    held.set(sessionID, { startedSeq: afterSeq, boundGeneration: undefined, outcome: { type: "succeeded" } })
  })

  const cancelIdle = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    stop: Effect.Effect<void>,
    report: boolean,
  ) {
    const record = held.get(sessionID)
    if (!record) return
    // Remove held state before stopping the tree so settlement listeners cannot report success.
    held.delete(sessionID)
    const stopTree = stop.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("Failed to stop held subagent tree", { sessionID, cause }).pipe(Effect.asVoid),
      ),
    )
    if (!report) {
      yield* stopTree
      return
    }
    yield* settleHeldReport(sessionID, record, { outcome: "cancelled", stopTree })
  })

  const prepare = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, outcome: SettleOutcome) {
    const period = periods.get(sessionID)
    periods.delete(sessionID)
    const priorHeld = held.get(sessionID)
    const observedJoin = priorHeld === undefined ? period?.subagentJoin : undefined
    const initial = yield* deps.store.get(sessionID)
    // With subagent_join observed off during the drain, the fork's report path runs (quiet reports, ended shells,
    // report after cancel): it leaves the Job alone until a period reports.
    if (observedJoin === false) return yield* prepareFork(sessionID, outcome, period, initial)
    const marker = initial ? CodeModeAgents.sessionMarker(sessionID, initial.metadata) : undefined
    const liveJob = (yield* deps.jobs.get(sessionID))?.status === "running"
    const reportEligible =
      initial?.parentID !== undefined && !Automation.isRunSession(sessionID) && (marker === undefined || liveJob)
    // joinEnabled acquires the Session's Location instance; root sessions, non-reporting
    // children, and failed turns whose Location is not already live skip it so a stuck
    // Location cannot deadlock settlement.
    const resolveJoin = Effect.fnUntraced(function* () {
      if (priorHeld !== undefined) return yield* joinEnabled(initial ?? sessionID)
      if (observedJoin !== undefined) return observedJoin
      if (!reportEligible || !initial) return false
      if (shouldHoldOutcome(outcome)) return yield* joinEnabled(initial)
      if (outcome.type === "failed") return yield* joinEnabled(initial, { requireLive: true })
      return false
    })
    const join = yield* resolveJoin()
    if (!join) {
      if (priorHeld) held.delete(sessionID)
      return yield* prepareFork(sessionID, outcome, period, initial)
    }
    const savedAfterSeq = join && priorHeld === undefined ? yield* deps.jobs.subagentAfterSeq(sessionID) : undefined
    const holdEligible = join && shouldHoldOutcome(outcome) && reportEligible
    if (holdEligible) {
      const startedSeq = priorHeld ? priorHeld.startedSeq : (savedAfterSeq ?? period?.startedSeq)
      const boundGeneration = period?.boundGeneration ?? priorHeld?.boundGeneration
      let provisioned = false
      let heldNow = false
      while (true) {
        const version = settledVersion
        const blocking = yield* blockingFor(sessionID)
        if (blocking.length === 0) {
          held.delete(sessionID)
          break
        }
        if (version !== settledVersion) continue
        if (initial?.parentID === undefined) break
        held.set(sessionID, { startedSeq, boundGeneration, outcome })
        if (!provisioned) {
          if (liveJob) {
            yield* deps.jobs.hold(sessionID, startedSeq)
          } else {
            const recovery = {
              kind: "subagent" as const,
              parentSessionID: initial.parentID,
              childSessionID: sessionID,
              agent: initial.agent ?? "subagent",
              description: initial.title ?? "Subagent",
              ...(startedSeq === undefined ? {} : { afterSeq: startedSeq }),
            }
            yield* deps.jobs.start({
              id: sessionID,
              type: "subagent",
              title: recovery.description,
              recovery,
              background: true,
              held: true,
              run: deps.jobs.awaitHeld(sessionID).pipe(Effect.as("")),
            })
          }
          provisioned = true
        }
        if (version === settledVersion) {
          heldNow = true
          break
        }
      }
      if (heldNow) {
        return {
          mode: liveJob ? ("background" as const) : ("none" as const),
          commit: () => deps.store.release(sessionID),
          deliver: Effect.void,
        }
      }
    }
    const cursor = priorHeld ? priorHeld.startedSeq : (savedAfterSeq ?? period?.startedSeq)
    const boundGeneration = period?.boundGeneration ?? priorHeld?.boundGeneration
    if (priorHeld) held.delete(sessionID)
    const jobState = yield* deps.jobs.prepareSubagentReport(sessionID, boundGeneration)
    // An automation run's child or a Code Mode agent() child finishes quietly; only a follow-up the parent sent through a Job reports back.
    if (
      (!initial?.parentID || Automation.isRunSession(sessionID) || marker !== undefined) &&
      jobState.mode === "none"
    ) {
      return {
        mode: jobState.mode,
        commit: () => deps.store.release(sessionID),
        deliver: Effect.void,
      }
    }
    // Under subagent_join the report lists nothing: never build or store an outstanding list.
    const running: ReadonlyArray<SessionBackground.OutstandingItem> = []

    const box: { postCommit: PostCommit } = { postCommit: { type: "none" } }

    // Runs inside Bus.publish's BEGIN IMMEDIATE transaction: pure flat db.* + Clock only.
    // Never touch Job's SynchronizedRef or open a nested transaction here.
    const commit = (seq?: number) =>
      Effect.gen(function* () {
        box.postCommit = { type: "none" }
        yield* deps.store.release(sessionID)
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
        const resolved = yield* resolveBody(sessionID, outcome, cursor, jobState.mode, join)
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
        const report = buildReport(jobState, recovery, resolved, running)
        yield* deps.jobs.recordSubagentReport(report)
        // Fork (report after cancel): the parent is given this period's report: a task after it is owed a new one.
        if (seq !== undefined) yield* told.set(sessionID, seq)
        box.postCommit = { type: "deliver", report }
      })

    const deliver = Effect.uninterruptible(
      Effect.suspend(() => {
        const current = box.postCommit
        if (current.type === "none") return Effect.void
        if (current.type === "cleanup") return deps.jobs.completeBackground(current.notificationID)
        return deliverReport(current.report, join)
      }),
    )

    return { mode: jobState.mode, commit, deliver }
  })

  // Fork: a period's report with subagent_join off.
  const prepareFork = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    outcome: SettleOutcome,
    period: Period | undefined,
    initial: SessionSchema.Info | undefined,
  ) {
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
        mode: "none" as const,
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
      reaped = before.filter(
        (item) => item.kind === "shell" && item.sessionID === sessionID && !still.has(item.shellID),
      )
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
        (yield* stopped(sessionID)) ||
        !(yield* owed(sessionID)))
    ) {
      return {
        mode: jobState.mode,
        // Fork (report after cancel r2): a child's period its parent is not to hear is settled all the same: the next
        // report carries only answers to tasks given after it.
        commit: (seq?: number) =>
          deps.store
            .release(sessionID)
            .pipe(Effect.andThen(initial?.parentID && seq !== undefined ? told.set(sessionID, seq) : Effect.void)),
        deliver: Effect.void,
      }
    }
    const box: { postCommit: PostCommit } = { postCommit: { type: "none" } }

    // Runs inside Bus.publish's BEGIN IMMEDIATE transaction: pure flat db.* + Clock only.
    // Never touch Job's SynchronizedRef or open a nested transaction here.
    const commit = (seq?: number) =>
      Effect.gen(function* () {
        box.postCommit = { type: "none" }
        yield* deps.store.release(sessionID)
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
        const resolved = yield* resolveBody(sessionID, outcome, period?.startedSeq, jobState.mode, false)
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
        if (seq !== undefined) yield* told.set(sessionID, seq)
        box.postCommit = { type: "deliver", report }
      })

    const deliver = Effect.uninterruptible(
      Effect.suspend(() => {
        const current = box.postCommit
        if (current.type === "none") return Effect.void
        if (current.type === "cleanup") return deps.jobs.completeBackground(current.notificationID)
        return deliverReport(current.report, false)
      }),
    )

    return { mode: jobState.mode, commit, deliver }
  })

  return {
    started,
    setJoin,
    clear,
    prepare,
    recheck,
    recheckAll,
    restoreHeld,
    cancelIdle,
    wait,
    waiting: (sessionID: SessionSchema.ID) => waiting.has(sessionID),
  }
}
