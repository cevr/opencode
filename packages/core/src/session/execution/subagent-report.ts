export * as SubagentReport from "./subagent-report.js"

import { Automation } from "@opencode/schema/automation"
import { CodeModeAgents } from "../../codemode/agents.js"
import { Cause, Clock, Deferred, Effect, Option, Ref, Result, type Scope, Semaphore } from "effect"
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
   * report carries its period's last answer only. `open`: the task was given before `afterSeq` and is still open, so
   * every answer after it counts.
   */
  readonly answers?: (
    sessionID: SessionSchema.ID,
    afterSeq: number | undefined,
    open: boolean,
  ) => Effect.Effect<ReadonlyArray<string>>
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
  /** Fork (waiting report): the child's durable hand-over record ({@link Given}). Absent, kept in memory. */
  readonly given?: {
    readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<Given | undefined>
    readonly set: (sessionID: SessionSchema.ID, given: Given) => Effect.Effect<void>
  }
  /** Fork (waiting report): what the re-delivery guard reads ({@link Evidence}). Absent, nothing is re-delivered. */
  readonly evidence?: Evidence
  /** Where what outlives a settlement runs. Absent, detached. */
  readonly scope?: Scope.Scope
  /** Stops a held child's owned jobs, pending inbox, and descendants when cancelled. */
  readonly stopTree?: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Interrupts an active execution when a directly-held child's job is cancelled. */
  readonly interrupt?: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
}

/**
 * Fork (waiting report): what a child last handed its parent, beside the report mark. Additive: a server that does not
 * know it reads the mark alone, by which the child was settled at its first report.
 */
export type Given = {
  /** The terminal event it covers, as the mark. */
  readonly seq: number
  /** The message it was handed over in; absent for an end that was not the parent's to hear. */
  readonly id?: SessionMessage.ID
  /** The mark before it: its answers came after this. */
  readonly from?: number
  /** Whether the parent's inbox or conversation was seen to hold it. */
  readonly held?: boolean
  /** The task is still open: the parent was given progress, not the result. */
  readonly open?: boolean
}

export type Evidence = {
  /** Children whose mark moved lately and whose record does not cover it as held, or whose task is open. */
  readonly unproven: Effect.Effect<ReadonlyArray<SessionSchema.ID>>
  /** Whether the parent holds message `id`: pending, delivered, or folded in a digest. */
  readonly holds: (parentID: SessionSchema.ID, id: SessionMessage.ID) => Effect.Effect<boolean>
  /** Whether a settled report of the child waits in the outbox, whose own delivery it then is. */
  readonly outbox: (childID: SessionSchema.ID) => Effect.Effect<boolean>
  /**
   * The child's last end up to `through`, when its last task was given, and its answers up to there, oldest first:
   * those after `after`, or after that task.
   */
  readonly ended: (
    childID: SessionSchema.ID,
    through: number,
    after?: number,
  ) => Effect.Effect<
    | {
        readonly outcome: string | undefined
        readonly task: number | undefined
        readonly answers: ReadonlyArray<{ readonly completed: number; readonly text: string }>
      }
    | undefined
  >
  /** A reader of the reports parents hold, which reads one parent's messages once for all its children. */
  readonly reports: () => LastReport
  /** Whether input waits in the Session's inbox, or a wake is due to it. */
  readonly due: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
}

/** The newest report of the child the parent holds since `since`, and whether it said its work still ran. */
export type LastReport = (
  parentID: SessionSchema.ID,
  childID: SessionSchema.ID,
  since: number,
) => Effect.Effect<{ readonly time: number; readonly running: boolean } | undefined>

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

/** Fork (waiting report): the result of a task whose last words the parent already has, without a second copy of them. */
const asGiven = (id: SessionMessage.ID | undefined) =>
  `The background work it was waiting on has ended and it added nothing. Its answer is the one it already gave in its progress notice${id === undefined ? "" : ` (${id})`}.`

/** Fork (report after cancel r2): what separates the turns of one report: a blank line. */
export const ANSWER_JOIN = "\n\n"

type SettleOutcome = Exclude<Outcome, { readonly type: "interrupted"; readonly reason: "shutdown" }>

