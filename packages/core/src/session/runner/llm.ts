export * as SessionRunnerLLM from "./llm.js"

import { StreamEvent, Message } from "@opencode/ai/effect"
import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { Cause, Clock, Duration, Effect, Exit, Fiber, FiberMap, Layer, Scope } from "effect"
import type { SessionRouteStep } from "@opencode/plugin/effect/session"
import type { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import type { ExternalAgentModel, ExternalAgentUsage } from "@opencode/plugin/effect/agent"
import { Model as ModelCatalog } from "../../model.js"
import { Provider as ProviderCatalog } from "../../provider.js"
import { SessionUsage } from "../usage.js"
import { Provider } from "@opencode/schema/provider"
import { Database } from "../../database/database.js"
import { Bus } from "../../bus.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { ServerHandoff } from "../../codemode/handoff-signal.js"
import { Environment } from "../../environment/index.js"
import { ExternalAgent } from "../../external-agent.js"
import { Flag } from "../../flag.js"
import { LocationLifecycle } from "../../location-lifecycle.js"
import { Environments } from "../../environments.js"
import { SessionCwd } from "../cwd.js"
import { InstructionState } from "../instruction-state.js"
import { SessionCompaction } from "../compaction.js"
import { CodeModeRepl } from "../../codemode/repl.js"
import { SessionContext } from "../context.js"
import { SessionRunnerModel } from "./model.js"
import { SessionEvent } from "../event.js"
import { SessionInbox } from "../inbox.js"
import { SessionBackground } from "../background.js"
import { Job } from "../../job.js"
import type { Tool } from "../../tool.js"
import { SessionHistory } from "../history.js"
import { SessionModelRequest } from "../model-request.js"
import { SessionModelTransport } from "../model-transport.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { SessionStepRoute } from "../step-route.js"
import { SessionMessageTable } from "../sql.js"
import { SessionTitle } from "../title.js"
import { MediaLimit } from "../media-limit.js"
import { ThinkingSignature } from "../thinking-signature.js"
import { toSessionError } from "../to-session-error.js"
import { DrainResult, reach, Service, type Interface, type Position } from "./index.js"
import { Snapshot } from "../../snapshot.js"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { aiClient } from "../../effect/app-node-platform.js"
import { StepFailedError } from "../error.js"
import { SessionRunnerRetry } from "./retry.js"
import { SessionStep } from "./step.js"
import { PersistentPty } from "../../persistent-pty/index.js"
import { ToolOutput } from "../../tool-output.js"
import { Plugin } from "../../plugin.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { createStreamEventPublisher } from "./publish-stream-event.js"
import { Money } from "@opencode/schema/money"
import { StepReads } from "../../step-reads.js"
import { SessionSide } from "../side.js"

const MAX_MEDIA_RECOVERIES = 4

const MAX_STEPS_PROMPT =
  "This is your last step: tools won't run. Reply with what you did, what's left, and what to do next."

const CONTINUE_AFTER_OUTPUT_LIMIT =
  "Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces."

// The shortest wait of a held Step, so a hook that holds or refuses with a past time cannot spin.
const HOLD_MIN_MS = 1_000

const CONTINUE_AFTER_EMPTY_RESPONSE =
  "Your previous response had no visible output. Continue and produce a visible response."

const CONTINUE_AFTER_RELOAD =
  "The location reloaded while you were working. The user did not stop the turn or reject the tool use. Continue from where you left off without repeating completed work."

const hasVisibleAssistantOutput = (message: SessionMessage.Assistant) =>
  message.content.some((part) => part.type === "tool" || (part.type === "text" && part.text.trim() !== ""))

type DrainInput = Parameters<Interface["drain"]>[0]

/** Where a Step starts: a new one, or one a restart left unfinished (see SessionStepRoute). */
interface StepState {
  readonly route: SessionRouteStep
  readonly message: SessionMessage.ID
  readonly holds: number
}

/** Resolves where the next Step starts; a recovered waiting turn is charged its recovery as it leaves the wait. */
type Begin = Effect.Effect<StepState, StepFailedError>

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const flags = yield* Flag.Service
    const lifecycle = yield* LocationLifecycle.Service
    const store = yield* SessionStore.Service
    const context = yield* SessionContext.Service
    const modelTransport = yield* SessionModelTransport.Service
    const db = (yield* Database.Service).db
    const inbox = yield* SessionInbox.Service
    const compaction = yield* SessionCompaction.Service
    const plugins = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    const jobs = yield* Job.Service
    const title = yield* SessionTitle.Service
    const steps = yield* SessionStep.make
    const cwd = yield* SessionCwd.make
    const pty = yield* PersistentPty.Service
    const externals = yield* ExternalAgent.Service
    const sessionModels = yield* SessionRunnerModel.Service
    const catalogue = yield* ModelCatalog.Service
    const providerCatalogue = yield* ProviderCatalog.Service
    const handoff = yield* ServerHandoff.Service
    const repl = yield* CodeModeRepl.Service
    const mediaLimits = yield* MediaLimit.Service
    const signatures = yield* ThinkingSignature.Service
    // Title generation starts once input is visible and must not delay model execution.
    const titles = yield* FiberMap.make<SessionSchema.ID, void, never>()

    // Completes an assistant whose step never published a terminal, so its row cannot stay open.
    const settleAssistant = (sessionID: SessionSchema.ID, assistantMessageID: SessionMessage.ID) =>
      bus.publish(SessionEvent.Step.Failed, {
        sessionID,
        assistantMessageID,
        error: { type: "aborted", message: "Step interrupted" },
      })

    // Each drain is one turn and starts its own trace, whatever fiber woke it.
    const drain = Effect.fn("SessionRunner.drain", { root: true })(function* (input: DrainInput) {
      const sessionID = input.sessionID
      const promotable = input.promotable ?? "input"
      let at: Position = input.at ?? { _tag: "Fresh", forced: false }
      // The step allowance. `at` carries it for a handoff: a mid-turn reset to step 1 always runs
      // that step, which records the next position, before the next handoff can happen.
      let step = at._tag === "Continue" ? at.step : 1
      let entering = true
      // A recovered waiting turn charges its recovery budget as it leaves the wait (SessionRestart).
      const runnable = input.onRunnable ?? Effect.void
      // Input this drain starts on. A continued turn, or one between turns, carries none: it goes on with a turn already
      // started.
      const pending =
        at._tag === "Fresh" ? yield* SessionInbox.boundary(db, sessionID, reach(at, entering, promotable)) : undefined
      if (at._tag === "Fresh" && !at.forced && (pending?._tag === "Empty" || pending?._tag === "Parked"))
        return DrainResult.Complete()
      // A control can take over a boundary after its step hook ran; the rerun isn't the first step again.
      let hooked = false
      // Fork (turn ends when the model stops): a root session (no parent) ends its execution with each turn. Read from
      // the Session its first Step prepared with (StepReads): it is asked only once a Step ran, and a parent never changes.
      let root = false
      // Whether this drain ran a step: a move's destination drain, which ran none, still takes what waits.
      let stepped = false
      // Whether an idle hook kept this execution working past its turn's end, until the next step runs.
      let kept = false
      yield* plugins.awaitActivation
      // Fork (wake hook): before anything is delivered or loaded, so what a hook changes (the Session's model) holds for
      // the whole turn.
      if (pending !== undefined && pending._tag !== "Empty")
        yield* hooks.trigger("session", "experimental.wake", { sessionID }).pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning("wake hook failed", { sessionID, cause: Cause.pretty(cause) }),
          ),
        )
      yield* settleStaleCompactions(sessionID)
      yield* settleStaleToolCalls(sessionID)

      const advanceToStep = Effect.fn("SessionRunner.advanceToStep")((begin: Begin) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            while (true) {
              if (lifecycle.isClosed()) {
                yield* restore(modelTransport.close(sessionID))
                return DrainResult.Reloaded({ at })
              }
              // Location entry and idle boundaries allow queued controls, not necessarily queued prompts.
              const pending = yield* inbox.serialized(
                sessionID,
                Effect.gen(function* () {
                  const next = yield* SessionInbox.boundary(db, sessionID, reach(at, entering, promotable))
                  if (next._tag !== "Control") return next
                  const item = next.item
                  if (item.type === "compaction") {
                    // A compaction is runnable work: a recovered waiting turn is charged before it is delivered.
                    yield* runnable
                    yield* bus.publishAll([
                      [SessionEvent.InboxDelivered, { sessionID, inboxID: item.id }],
                      [
                        SessionEvent.Compaction.Started,
                        { sessionID, reason: item.payload.reason ?? "manual", inputID: item.id },
                      ],
                    ])
                  }
                  if (item.type === "move")
                    yield* restore(
                      Effect.gen(function* () {
                        yield* modelTransport.close(sessionID)
                        yield* bus.publishAll([
                          [SessionEvent.InboxDelivered, { sessionID, inboxID: item.id }],
                          [SessionEvent.Moved, { sessionID, ...item.payload }],
                        ])
                      }),
                    )
                  return next
                }),
              )
              // Anything but a steer outside a turn starts a fresh one, with a fresh step allowance.
              const steered =
                pending._tag === "Control"
                  ? pending.item.delivery === "steer"
                  : pending._tag === "Promote" && pending.items[0].delivery === "steer"
              if (at._tag !== "Continue" && !steered) {
                entering = true
                step = 1
              }
              // The destination drain picks up unforced: the move itself was this boundary's work.
              if (pending._tag === "Control" && pending.item.type === "move")
                return DrainResult.Moved({ at: at._tag === "Fresh" ? { _tag: "Fresh", forced: false } : at })
              if (pending._tag === "Control") {
                const inputID = pending.item.id
                // Fork: the reason the request recorded (an idle compaction's "idle"), else upstream's "manual".
                const recorded = pending.item.type === "compaction" ? pending.item.payload.reason : undefined
                const compacted = yield* restore(
                  Effect.gen(function* () {
                    yield* plugins.awaitActivation
                    const selected = yield* context.select(sessionID)
                    const model = yield* context.resolveModel(selected.session, {
                      kind: "compaction",
                      agent: selected.agent.id,
                    })
                    // Preview updates without admitting them after the already-delivered compaction marker.
                    const history = yield* SessionHistory.preview(db, sessionID, selected.instructions, model)
                    const result = yield* compaction.compact({
                      reason: "manual",
                      recorded,
                      inputID,
                      context: {
                        session: selected.session,
                        agent: selected.agent,
                        tools: selected.tools,
                        model,
                        initial: history.initial,
                        messages: history.messages,
                        messageSeqs: history.messageSeqs,
                      },
                    })
                    if (result.status === "completed") mediaLimits.clearSession(sessionID)
                    return result
                  }).pipe(
                    Effect.catch((error) =>
                      bus.publish(SessionEvent.Compaction.Failed, {
                        sessionID,
                        reason: recorded ?? "manual",
                        inputID,
                        error: toSessionError(error),
                      }),
                    ),
                  ),
                ).pipe(Effect.exit)
                if (Exit.isFailure(compacted)) {
                  yield* bus.publish(SessionEvent.Compaction.Failed, {
                    sessionID,
                    reason: recorded ?? "manual",
                    error: Cause.hasInterruptsOnly(compacted.cause)
                      ? { type: "aborted", message: "Compaction cancelled" }
                      : { type: "compaction.failed", message: Cause.pretty(compacted.cause) },
                    inputID,
                  })
                  return yield* Effect.failCause(compacted.cause)
                }
                if (at._tag === "Fresh") at = { _tag: "Fresh", forced: false }
                continue
              }
              // Fork (turn ends when the model stops): a root's turn ends when its model stops, whatever waits: the
              // execution ends (its idle marker), and what waits starts the next turn as a new one (the coordinator's
              // successor). A subagent's turn takes what waits, as before.
              // (A drain that ran no step, as a move's destination, still takes what waits: its turn ended before it.)
              // Queued input (Parked, for a steer-scoped drain) ends it too, rather than the execution's doorbell taking it.
              if (at._tag === "BetweenTurns" && stepped && root && !kept) {
                const waited = yield* SessionInbox.has(db, sessionID, "input")
                yield* restore(
                  SessionBackground.outstanding(jobs, store, sessionID).pipe(
                    Effect.flatMap((background) =>
                      hooks.trigger("session", "experimental.idle", { sessionID, background }),
                    ),
                  ),
                )
                // Input the idle hook admitted (a plugin keeping the session working, as the goal plugin does) goes on in
                // this execution, as before: the plugin chose to keep it working.
                if (!waited && (yield* SessionInbox.has(db, sessionID, "input"))) {
                  kept = true
                  continue
                }
                return DrainResult.TurnEnded()
              }
              if ((at._tag === "BetweenTurns" || (at._tag === "Fresh" && !at.forced)) && pending._tag !== "Promote") {
                // Control-only drains such as a manual compaction never ran the model, so they skip the hook.
                if (pending._tag === "Parked" || at._tag !== "BetweenTurns") return DrainResult.Complete()
                // The Session would go idle; a plugin may admit input to keep this execution working.
                yield* restore(
                  SessionBackground.outstanding(jobs, store, sessionID).pipe(
                    Effect.flatMap((background) =>
                      hooks.trigger("session", "experimental.idle", { sessionID, background }),
                    ),
                  ),
                )
                if (!(yield* SessionInbox.has(db, sessionID, "input"))) return DrainResult.Complete()
                continue
              }
              // Fork (Step reads): the Step's preparation reads its Session and credentials once (StepReads).
              const reads = StepReads.make()
              const ready = yield* restore(
                Effect.gen(function* () {
                  const state = yield* begin
                  const selected = yield* prepareContext(sessionID, state.route)
                  const scope = entering && at._tag !== "Continue" ? promotable : "steer"
                  // Before the prompt this step delivers, so taking back an interrupted prompt still finds it unanswered.
                  yield* recordStep(
                    sessionID,
                    !hooked && (at._tag === "Fresh" || (at._tag === "BetweenTurns" && !steered)),
                    yield* delivers(sessionID, scope),
                  )
                  hooked = true
                  // Delivery re-plans after preparation; only a fresh turn's entry may take a queued prompt.
                  // Fork (held notices): a boundary outside a running turn starts one; held notices ride with it.
                  const promoted = yield* inbox.promote(sessionID, scope, hooks, at._tag !== "Continue")
                  // A control admitted during context preparation owns this boundary.
                  if (promoted === undefined) return undefined
                  const untitled =
                    promoted > 0 && !selected.session.parentID && SessionTitle.isUntitled(selected.session)
                  if (promoted > 0) step = 1
                  // The Step loads its model and history itself, so a routing hold waits there, after delivery.
                  return { _tag: "Ready" as const, selection: selected, state, reads, untitled }
                }).pipe(
                  Effect.provideService(StepReads.Current, reads),
                  Effect.onExit((exit) => (Exit.isSuccess(exit) && exit.value ? Effect.void : StepReads.close(reads))),
                ),
              )
              if (ready) return ready
            }
          }),
        ),
      )

      // Only the drain's first Step can be one a shutdown or crash left unfinished.
      let first = true
      while (true) {
        let state: StepState | undefined
        // Resolved once per Step, as it is about to route: a Step the claim's record names continues as itself (same
        // routing id, send history and hold), and a held one first waits out its hold, before anything routes or
        // sends for it again. Any other Step is new; its routing identity doubles as its first assistant message.
        // The end of that wait is where a recovered waiting turn becomes runnable, so its recovery is charged there,
        // before anything routes.
        const begin = Effect.suspend(() => {
          if (state) return Effect.succeed(state)
          const recover = first
          first = false
          return (recover ? SessionStepRoute.read(db, sessionID) : Effect.succeed(undefined)).pipe(
            Effect.tap((resumed) => (resumed?.hold ? awaitHold(sessionID, resumed, resumed.hold) : Effect.void)),
            Effect.tap(() => runnable),
            Effect.map((resumed): StepState => {
              const stepID = SessionMessage.ID.create()
              return resumed
                ? {
                    route: resumed.next,
                    // A held Step's message is still empty; one an attempt may have written to stays as it is.
                    message: resumed.hold ? resumed.message : stepID,
                    holds: resumed.holds,
                  }
                : { route: { id: stepID, attempt: 1 }, message: stepID, holds: 0 }
            }),
            Effect.tap((resolved) => Effect.sync(() => (state = resolved))),
          )
        })
        const next = yield* advanceToStep(begin)
        if (next._tag !== "Ready") return next
        root = next.selection.session.parentID === undefined
        hooked = false
        const continuing = yield* Effect.gen(function* () {
          const external = yield* externalOf(next.selection.session, next.selection.agent.id)
          const titling = next.untitled
            ? FiberMap.run(titles, input.sessionID, title.generate(input.sessionID), { onlyIfMissing: true })
            : Effect.void
          if (!external)
            return yield* runStep(next.selection, step, next.state, input.interruption, input.stopReason, titling)
          yield* StepReads.closeCurrent
          yield* titling
          return yield* runExternal(next.selection, external, next.state)
        }).pipe(Effect.provideService(StepReads.Current, next.reads), Effect.ensuring(StepReads.close(next.reads)))
        // Completed: the next Step routes on its own.
        yield* SessionStepRoute.clear(db, [sessionID])
        step++
        at = continuing ? { _tag: "Continue", step } : { _tag: "BetweenTurns" }
        entering = false
        stepped = true
        kept = false
      }
    })

    // The external agent a session's Step runs on: the one its selected model's provider names (dispatch by model,
    // whatever the agent), else the one its agent is; undefined for a Step the host runs. Selecting reads no package.
    const externalOf = (session: SessionSchema.Info, agent: Agent.ID | undefined) =>
      sessionModels.select(session, catalogue.available).pipe(
        Effect.map((selected) => externals.dispatch(agent, selected.ref)),
        Effect.orElseSucceed(() => externals.dispatch(agent, undefined)),
      )

    // Hook output is context, not input: written straight to history, so it never wakes the session or counts as a prompt.
    const recordStep = Effect.fn("SessionRunner.recordStep")(function* (
      sessionID: SessionSchema.ID,
      first: boolean,
      delivers?: { readonly user: boolean; readonly waiting: number },
    ) {
      const event = yield* hooks.trigger("session", "experimental.step", { sessionID, first, delivers, messages: [] })
      yield* Effect.forEach(event.messages, (item) =>
        bus.publish(SessionEvent.Synthetic, {
          sessionID,
          text: item.text,
          description: item.description,
          metadata: item.metadata,
        }),
      )
      return event.messages.length > 0
    })

    // Fork (user first): what the boundary at `scope` is about to deliver, for the step hook: whether a user's prompt, and
    // how many other inputs stay waiting behind it.
    const delivers = Effect.fn("SessionRunner.delivers")(function* (
      sessionID: SessionSchema.ID,
      scope: SessionInbox.Promotable,
    ) {
      const next = yield* SessionInbox.boundary(db, sessionID, scope)
      const taken = next._tag === "Promote" ? next.items : []
      const waiting =
        (yield* SessionInbox.waitingInputs(db, sessionID)) - taken.filter((item) => item.type !== "user").length
      return { user: taken.some((item) => item.type === "user"), waiting: Math.max(0, waiting) }
    })

    const prepareContext = Effect.fn("SessionRunner.prepareContext")(function* (
      sessionID: SessionSchema.ID,
      route: SessionRouteStep,
    ) {
      // Plugins can reload mid-turn; each step and retry must read the settled agents, models and skills.
      yield* plugins.awaitActivation
      // An external agent's Step never reaches a model, so it is not routed.
      const session = yield* store.get(sessionID)
      const external = session !== undefined && (yield* externalOf(session, session.agent)) !== undefined
      const selected = yield* context.select(sessionID, external ? undefined : { step: route })
      // A blocked initial instruction baseline must leave admitted input pending.
      yield* InstructionState.prepare(db, bus, selected.instructions, sessionID)
      return selected
    })

    const loadContext = Effect.fn("SessionRunner.loadContext")(function* (selected: SessionContext.Selection) {
      const loaded = yield* context.load(selected)
      if (selected.replModeKey !== undefined && CodeModeRepl.needsEmptyNotice(loaded.messages)) {
        if (yield* repl.isEmpty(db, selected.session.id, selected.replModeKey)) {
          yield* bus.publish(SessionEvent.Synthetic, {
            sessionID: selected.session.id,
            text: CodeModeRepl.EMPTY_NOTICE,
            description: "Code Mode REPL reset",
            metadata: { notice: CodeModeRepl.NOTICE_KIND },
          })
          return yield* context.load(selected)
        }
      }
      return loaded
    })

    /** Owns logical Step policy; each attempt owns its streaming, tools, and durable settlement. */
    // The one host wait for a held Step: shown as the Step's retry state, interruptible. A Step recovered after a
    // restart waits out the rest of its hold here too, so its deadline outlives the process that set it.
    const awaitHold = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      state: Pick<StepState, "message" | "holds">,
      hold: NonNullable<SessionStepRoute.Record["hold"]>,
    ) {
      const now = yield* Clock.currentTimeMillis
      // A recovered hold that already ended has nothing left to show or wait for.
      if (hold.until <= now) return
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID,
        agent: hold.agent,
        model: hold.model,
        assistantMessageID: state.message,
        started: now,
      })
      yield* bus.publish(SessionEvent.RetryScheduled, {
        sessionID,
        assistantMessageID: state.message,
        attempt: state.holds,
        at: hold.until,
        error: { type: "route.deferred", message: hold.reason },
      })
      if (hold.until > now) yield* Effect.sleep(Duration.millis(hold.until - now))
    })

    /**
     * One Step of an external agent: its plugin's runner, called in place of the model loop. The reply streams through
     * the Step's publisher as a model's text does, a hold waits as a routing hold does, and a stop interrupts the runner.
     * The turn ends with the Step: an external agent never asks for a continuation.
     */
    const runExternal = Effect.fn("SessionRunner.runExternal")(function* (
      selection: SessionContext.Selection,
      external: ExternalAgent.Dispatch,
      state: StepState,
    ) {
      const session = selection.session
      const sessionID = session.id
      const agent = selection.agent.id
      const run = external.run
      externals.ran(external.id, sessionID)
      const prompt = turnInput(yield* store.context(sessionID))
      // The step's model and its display facts. The publisher reads them when the step starts (its first write), so
      // a model the runner names before then is the one the step shows while it runs.
      const step: {
        model: Model.Ref
        metadata?: Record<string, unknown>
        pricedAs?: { readonly providerID: string; readonly modelID: string }
        /** A runner that names no model prices nothing, as before: its step's model is only a stand-in. */
        named?: boolean
      } = {
        // A Step dispatched by its model runs on that model from its first turn.
        model:
          external.selected ??
          session.model ??
          Model.Ref.make({ providerID: Provider.ID.make("external"), id: Model.ID.make(agent) }),
      }
      let sessionModel = session.model
      const publisher = createStreamEventPublisher(bus, {
        sessionID,
        agent,
        get model() {
          return step.model
        },
        get metadata() {
          return step.metadata
        },
        metadataKey: "external",
        started: yield* Clock.currentTimeMillis,
        assistantMessageID: state.message,
      })
      // A named model becomes the step's (until it starts) and the session's, as a native step's model is.
      const nameModel = (named: ExternalAgentModel) =>
        Effect.gen(function* () {
          const ref = Model.Ref.make({
            providerID: Provider.ID.make(named.providerID),
            id: Model.ID.make(named.id),
            ...(named.variant ? { variant: Model.VariantID.make(named.variant) } : {}),
          })
          step.pricedAs = named.pricedAs
          step.named = true
          if (!publisher.hasStarted()) {
            step.model = ref
            const display = {
              ...(named.name === undefined ? {} : { name: named.name }),
              ...(named.contextLimit === undefined ? {} : { contextLimit: named.contextLimit }),
            }
            step.metadata = Object.keys(display).length > 0 ? { model: display } : undefined
          }
          if (
            sessionModel?.providerID === ref.providerID &&
            sessionModel.id === ref.id &&
            sessionModel.variant === ref.variant
          )
            return
          yield* bus.publish(SessionEvent.ModelSelected, { sessionID, model: ref, previous: sessionModel })
          sessionModel = ref
        })
      // The step's usage in the fields a model step fills; with no cost given, the catalogue's prices give it.
      const recorded = (used: ExternalAgentUsage) =>
        Effect.gen(function* () {
          const tokens = {
            input: used.inputTokens ?? 0,
            output: used.outputTokens ?? 0,
            reasoning: used.reasoningTokens ?? 0,
            cache: { read: used.cacheReadTokens ?? 0, write: used.cacheWriteTokens ?? 0 },
          }
          if (used.cost !== undefined) return { tokens, cost: Money.USD.make(used.cost) }
          if (!step.named) return { tokens, cost: Money.USD.zero }
          const priced = step.pricedAs ?? { providerID: step.model.providerID, modelID: step.model.id }
          const providerID = Provider.ID.make(priced.providerID)
          const modelID = Model.ID.make(priced.modelID)
          // The location's model as configured, else the catalogue's (models.dev) entry of a provider not connected here.
          const info =
            (yield* catalogue.get(providerID, modelID)) ??
            (yield* providerCatalogue.snapshot()).records.get(providerID)?.models.get(modelID)
          return { tokens, cost: info ? SessionUsage.calculateCost(info.cost, tokens) : Money.USD.zero }
        })
      // The last usage reported mid-step: a step that returns none, or fails, records it.
      let latest: SessionUsage.Recorded | undefined
      const usage = (used: ExternalAgentUsage) =>
        Effect.gen(function* () {
          if (used.model) yield* nameModel(used.model)
          const { tokens, cost } = yield* recorded(used)
          latest = { tokens, cost }
          yield* bus.publish(SessionEvent.Step.Usage, {
            sessionID,
            assistantMessageID: yield* publisher.startAssistant(),
            cost,
            tokens,
          })
        })
      let holds = state.holds
      // The block (text or reasoning) the runner is writing; another kind of write, or a tool call, ends it.
      let open: { readonly kind: "text" | "reasoning"; readonly id: string } | undefined
      let blocks = 0
      // An open block's text so far is recorded durably soon after it is written (a partial end), so a reader that
      // arrives mid-block (an API read, a TUI opened later) has it before the runner's next part, as a model's
      // continuous stream would give it. Writes stream on as deltas in between.
      const lifetime = yield* Scope.make()
      let pending: Fiber.Fiber<void> | undefined
      const settle = Effect.gen(function* () {
        if (pending) {
          const fiber = pending
          pending = undefined
          yield* Fiber.interrupt(fiber)
        }
      })
      const schedule = (block: { readonly kind: "text" | "reasoning"; readonly id: string }) =>
        Effect.gen(function* () {
          if (pending) return
          pending = yield* Effect.sleep(EXTERNAL_CHECKPOINT).pipe(
            Effect.andThen(
              Effect.suspend(() => (open === block ? publisher.checkpoint(block.kind, block.id) : Effect.void)),
            ),
            Effect.ensuring(Effect.sync(() => void (pending = undefined))),
            Effect.forkIn(lifetime),
          )
        })
      const end = Effect.gen(function* () {
        yield* settle
        const block = open
        open = undefined
        if (block === undefined) return
        yield* publisher.publish(
          block.kind === "text" ? StreamEvent.textEnd({ id: block.id }) : StreamEvent.reasoningEnd({ id: block.id }),
        )
      })
      const write = (kind: "text" | "reasoning", delta: string) =>
        Effect.gen(function* () {
          if (open?.kind !== kind) {
            yield* end
            const id = `${kind}-${blocks++}`
            open = { kind, id }
            yield* publisher.publish(
              kind === "text" ? StreamEvent.textStart({ id }) : StreamEvent.reasoningStart({ id }),
            )
          }
          const block = open!
          yield* publisher.publish(
            kind === "text"
              ? StreamEvent.textDelta({ id: block.id, text: delta })
              : StreamEvent.reasoningDelta({ id: block.id, text: delta }),
          )
          yield* schedule(block)
        })
      // Tool calls the runner made, recorded as hosted calls: the host neither executes them nor asks permission,
      // and no tool hook fires. A call still open when the turn ends is failed below, never left running.
      const calls = new Map<string, { settled: boolean; metadata: Tool.Metadata }>()
      const meta = (
        call: { metadata: Tool.Metadata },
        input: { readonly title?: string; readonly metadata?: Record<string, unknown>; readonly output?: string },
      ) => {
        call.metadata = {
          ...call.metadata,
          ...(input.metadata as Tool.Metadata | undefined),
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.output === undefined ? {} : { output: input.output }),
        }
        return call.metadata
      }
      const tool = (input: {
        readonly callID: string
        readonly tool: string
        readonly input: Record<string, unknown>
        readonly title?: string
      }) =>
        Effect.gen(function* () {
          if (calls.has(input.callID))
            return yield* Effect.die(new Error(`Duplicate external tool call: ${input.callID}`))
          yield* end
          const call = { settled: false, metadata: {} as Tool.Metadata }
          calls.set(input.callID, call)
          yield* publisher.publish(
            StreamEvent.toolCall({ id: input.callID, name: input.tool, input: input.input, providerExecuted: true }),
          )
          if (input.title !== undefined) yield* publisher.progress(input.callID, meta(call, { title: input.title }))
          const settle = Effect.sync(() => {
            if (call.settled) return false
            call.settled = true
            return true
          })
          return {
            update: (update: {
              readonly title?: string
              readonly metadata?: Record<string, unknown>
              readonly output?: string
            }) =>
              Effect.suspend(() => (call.settled ? Effect.void : publisher.progress(input.callID, meta(call, update)))),
            complete: (result: {
              readonly output: string
              readonly title?: string
              readonly metadata?: Record<string, unknown>
            }) =>
              Effect.gen(function* () {
                if (!(yield* settle)) return
                // The output so far gives way to the final output, the part's content.
                const { output: _, ...metadata } = meta(call, { title: result.title, metadata: result.metadata })
                yield* publisher.toolExecution(input.callID, input.tool, {
                  content: [{ type: "text", text: result.output }],
                  metadata,
                })
              }),
            fail: (message: string) =>
              Effect.gen(function* () {
                if (!(yield* settle)) return
                yield* publisher.failTool(input.callID, { type: "tool.execution", message }, call.metadata)
              }),
          }
        })
      const turn = {
        sessionID,
        parentID: session.parentID,
        agent,
        prompt,
        ...(external.selected
          ? {
              selected: {
                providerID: external.selected.providerID,
                id: external.selected.id,
                // A session stores "no variant named" as "default": the runner is told of a variant only when one is named.
                ...(external.selected.variant === undefined || external.selected.variant === "default"
                  ? {}
                  : { variant: external.selected.variant }),
              },
            }
          : {}),
        text: (delta: string) => write("text", delta),
        reasoning: (delta: string) => write("reasoning", delta),
        tool,
        model: nameModel,
        usage,
        hold: (input: { readonly reason: string; readonly until: number }) =>
          Effect.suspend(() =>
            awaitHold(sessionID, { message: state.message, holds: ++holds }, { ...input, agent, model: step.model }),
          ),
      }
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const exit = yield* restore(run(turn)).pipe(Effect.exit)
          const interrupted = Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
          // Stopped before it wrote anything: nothing is recorded, as for a model Step stopped before its request.
          yield* settle
          yield* Scope.close(lifetime, Exit.void)
          if (interrupted && !publisher.hasStarted()) return yield* Effect.interrupt
          yield* publisher.flush()
          // A call the runner left open ends with its turn.
          yield* publisher.failUnsettledTools(
            interrupted
              ? { type: "aborted", message: "Tool execution aborted" }
              : Exit.isSuccess(exit)
                ? { type: "tool.execution", message: "The agent's turn ended before this call finished" }
                : { type: "tool.execution", message: "The agent's turn failed before this call finished" },
          )
          if (Exit.isSuccess(exit)) {
            const used = exit.value ?? undefined
            if (used?.model) yield* nameModel(used.model)
            const final = used ? yield* recorded(used) : (latest ?? (yield* recorded({})))
            yield* publisher.streamed()
            yield* bus.publish(SessionEvent.Step.Ended, {
              sessionID,
              assistantMessageID: yield* publisher.startAssistant(),
              finish: "stop",
              cost: final.cost,
              tokens: final.tokens,
            })
            return false
          }
          const failure = Exit.findErrorOption(exit)
          const error = interrupted
            ? { type: "aborted", message: "Step interrupted" }
            : {
                type: "external",
                message: failure._tag === "Some" ? failure.value.message : Cause.pretty(exit.cause),
              }
          yield* publisher.failAssistant(error)
          yield* publisher.publishStepFailure(latest)
          if (interrupted) return yield* Effect.interrupt
          return yield* new StepFailedError({ error })
        }),
      )
    })

    const runStep = Effect.fn("SessionRunner.runStep")(function* (
      first: SessionContext.Selection,
      step: number,
      state: StepState,
      interruption: DrainInput["interruption"],
      stopReason: DrainInput["stopReason"],
      /** Starts the session's title, once the Step's model is resolved: an unavailable model fails before any title request. */
      titling: Effect.Effect<unknown>,
    ) {
      const sessionID = first.session.id
      let assistantMessageID = state.message
      const retry = yield* SessionRunnerRetry.make(bus, sessionID)
      let initial: SessionContext.Selection | undefined = first
      let recoverOverflow = true
      let mediaRecoveries = MAX_MEDIA_RECOVERIES
      let recoverSignature = true
      let recoverContinuation = true
      let retryAttempt: number | undefined
      // Routing identity of this Step across holds, refusals, retries and restarts.
      let route = state.route
      let holds = state.holds
      // The model of the Step's last attempt that may have reached its provider. Sticky: a later hold, refusal or
      // routing decision never clears it, so every later attempt of the Step stays on that provider.
      let pinned = route.previous?.sent ? route.previous.model : undefined
      // A routing hook's ask to compact before this Step's request was honored.
      let forced = false
      const reroute = (attempt?: { readonly model: Model.Ref; readonly sent: boolean }) => {
        if (attempt?.sent) pinned = attempt.model
        const previous = pinned ? { model: pinned, sent: true } : (attempt ?? route.previous)
        route = { id: route.id, attempt: route.attempt + 1, ...(previous ? { previous } : {}) }
      }
      const persist = (hold?: SessionStepRoute.Record["hold"]) =>
        SessionStepRoute.write(db, sessionID, {
          next: route,
          message: assistantMessageID,
          holds,
          ...(hold ? { hold } : {}),
        })
      let immediate = false
      let titled = false
      // Holds the Step until `until` (at least HOLD_MIN_MS away), recorded before the wait so a restart honors it.
      const hold = Effect.fnUntraced(function* (input: {
        readonly agent: Agent.ID
        readonly model: Model.Ref
        readonly reason: string
        readonly until?: number
      }) {
        immediate = false
        const now = yield* Clock.currentTimeMillis
        const until = Math.ceil(Math.max(input.until ?? now, now + HOLD_MIN_MS))
        holds++
        const held = { until, reason: input.reason, model: input.model, agent: input.agent }
        yield* persist(held)
        yield* awaitHold(sessionID, { message: assistantMessageID, holds }, held)
      })
      let compactedSinceStep = false
      while (true) {
        // Reuse boundary preparation once; retries refresh context without delivering more input.
        // Fork (Step reads): a retry reads the store again.
        if (initial === undefined) yield* StepReads.closeCurrent
        const selection = initial ?? (yield* prepareContext(sessionID, route))
        initial = undefined
        // A Step's first load may reset the Code Mode REPL; a retry refreshes context without that notice.
        const routed = yield* (retryAttempt === undefined ? loadContext : context.load)(selection).pipe(
          Effect.catchTag("SessionRunnerModel.RouteDeferred", (held) =>
            Effect.succeed({ _tag: "Held" as const, held }),
          ),
        )
        if ("_tag" in routed) {
          // Nothing was attempted: the Step's send history (`previous`) carries over unchanged.
          reroute()
          yield* hold({
            agent: selection.agent.id,
            model: routed.held.model,
            reason: routed.held.reason,
            until: routed.held.until,
          })
          continue
        }
        if (!titled) yield* titling
        titled = true
        const checked = routed
        const checkedEstimate = SessionCompaction.estimatePrompt(checked)
        // A routing hook's ask to compact first is honored once per Step; a later ask in the Step is ignored.
        const force = checked.model.compact === true && !forced
        if (force) forced = true
        const compacted = yield* compaction.compact({
          reason: "auto",
          context: checked,
          estimate: checkedEstimate,
          ...(force ? { force } : {}),
        })
        // A compaction only asked for fails without failing the Step: the request goes on uncompacted.
        if (compacted.status === "failed" && force)
          yield* Effect.logWarning("compaction a routing hook asked for failed; sending uncompacted", {
            sessionID,
            error: compacted.error,
          })
        else if (compacted.status === "failed") return yield* new StepFailedError({ error: compacted.error })
        if (compacted.status === "completed") {
          mediaLimits.clearSession(sessionID)
          assistantMessageID = SessionMessage.ID.create()
          reroute()
          compactedSinceStep = true
          continue
        }
        // Only once the check has passed, so what the hook records can't start another compaction.
        let loaded = checked
        if (compactedSinceStep && (yield* recordStep(sessionID, false))) {
          compactedSinceStep = false
          const reloaded = yield* prepareContext(sessionID, route).pipe(
            Effect.flatMap(context.load),
            Effect.catchTag("SessionRunnerModel.RouteDeferred", (held) =>
              Effect.succeed({ _tag: "Held" as const, held }),
            ),
          )
          if ("_tag" in reloaded) {
            // The recorded context is in history: the next attempt after the hold loads it.
            reroute()
            yield* hold({
              agent: selection.agent.id,
              model: reloaded.held.model,
              reason: reloaded.held.reason,
              until: reloaded.held.until,
            })
            continue
          }
          loaded = reloaded
        }
        compactedSinceStep = false
        const estimate = loaded === checked ? checkedEstimate : SessionCompaction.estimatePrompt(loaded)
        yield* compaction.precompute(Effect.succeed(loaded), estimate)
        const stepLimitReached = loaded.agent.info.steps !== undefined && step >= loaded.agent.info.steps
        const endsTurnTool =
          (yield* flags.enabled("codemode_agents")) &&
          CodeModeAgents.sessionMarker(loaded.session.id, loaded.session.metadata)?.structured === true
            ? CodeModeAgents.OUTPUT_TOOL
            : undefined
        const transcript = SessionModelRequest.baseTranscript({
          agent: loaded.agent.info,
          model: loaded.model,
          initial: loaded.initial,
          messages: loaded.messages,
          attachmentPaths: loaded.attachmentPaths,
          ...(loaded.added ? { added: { tools: loaded.added, at: SessionSide.ownStart(loaded.messages) } } : {}),
        })
        const prepared = yield* context.request
          .primary({
            session: loaded.session,
            agent: loaded.agent.id,
            model: loaded.model,
            tools: loaded.tools,
            added: loaded.added,
            system: transcript.system,
            messages: stepLimitReached
              ? [
                  ...transcript.messages,
                  Message.assistant(
                    endsTurnTool === undefined
                      ? MAX_STEPS_PROMPT
                      : `This is your last step: only ${endsTurnTool} will run. Call ${endsTurnTool} now with your result.`,
                  ),
                ]
              : transcript.messages,
            messageSeqs: loaded.messageSeqs,
            webSocket: "session",
            inputTokens: estimate,
            step: route,
          })
          .pipe(
            // The hook event holds every message from before images are bounded, screenshots included, and is a separate
            // copy once a plugin hook has rewritten it. The step and its tool callbacks live as long as the slowest tool,
            // so they keep only what they use.
            Effect.map((prepared) => ({
              request: prepared.request,
              options: prepared.options,
              context: prepared.context,
              retry: prepared.retry,
              refused: prepared.refused,
              executeTool: prepared.executeTool,
            })),
          )
        // Fork (Step reads): prepared; the attempt, its tools and hooks read the store again.
        yield* StepReads.closeCurrent
        const activeCwd = yield* cwd.current(sessionID)
        // Written ahead: until this attempt is known not sent, a restart treats it as possibly sent and pins its
        // provider for the rest of the Step.
        yield* SessionStepRoute.write(db, sessionID, {
          next: { id: route.id, attempt: route.attempt + 1, previous: { model: loaded.model.ref, sent: true } },
          message: assistantMessageID,
          holds,
        })
        const outcome = yield* steps
          .attempt({
            isLocationClosed: lifecycle.isClosed,
            interruption,
            stopReason,
            handoffPrepared: () => pty.handoffPrepared() || handoff.active(),
            sessionID,
            assistantMessageID,
            agent: loaded.agent.id,
            model: loaded.model,
            prepared: {
              ...prepared,
              // A tool call can arrive during a reload; its permission check reads the session's agent.
              executeTool: (call) => plugins.awaitActivation.pipe(Effect.andThen(prepared.executeTool(call))),
            },
            ...(endsTurnTool === undefined ? {} : { endsTurnTool }),
            ...(stepLimitReached ? { lastStep: true } : {}),
            hasBackgroundWork: (yield* SessionBackground.outstanding(jobs, store, sessionID)).length > 0,
            retryAttempt,
            retry: (cause, error, proposed) =>
              retry.decide({
                cause,
                error,
                agent: loaded.agent.id,
                model: loaded.model.ref,
                hook: prepared.retry,
                retry: proposed,
              }),
            recoverContinuation,
            recoverOverflow: Effect.suspend(() =>
              recoverOverflow
                ? compaction
                    .compact({ reason: "overflow", context: loaded, estimate })
                    .pipe(Effect.map((result) => result.status === "completed"))
                : Effect.succeed(false),
            ),
            recoverMedia: (failure, request) =>
              Effect.sync(() => {
                if (mediaRecoveries <= 0) return false
                const media = SessionModelRequest.measureMedia(request.messages)
                if (failure.reason._tag === "MediaLimit") {
                  const detail = [failure.message, failure.reason.body]
                    .filter((v): v is string => Boolean(v))
                    .join("\n")
                  return mediaLimits.recordCountFailure(sessionID, loaded.model, detail, media.counts)
                }
                return mediaLimits.recordPayloadFailure(sessionID, loaded.model, media.bytes)
              }),
            recoverSignature: Effect.sync(() => {
              if (!recoverSignature) return false
              signatures.reject(loaded.model)
              return true
            }),
          })
          .pipe(Effect.provideService(Environment.CurrentWorkingDirectory, activeCwd))
        retryAttempt = undefined
        const completed = yield* SessionStep.Outcome.$match(outcome, {
          Completed: Effect.fnUntraced(function* (outcome) {
            // The Session is about to go idle, which leaves the background summary time to finish.
            if (!outcome.needsContinuation && loaded.model.compaction?.type !== "native")
              yield* compaction.precompute(
                // Reuse the warm runner history cache (evicted on drain exit) instead of reloading from SQLite,
                // and refresh attachmentPaths so newly decoded FileAttachment instances stay mapped.
                SessionHistory.entriesForRunner(db, sessionID, undefined, loaded.model).pipe(
                  Effect.flatMap(({ entries }) => {
                    const messages = entries.map((entry) => entry.message)
                    return context
                      .attachmentPaths(messages)
                      .pipe(Effect.map((attachmentPaths) => ({ ...loaded, messages, attachmentPaths })))
                  }),
                ),
              )
            return outcome.needsContinuation
          }),
          Reloaded: Effect.fn("SessionRunner.continueReload")(function* () {
            yield* bus.publish(SessionEvent.Synthetic, {
              sessionID,
              text: CONTINUE_AFTER_RELOAD,
              description: "Continuing after reload",
              metadata: { notice: "reload" },
            })
            return true
          }),
          Retry: Effect.fnUntraced(function* (outcome) {
            retryAttempt = outcome.decision.attempt
            yield* retry
              .wait({
                decision: outcome.decision,
                error: outcome.error,
                assistantMessageID,
              })
              .pipe(
                Effect.onInterrupt(() =>
                  outcome.freshAssistant || interruption?.() === "shutdown"
                    ? Effect.void
                    : settleAssistant(sessionID, assistantMessageID),
                ),
              )
            if (outcome.freshAssistant) assistantMessageID = SessionMessage.ID.create()
            reroute({ model: loaded.model.ref, sent: true })
          }),
          Refused: Effect.fnUntraced(function* (outcome) {
            reroute({ model: loaded.model.ref, sent: false })
            // One immediate re-route per hold, so a refusing plugin cannot spin the Step.
            if (outcome.refusal.until !== undefined || immediate)
              return yield* hold({ agent: loaded.agent.id, model: loaded.model.ref, ...outcome.refusal })
            immediate = true
            // Known not sent: a restart from here may still route this Step anywhere its pin allows.
            yield* persist()
          }),
          OutputLimit: Effect.fn("SessionRunner.continueOutputLimit")(function* (outcome) {
            // The current response is included. User input or any other finish breaks the streak.
            const recent = yield* db
              .select({
                type: SessionMessageTable.type,
                finish: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.finish')`,
              })
              .from(SessionMessageTable)
              .where(
                and(
                  eq(SessionMessageTable.session_id, sessionID),
                  inArray(SessionMessageTable.type, ["user", "assistant"]),
                ),
              )
              .orderBy(desc(SessionMessageTable.seq))
              .limit(3)
              .all()
              .pipe(Effect.orDie)
            const exhausted =
              recent.length === 3 && recent.every((row) => row.type === "assistant" && row.finish === "length")
            if (exhausted)
              return yield* new StepFailedError({
                error: {
                  type: "output-limit",
                  message: "Response still truncated after two output token limit continuations",
                },
              })
            if (outcome.needsContinuation) return true
            yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: CONTINUE_AFTER_OUTPUT_LIMIT })
            assistantMessageID = SessionMessage.ID.create()
            reroute({ model: loaded.model.ref, sent: true })
          }),
          EmptyResponse: Effect.fn("SessionRunner.continueEmptyResponse")(function* () {
            // The current response is included. User input or any step with visible output breaks the streak.
            const recent = (yield* store.context(sessionID))
              .filter((message) => message.type === "user" || message.type === "assistant")
              .slice(-3)
            const exhausted =
              recent.length === 3 &&
              recent.every(
                (message) =>
                  message.type === "assistant" &&
                  (message.finish === "stop" || message.finish === "tool-calls") &&
                  !hasVisibleAssistantOutput(message),
              )
            // Fork (report after cancel): an empty reply to a notice (a shell's end, a background result) that came
            // after the model already answered, with no user input since, has nothing to add; the turn ends as it is.
            const before = recent.at(-2)
            if (
              before?.type === "assistant" &&
              before.finish === "stop" &&
              before.content.some((part) => part.type === "text" && part.text.trim() !== "")
            )
              return false
            // Fork (a parent waits on its own background work): with its own subagent, script, image, video or attached
            // shell still running, the turn may end saying nothing; that work's end notice starts the next turn.
            const own = (yield* SessionBackground.outstanding(jobs, store, sessionID)).filter(
              (work) => work.sessionID === sessionID && !(work.kind === "shell" && work.detached === true),
            )
            if (own.length > 0) return false
            if (exhausted)
              return yield* new StepFailedError({
                error: {
                  type: "empty-response",
                  message: "Response remained empty after two continuations",
                },
              })
            yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: CONTINUE_AFTER_EMPTY_RESPONSE })
            assistantMessageID = SessionMessage.ID.create()
            reroute({ model: loaded.model.ref, sent: true })
          }),
          Compacted: Effect.fnUntraced(function* () {
            recoverOverflow = false
            mediaLimits.clearSession(sessionID)
            assistantMessageID = SessionMessage.ID.create()
            reroute({ model: loaded.model.ref, sent: true })
            compactedSinceStep = true
          }),
          TrimMedia: Effect.fnUntraced(function* () {
            mediaRecoveries--
          }),
          RequireSignature: Effect.fnUntraced(function* () {
            recoverSignature = false
          }),
          RecoverFull: Effect.fnUntraced(function* () {
            recoverContinuation = false
            reroute({ model: loaded.model.ref, sent: true })
          }),
        })
        if (completed !== undefined) return completed
      }
    })

    const settleStaleCompactions = Effect.fn("SessionRunner.settleStaleCompactions")(function* (
      sessionID: SessionSchema.ID,
    ) {
      // A process death skips compaction finalizers. Include orphans behind a
      // completed checkpoint, and settle newest first to match event projection.
      for (const row of yield* SessionHistory.runningCompactions(db, sessionID)) {
        const message = yield* SessionHistory.decodeMessageRow(row)
        if (message.type !== "compaction") continue
        yield* bus.publish(SessionEvent.Compaction.Failed, {
          sessionID,
          reason: message.reason,
          inputID: message.id,
          error: { type: "compaction.interrupted", message: "Compaction was interrupted" },
        })
      }
    })

    const settleStaleToolCalls = Effect.fn("SessionRunner.settleStaleToolCalls")(function* (
      sessionID: SessionSchema.ID,
    ) {
      for (const message of yield* SessionHistory.unsettledAssistants(db, sessionID)) {
        if (message.type !== "assistant") continue
        for (const tool of message.content) {
          if (tool.type !== "tool" || (tool.state.status !== "streaming" && tool.state.status !== "running")) continue
          const metadata = tool.state.status === "running" ? tool.state.metadata : undefined
          const childID =
            tool.name === "subagent" && typeof metadata?.sessionID === "string" ? metadata.sessionID : undefined
          yield* bus.publish(SessionEvent.Tool.Failed, {
            sessionID,
            assistantMessageID: message.id,
            id: tool.id,
            error: {
              type: "aborted",
              message: `Tool execution interrupted: ${tool.name}${childID ? ` (sessionID: ${childID})` : ""}`,
            },
            ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
            executed: tool.executed === true,
          })
        }
        // One that ended keeps the end it has: only its call was left.
        if (message.time.completed === undefined) yield* settleAssistant(sessionID, message.id)
      }
    })

    return Service.of({
      drain: (input) =>
        drain(input).pipe(
          // Stopping the Session stops its background summary too, which would otherwise keep retrying the provider.
          Effect.onInterrupt(() =>
            input.interruption?.() === "user" ? compaction.cancel(input.sessionID) : Effect.void,
          ),
          Effect.annotateSpans("session.id", input.sessionID),
        ),
    })
  }),
)

/** What a turn delivers to an external agent: the user messages since the last reply, or the latest one. */
const turnInput = (messages: ReadonlyArray<SessionMessage.Info>) => {
  const users = messages.filter((message) => message.type === "user")
  const last = messages.findLastIndex((message) => message.type === "assistant")
  const fresh = users.filter((message) => messages.indexOf(message) > last)
  return (fresh.length > 0 ? fresh : users.slice(-1)).map((message) => message.text).join("\n\n")
}

/** How soon an external runner's open text or reasoning block is recorded durably after a write (a partial end). */
const EXTERNAL_CHECKPOINT = Duration.millis(200)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Bus.node,
    ExternalAgent.node,
    ModelCatalog.node,
    ProviderCatalog.node,
    Environment.node,
    Flag.node,
    LocationLifecycle.node,
    Environments.node,
    aiClient,
    SessionContext.node,
    SessionRunnerModel.node,
    SessionModelTransport.node,
    SessionStore.node,
    SessionInbox.node,
    SessionCompaction.node,
    Plugin.node,
    PluginHooks.node,
    Job.node,
    SessionTitle.node,
    MediaLimit.node,
    ThinkingSignature.node,
    Snapshot.node,
    PersistentPty.node,
    ServerHandoff.node,
    CodeModeRepl.node,
    ToolOutput.node,
    Database.node,
  ],
})