type Held = {
  readonly startedSeq: number | undefined
  readonly boundGeneration: number | undefined
  readonly outcome: SettleOutcome
  /** True for a record restored on restart until the explicit `{ restart: true }` recheck unlocks it. */
  readonly restoring?: boolean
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

/**
 * Fork (waiting report): the one place that decides whether a child's end settles its task. A child that ends well with
 * work it started still running is not done: that work's end wakes it, and what it says then is its answer. A failed or
 * cancelled end settles, since nothing is promised after it.
 */
const settles = (outcome: SettleOutcome, running: ReadonlyArray<SessionBackground.OutstandingItem>) =>
  outcome.type !== "succeeded" || running.length === 0

const recoveryOf = (child: SessionSchema.Info, parentID: SessionSchema.ID) => ({
  kind: "subagent" as const,
  parentSessionID: parentID,
  childSessionID: child.id,
  agent: child.agent ?? "subagent",
  description: child.title ?? "Subagent",
})

export const make = (deps: Deps) => {
  const stopped = deps.stopped ?? (() => Effect.succeed(false))
  const periods = new Map<SessionSchema.ID, Period>()
  const held = new Map<SessionSchema.ID, Held>()
  const finishing = new Set<SessionSchema.ID>()
  const pendingRechecks = new Set<SessionSchema.ID>()
  const localVersion = Ref.makeUnsafe(0)
  const drainedVersion = Ref.makeUnsafe(0)
  const recheckLock = Semaphore.makeUnsafe(1)
  // Both counters are monotonically non-decreasing, so their sum advances iff either changes.
  const readVersion = Effect.map(deps.jobs.settled, (job) => Ref.getUnsafe(localVersion) + job)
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
  const givenInMemory = new Map<SessionSchema.ID, Given>()
  const given = deps.given ?? {
    get: (sessionID: SessionSchema.ID) => Effect.sync(() => givenInMemory.get(sessionID)),
    set: (sessionID: SessionSchema.ID, value: Given) => Effect.sync(() => void givenInMemory.set(sessionID, value)),
  }
  /**
   * Fork (report after cancel): whether the child owes its parent a report: it was never reported, or was given a task
   * after its last report, or was given only progress on its task (waiting report). Every task is answered once, whichever period ends it: a period that ends with its own work
   * still running (withheld) leaves the task owed for the period that ends after that work, a cancelled report does not
   * cover a task given after it, and a period woken only by notices or a restart, after the report, owes nothing.
   */
  const owed = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const mark = yield* told.get(sessionID)
    if (mark === undefined || deps.tasked === undefined || (yield* deps.tasked(sessionID, mark))) return true
    return (yield* given.get(sessionID))?.open === true
  })
  /** A period settled as not the parent's to hear: the record follows the mark, unless it still has a delivery to prove. */
  const settleQuiet = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, seq: number) {
    const mark = yield* told.get(sessionID)
    yield* told.set(sessionID, seq)
    const last = yield* given.get(sessionID)
    if (last === undefined ? mark === undefined : last.held === true)
      yield* given.set(sessionID, { ...(last?.id === undefined ? {} : { id: last.id }), seq, held: true })
  })
  /** Records a report of the period that ended at `seq`, in the commit that writes its outbox row. */
  const recordGiven = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, id: SessionMessage.ID, seq: number) {
    const from = yield* told.get(sessionID)
    yield* told.set(sessionID, seq)
    yield* given.set(sessionID, { seq, id, ...(from === undefined ? {} : { from }) })
  })
  const proveGiven = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, id: SessionMessage.ID) {
    const last = yield* given.get(sessionID)
    if (last?.id === id && last.held !== true) yield* given.set(sessionID, { ...last, held: true })
  })
  /** Ends an open task with nothing more to say to the parent: the child was stopped. */
  const close = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    opened.delete(sessionID)
    const last = yield* given.get(sessionID)
    if (last?.open !== true) return
    const { open: _, ...rest } = last
    yield* given.set(sessionID, rest)
  })
  // Fork (waiting report): children whose open task waits only on work that may never end (a detached shell, or a child
  // of theirs that waits so): such a wait is told with the child's words and wakes the parent.
  const opened = new Set<SessionSchema.ID>()
  const lasting = (item: SessionBackground.OutstandingItem) =>
    item.kind === "shell" ? item.detached === true : item.kind === "subagent" && opened.has(item.childSessionID)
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
    progress = false,
    wasHeld = false,
  ): Effect.fn.Return<{ readonly status: Exclude<Job.Status, "running">; readonly body: string } | undefined> {
    // Only a report subagent_join held carries earlier output with its failure or cancel.
    if (outcome.type !== "succeeded" && !(join && wasHeld)) {
      if (outcome.type === "failed") return { status: "error", body: outcome.error.message }
      return { status: "cancelled", body: "Subagent cancelled" }
    }
    if (join) {
      // A corrupt message row must not abort the release or skip the outbox row.
      const assistants = yield* deps.store
        .turnFinalAssistantsAfter({ sessionID, afterSeq: startedSeq })
        .pipe(Effect.result)
      if (outcome.type !== "succeeded") {
        // Without a start boundary (e.g. a cursorless row restored on restart), avoid replaying the whole session.
        const selected =
          Result.isSuccess(assistants) && assistants.success.length > 0
            ? startedSeq === undefined
              ? assistants.success.slice(-1)
              : assistants.success
            : []
        const hasText = selected.some((message) =>
          message.content.some((part) => part.type === "text" && part.text.trim().length > 0),
        )
        const prior = hasText ? SubagentCompletion.texts(selected) : undefined
        if (outcome.type === "failed") {
          return {
            status: "error",
            body: prior
              ? `Subagent failed before completing its background work: ${outcome.error.message}\n\nPrior output (partial, written before failure):\n${prior}`
              : outcome.error.message,
          }
        }
        return {
          status: "cancelled",
          body: prior
            ? `Subagent cancelled before completing its background work.\n\nPrior output (partial, written before cancellation):\n${prior}`
            : "Subagent cancelled",
        }
      }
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
    const last = yield* given.get(sessionID)
    if (deps.answers) {
      const turns = yield* deps.answers(sessionID, yield* told.get(sessionID), last?.open === true)
      if (turns.length > 0) return { status: "completed", body: turns.join(ANSWER_JOIN) }
    }
    // A corrupt message row must not abort the release or skip the outbox row.
    const assistant = yield* deps.store.lastAssistantAfter({ sessionID, afterSeq: startedSeq }).pipe(Effect.result)
    if (Result.isFailure(assistant)) return { status: "error", body: assistant.failure.message }
    // Fork (waiting report): nothing was added since the progress, whose words are then the result.
    if (
      last?.open === true &&
      !progress &&
      (assistant.success === undefined || SubagentCompletion.text(assistant.success) === SubagentCompletion.NO_TEXT)
    )
      return { status: "completed", body: asGiven(last.id) }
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

  // Rung inside SessionAdmission.ring's transaction (a stopped parent keeps the input without a ring); the poke
  // waits for a restart's deferred pokes as upstream's (`deliverReport`'s `options.poke`).
  const wakeWith = (poke: boolean) => (id: SessionSchema.ID) =>
    stopped(id).pipe(
      Effect.flatMap((held) =>
        held || !deps.db
          ? Effect.void
          : SessionDoorbell.ring(deps.db, id).pipe(Effect.andThen(poke ? deps.poke(id) : Effect.void)),
      ),
    )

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
      yield* proveGiven(report.recovery.childSessionID, report.notificationID)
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
      const wakeParent = wakeWith(options?.poke !== false)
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
      yield* proveGiven(report.recovery.childSessionID, report.notificationID)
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

  /**
   * Fork (waiting report): gives the parent the child's words as progress when all that keeps the task open may never
   * end, such as a server left running: withheld, they would reach no one for as long as it lives. It reads as the
   * waiting notice with those words, and unlike that one it wakes the parent. The mark and the open task are written in
   * the transaction that admits it, so a crash before it leaves the words for the report, and none after it repeats them.
   */
  const tellProgress = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    child: SessionSchema.Info | undefined,
    period: Period | undefined,
    outstanding: ReadonlyArray<SessionBackground.OutstandingItem>,
    seq: number,
  ) {
    const parentID = child?.parentID
    if (!child || !parentID) return
    const heardBy = Effect.gen(function* () {
      const parent = yield* deps.store.get(parentID)
      if (!parent || CodeModeAgents.isStopping(sessionID) || (yield* hasInactiveWorkerAncestor(parentID)))
        return undefined
      // A child stopped meanwhile has no open task to tell of.
      return (yield* stopped(sessionID)) ? undefined : parent
    })
    const asked = yield* heardBy
    if (!asked) return
    const words = yield* resolveBody(sessionID, { type: "succeeded" }, period?.startedSeq, "none", false, true)
    // Nothing said is nothing to pass on: the parent hears of the wait alone.
    if (words?.status !== "completed" || words.body === SubagentCompletion.NO_TEXT)
      return yield* tellWaiting(sessionID, child, period, outstanding)
    const id = SessionMessage.ID.create()
    // Fork (plugin holds): a plugin that holds the child's reports holds its progress too. Either way the task stays open.
    const holds =
      deps.holds !== undefined &&
      !asked.time.archived &&
      (yield* deps.holds(asked, {
        notificationID: id,
        recovery: { ...recoveryOf(child, asked.id), outstanding },
        status: "completed",
        output: words.body,
      }))
    // The answer can take a while, so the parent is read again after it.
    const parent = yield* heardBy
    if (!parent) return
    const now = yield* Clock.currentTimeMillis
    const record = told
      .set(sessionID, seq)
      .pipe(Effect.andThen(given.set(sessionID, { seq, id, held: true, open: true })))
    const db = deps.db
    yield* deps.inbox.admit({
      id,
      sessionID: parent.id,
      item: {
        type: "synthetic",
        payload: SessionInbox.SyntheticPayload.make({
          text: `${SubagentCompletion.waiting(sessionID, child.title ?? "Subagent", now, outstanding)}\n\nWhat it said so far, as progress and not as its result:\n${words.body}`,
          description: child.title ?? "Subagent",
          metadata: {
            source: SessionInbox.PROGRESS_SOURCE,
            childID: sessionID,
            agent: child.agent ?? "subagent",
            state: "waiting",
            background: true,
            ...(holds ? { held: true } : {}),
          },
        }),
        delivery: SessionInbox.backgroundDelivery(parent),
      },
      commit: () =>
        (db
          ? SessionAdmission.commit({
              db,
              store: deps.store,
              sessionID: parent.id,
              inputID: id,
              rule: SessionAdmission.rule("subagent"),
              ring: stopped(parent.id).pipe(
                Effect.flatMap((held) => (held || holds ? Effect.void : SessionDoorbell.ring(db, parent.id))),
              ),
            })()
          : Effect.void
        ).pipe(Effect.andThen(record)),
      wake: db || holds ? undefined : true,
    })
    if (db)
      yield* SessionAdmission.ring({ db, store: deps.store, sessionID: parent.id, wake: wakeWith(true), inputID: id })
  })

  /**
   * Fork (waiting report): settles an open task whose child's work has ended and whom nothing will wake again, with what
   * the child said. No terminal event carries it, so the report and its record are a transaction of their own.
   */
  const settleOpen = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const db = deps.db
    const child = yield* deps.store.get(sessionID)
    const last = yield* given.get(sessionID)
    if (!db || !child?.parentID || last?.open !== true || finishing.has(sessionID)) return
    finishing.add(sessionID)
    yield* Effect.gen(function* () {
      const jobState = yield* deps.jobs.prepareSubagentReport(sessionID)
      yield* release(sessionID)
      opened.delete(sessionID)
      const resolved = yield* resolveBody(sessionID, { type: "succeeded" }, last.seq, jobState.mode, false)
      if (!resolved) return
      const report: Job.SubagentOutboxReport = {
        notificationID: jobState.mode === "background" ? jobState.notificationID : SessionMessage.ID.create(),
        recovery: {
          ...(jobState.mode === "background" ? jobState.recovery : recoveryOf(child, child.parentID!)),
          outstanding: [],
        },
        status: resolved.status,
        ...(resolved.status === "completed" ? { output: resolved.body } : { error: resolved.body }),
        ...(jobState.mode === "background" ? { startedAt: jobState.startedAt } : {}),
      }
      yield* db
        .transaction(
          () =>
            deps.jobs
              .recordSubagentReport(report)
              .pipe(Effect.andThen(recordGiven(sessionID, report.notificationID, last.seq))),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
      yield* deliverReport(report, false)
    }).pipe(Effect.ensuring(Effect.sync(() => void finishing.delete(sessionID))))
  })

  /** Whether the child's own work's end can wake it: an archived or reverted session is admitted to and not woken. */
  const wakeable = (session: SessionSchema.Info) => session.time.archived === undefined && session.revert === undefined

  /** Fork (waiting report): settles the open task of a child that is not woken when the work it waits on ends. */
  const settleUnwoken = Effect.fnUntraced(function* (
    sessionID: SessionSchema.ID,
    work: ReadonlyArray<SessionBackground.OutstandingItem>,
  ) {
    for (const item of work)
      if (item.kind === "shell") yield* deps.jobs.wait({ id: item.shellID })
      else if (item.kind === "subagent") yield* deps.jobs.wait({ id: item.childSessionID })
    if (deps.awaitIdle) yield* deps.awaitIdle(sessionID)
    const child = yield* deps.store.get(sessionID)
    if (!child || wakeable(child) || !opened.has(sessionID) || (yield* deps.isActive(sessionID))) return
    yield* settleOpen(sessionID)
  })

  /**
   * Fork (waiting report): the re-delivery guard. Delivers, once, the final answer a finished child's mark covers and its
   * parent never got: its outbox row is gone and the parent holds no message of it, or an older server moved the mark
   * past it. It reads only durable facts, and re-reads the record in the transaction that writes the new outbox row, so
   * neither a second look nor a restart sends it again. A proven child costs two key reads; an unproven one adds
   * lookups in its own last task and in its parent's messages since that task began.
   */
  const redeliver = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, reports?: LastReport) {
    const evidence = deps.evidence
    const db = deps.db
    if (!evidence || !db) return
    const mark = yield* told.get(sessionID)
    if (mark === undefined) return
    const last = yield* given.get(sessionID)
    if (last?.held === true && last.seq >= mark) return
    const child = yield* deps.store.get(sessionID)
    const parent = child?.parentID ? yield* deps.store.get(child.parentID) : undefined
    if (
      !child ||
      !parent ||
      Automation.isRunSession(sessionID) ||
      CodeModeAgents.isStopping(sessionID) ||
      CodeModeAgents.sessionMarker(sessionID, child.metadata) !== undefined ||
      (yield* stopped(sessionID)) ||
      (yield* hasInactiveWorkerAncestor(parent.id)) ||
      (yield* evidence.outbox(sessionID))
    )
      return
    const proven = given.set(sessionID, { ...last, seq: Math.max(mark, last?.seq ?? mark), held: true })
    // An archived parent is owed nothing: what a restart acknowledged untold for it stays so.
    if (parent.time.archived !== undefined) return yield* proven
    const pending =
      last?.id !== undefined && last.held !== true ? { id: last.id, from: last.from, seq: last.seq } : undefined
    if (pending && (yield* evidence.holds(parent.id, pending.id))) return yield* proven
    const ended = yield* evidence.ended(sessionID, pending?.seq ?? mark, pending ? (pending.from ?? -1) : undefined)
    if (!ended || ended.outcome !== "succeeded") return yield* proven
    let answers = ended.answers
    if (!pending) {
      // No record says what the parent was given: its newest report of the child since the task began does.
      if (ended.task === undefined) return yield* proven
      const report = yield* (reports ?? evidence.reports())(parent.id, sessionID, ended.task)
      if (report && !report.running) return yield* proven
      // A report that listed running work settled nothing: what came after it is still due.
      if (report) {
        answers = answers.filter((answer) => answer.completed > report.time)
        if (answers.length === 0) return
      }
    }
    if (answers.length === 0) return yield* proven
    const report: Job.SubagentOutboxReport = {
      notificationID: pending?.id ?? SessionMessage.ID.create(),
      recovery: { ...recoveryOf(child, parent.id), outstanding: [] },
      status: "completed",
      output: answers.map((answer) => answer.text).join(ANSWER_JOIN),
    }
    const recorded = yield* db
      .transaction(
        () =>
          Effect.gen(function* () {
            const now = yield* given.get(sessionID)
            if (now?.seq !== last?.seq || now?.id !== last?.id || now?.held !== last?.held) return false
            if ((yield* told.get(sessionID)) !== mark || (yield* evidence.outbox(sessionID))) return false
            yield* deps.jobs.recordSubagentReport(report)
            yield* given.set(sessionID, {
              seq: mark,
              id: report.notificationID,
              ...(pending?.from === undefined ? {} : { from: pending.from }),
            })
            return true
          }),
        { behavior: "immediate" },
      )
      .pipe(Effect.orDie)
    if (!recorded) return
    yield* Effect.logWarning("Delivering a subagent's answer its parent never got", {
      childSessionID: sessionID,
      parentSessionID: parent.id,
      notificationID: report.notificationID,
    })
    yield* deliverReport(report, false)
  })
  const guarded = (sessionID: SessionSchema.ID, effect: Effect.Effect<void, unknown>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Failed to look for an undelivered subagent answer", { sessionID, cause }),
      ),
    )

  /** The guard's look at a server's start, after the restart sweep: over the unproven children only. */
  const reconcile = Effect.fn("SubagentReport.reconcile")(function* () {
    const evidence = deps.evidence
    if (!evidence) return
    const reports = evidence.reports()
    for (const sessionID of yield* evidence.unproven)
      yield* guarded(
        sessionID,
        Effect.gen(function* () {
          if ((yield* given.get(sessionID))?.open !== true) return yield* redeliver(sessionID, reports)
          // An open task whose work ended with the last server, and which nothing the sweep did will wake.
          const child = yield* deps.store.get(sessionID)
          if (!child || (yield* deps.isActive(sessionID)) || (wakeable(child) && (yield* evidence.due(sessionID))))
            return
          const draining = yield* deps.draining
          if ((yield* SessionBackground.outstanding(deps.jobs, deps.store, sessionID, draining)).length > 0) return
          const ended = yield* evidence.ended(sessionID, Number.MAX_SAFE_INTEGER)
          if ((yield* stopped(sessionID)) || ended?.outcome !== "succeeded") return yield* close(sessionID)
          yield* settleOpen(sessionID)
        }),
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
      const resolved = yield* resolveBody(
        sessionID,
        options.outcome === "cancelled" ? { type: "interrupted", reason: "user" } : record.outcome,
        record.startedSeq,
        jobState.mode,
        true,
        false,
        true,
      )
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
    if (record.restoring) {
      // Keep restored entries cancellable during recovery, but skip global rechecks until restart
      // has rehydrated every descendant job and resumed Code Mode scripts.
      if (options?.restart !== true) return
      held.set(sessionID, { ...record, restoring: false })
    }
    if (yield* deps.isActive(sessionID)) {
      if (!deps.awaitIdle || pendingRechecks.has(sessionID)) return
      pendingRechecks.add(sessionID)
      yield* deps.awaitIdle(sessionID).pipe(
        Effect.ensuring(Effect.sync(() => void pendingRechecks.delete(sessionID))),
        Effect.andThen(Effect.suspend(() => recheck(sessionID, options))),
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
    if (options?.restart === true && (yield* pendingFor(sessionID)).some((item) => item.sessionID === sessionID)) {
      if (deps.ring) yield* deps.ring(sessionID)
      if (poke) yield* deps.poke(sessionID)
      return
    }
    while (true) {
      const current = held.get(sessionID)
      if (!current || CodeModeAgents.isStopping(sessionID)) return
      const version = yield* readVersion
      const blocking = yield* blockingFor(sessionID)
      if (blocking.length === 0) {
        if (held.get(sessionID) !== current) return
        yield* finishHeld(sessionID, current, { poke })
        return
      }
      if ((yield* readVersion) === version) return
    }
  })

  const recheckAll = Effect.fn("SubagentReport.recheckAll")(function* () {
    yield* Ref.update(localVersion, (n) => n + 1)
    // Re-entrant calls (such as completeBackground inside deliverReport) bump the version and return
    // without blocking; the active holder drains until caught up and re-checks after releasing the
    // permit so a bump racing release is never lost.
    while (true) {
      const target = yield* readVersion
      if ((yield* Ref.get(drainedVersion)) >= target) return
      const ran = yield* Effect.gen(function* () {
        while (true) {
          const seen = yield* readVersion
          for (const sessionID of [...held.keys()]) {
            yield* recheck(sessionID).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logWarning("Failed to recheck held subagent report", { sessionID, cause }).pipe(
                      Effect.asVoid,
                    ),
              ),
            )
          }
          yield* Ref.set(drainedVersion, seen)
          if ((yield* readVersion) === seen) return
        }
      }).pipe(Semaphore.withPermitsIfAvailable(recheckLock, 1))
      if (Option.isNone(ran)) return
    }
  })

  const restoreHeld = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, afterSeq?: number) {
    if (held.has(sessionID)) return
    held.set(sessionID, {
      startedSeq: afterSeq,
      boundGeneration: undefined,
      outcome: { type: "succeeded" },
      restoring: true,
    })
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

  // Mirrors SubagentJob's cancel hook for a held job provisioned when a child was prompted directly.
  const cancelHeld = (sessionID: SessionSchema.ID) =>
    Effect.gen(function* () {
      if (yield* deps.isActive(sessionID)) return
      const info = yield* deps.jobs.get(sessionID)
      const quiet = info?.quiet === true
      const caller = !quiet && (yield* deps.jobs.isCancelled(sessionID))
      const stop = CodeModeAgents.isStopping(sessionID)
        ? Effect.void
        : deps.stopTree
          ? deps.stopTree(sessionID)
          : deps.jobs.cancelSession(sessionID, { quiet: true }).pipe(Effect.asVoid)
      yield* cancelIdle(sessionID, stop, caller)
    })

  const prepare = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, outcome: SettleOutcome) {
    const period = periods.get(sessionID)
    periods.delete(sessionID)
    const priorHeld = held.get(sessionID)
    const observedJoin = priorHeld === undefined ? period?.subagentJoin : undefined
    // Detach prior held state while evaluating so a concurrent recheck cannot deliver alongside prepare.
    held.delete(sessionID)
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
      return yield* prepareFork(sessionID, outcome, period, initial)
    }
    const savedAfterSeq = priorHeld === undefined ? yield* deps.jobs.subagentAfterSeq(sessionID) : undefined
    if (shouldHoldOutcome(outcome) && reportEligible && initial?.parentID !== undefined) {
      const startedSeq = priorHeld ? priorHeld.startedSeq : (savedAfterSeq ?? period?.startedSeq)
      const boundGeneration = liveJob ? (period?.boundGeneration ?? priorHeld?.boundGeneration) : undefined
      const interrupt = deps.interrupt
      let provisioned = false
      while (true) {
        const version = yield* readVersion
        const blocking = yield* blockingFor(sessionID)
        if (blocking.length === 0) break
        if (version !== (yield* readVersion)) continue
        if (!provisioned) {
          if (liveJob) {
            yield* deps.jobs.hold(sessionID, startedSeq)
          }
          if (!liveJob) {
            const recovery = {
              kind: "subagent" as const,
              parentSessionID: initial.parentID,
              childSessionID: sessionID,
              agent: initial.agent ?? "subagent",
              description: initial.title ?? "Subagent",
              ...(startedSeq === undefined ? {} : { afterSeq: startedSeq }),
            }
            const waitHeld = deps.jobs.awaitHeld(sessionID).pipe(Effect.as(""))
            yield* deps.jobs.start({
              id: sessionID,
              type: "subagent",
              title: recovery.description,
              recovery,
              background: true,
              held: true,
              cancel: cancelHeld(sessionID),
              run: interrupt
                ? waitHeld.pipe(
                    Effect.onInterrupt(() =>
                      deps.jobs
                        .isCancelled(sessionID)
                        .pipe(Effect.flatMap((cancelled) => (cancelled ? interrupt(sessionID) : Effect.void))),
                    ),
                  )
                : waitHeld,
            })
          }
          provisioned = true
        }
        if ((yield* readVersion) !== version) continue
        // Publish into `held` before re-reading the version (store-then-load): a concurrent blocker
        // removal either sees this record in `held` or advances the version observed below.
        const record: Held = { startedSeq, boundGeneration, outcome }
        held.set(sessionID, record)
        if ((yield* readVersion) !== version) {
          if (held.get(sessionID) !== record || finishing.has(sessionID)) {
            return {
              mode: liveJob ? ("background" as const) : ("none" as const),
              commit: () => deps.store.release(sessionID),
              deliver: Effect.void,
            }
          }
          held.delete(sessionID)
          continue
        }
        yield* Effect.logInfo("Holding subagent report for blocking work", {
          sessionID,
          blockers: blocking.length,
          summary: blocking.slice(0, 5).map((item) =>
            item.kind === "job"
              ? `job:${item.recovery.kind}:${item.id}`
              : item.kind === "inbox"
                ? `inbox:${item.itemType}:${item.sessionID}`
                : `active:${item.sessionID}`,
          ),
        })
        return {
          mode: liveJob ? ("background" as const) : ("none" as const),
          commit: () => deps.store.release(sessionID),
          deliver: Effect.void,
        }
      }
    }
    const wasHeld = priorHeld !== undefined || savedAfterSeq !== undefined
    const cursor = priorHeld ? priorHeld.startedSeq : (savedAfterSeq ?? period?.startedSeq)
    const boundGeneration = period?.boundGeneration ?? priorHeld?.boundGeneration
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
          yield* close(sessionID)
          if (jobState.mode === "background") {
            yield* deps.jobs.deleteBackgroundRow(jobState.notificationID)
            box.postCommit = { type: "cleanup", notificationID: jobState.notificationID }
          }
          return
        }
        const resolved = yield* resolveBody(sessionID, outcome, cursor, jobState.mode, join, false, wasHeld)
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
        if (seq !== undefined) yield* recordGiven(sessionID, report.notificationID, seq)
        else yield* close(sessionID)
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
    opened.delete(sessionID)
    const unheard = Effect.fnUntraced(function* () {
      return (
        !initial?.parentID ||
        Automation.isRunSession(sessionID) ||
        CodeModeAgents.sessionMarker(sessionID, initial.metadata) !== undefined ||
        (yield* stopped(sessionID)) ||
        !(yield* owed(sessionID))
      )
    })
    // Fork (quiet reports): a period that ends with the child's own background work still running reports nothing.
    // Its Job stays open (SubagentJob waits on `wait`), so the child reports once, when a period ends with nothing
    // outstanding.
    if (!settles(outcome, running)) {
      const live = (yield* deps.jobs.currentGeneration(sessionID))?.running === true
      const forever = running.every(lasting)
      // With only lasting work left, a child that owes its parent nothing (a server from an answered task) is settled.
      if (!forever || live || !(yield* unheard())) {
        if (live && !waiting.has(sessionID)) waiting.set(sessionID, yield* Deferred.make<void>())
        if (forever) opened.add(sessionID)
        const mark = yield* told.get(sessionID)
        // One progress per task: a later end of the same task (a notice, a restart) keeps its words for the report.
        const first =
          (yield* given.get(sessionID))?.open !== true ||
          (mark !== undefined && deps.tasked !== undefined && (yield* deps.tasked(sessionID, mark)))
        const work = running
        const box: { seq?: number } = {}
        return {
          mode: "none" as const,
          commit: (seq?: number) => {
            box.seq = seq
            return deps.store.release(sessionID)
          },
          // Fork (report withheld): the parent hears once that the child waits, so a command nothing ends cannot leave it
          // silent for as long as that command lives. Not a report, and no wake: the notice waits for the parent's next
          // turn (a working child stays quiet to its parent), and the report still comes from the period that ends after
          // the work does.
          deliver: Effect.gen(function* () {
            if (!forever) return yield* tellWaiting(sessionID, initial, period, work)
            if (first && box.seq !== undefined) yield* tellProgress(sessionID, initial, period, work, box.seq)
          }).pipe(
            // After the progress, which opens the task: a plugin's answer to it can outlast the work.
            Effect.ensuring(
              forever
                ? settleUnwoken(sessionID, work).pipe(
                    Effect.ignoreCause({ log: "Warn", message: "Failed to settle a waiting subagent" }),
                    deps.scope ? Effect.forkIn(deps.scope) : Effect.forkDetach,
                  )
                : Effect.void,
            ),
          ),
        }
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
    if (jobState.mode === "none" && (yield* unheard())) {
      return {
        mode: jobState.mode,
        // Fork (report after cancel r2): a child's period its parent is not to hear is settled all the same: the next
        // report carries only answers to tasks given after it.
        commit: (seq?: number) =>
          deps.store
            .release(sessionID)
            .pipe(Effect.andThen(initial?.parentID && seq !== undefined ? settleQuiet(sessionID, seq) : Effect.void)),
        // Fork (waiting report): an older server may have settled this task at a report that listed running work.
        deliver: Effect.suspend(() => guarded(sessionID, redeliver(sessionID))),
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
          yield* close(sessionID)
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
        if (seq !== undefined) yield* recordGiven(sessionID, report.notificationID, seq)
        else yield* close(sessionID)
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
    close,
    redeliver: (sessionID: SessionSchema.ID) => guarded(sessionID, redeliver(sessionID)),
    reconcile,
  }
}
