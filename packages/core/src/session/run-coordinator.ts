export * as SessionRunCoordinator from "./run-coordinator.js"

import { withoutParentSpan } from "@opencode/util/observability/tracing"
import { Deferred, Effect, Exit, Fiber, FiberSet, Scope } from "effect"
import type { Promotable } from "./inbox.js"

/** Serializes execution for each key while allowing different keys to run concurrently. */
export interface Coordinator<Key, E, Reason = never> {
  /** Snapshots keys with an execution owned by this coordinator. */
  readonly active: Effect.Effect<ReadonlySet<Key>>
  /** Snapshots keys genuinely draining: owned and not stopping. Settlement windows are excluded. */
  readonly draining: Effect.Effect<ReadonlySet<Key>>
  /** Snapshots non-stopping keys, including their settlement window until the settled hook completes. */
  readonly activeNonStopping: Effect.Effect<ReadonlySet<Key>>
  /** Checks ownership for one key, including cleanup and terminal settlement. */
  readonly isActive: (key: Key) => Effect.Effect<boolean>
  /**
   * Starts an execution while idle, or joins the active execution and returns its exit.
   * `continued` starts it inside an interrupted turn instead of at fresh work.
   */
  readonly run: (key: Key, options?: { readonly continued?: boolean }) => Effect.Effect<void, E>
  /** Rings the doorbell: an idle key starts an execution; an active one drains again before settling. */
  readonly wake: (key: Key, scope?: Promotable) => Effect.Effect<void>
  /**
   * Stops the active execution and clears its doorbell. No-op when idle. Resolves once the
   * interruption is accepted, not when cleanup settles: the execution fiber finishes its
   * finalizers and settled hook on its own time. Returns whether an active execution was
   * interrupted.
   */
  readonly interrupt: (key: Key, reason?: Reason) => Effect.Effect<boolean>
  /** Why the key's execution is being stopped, once `interrupt` stopped it; undefined for teardown or when running. */
  readonly interruption: (key: Key) => Reason | undefined
  /** Resolves once no execution is active for the key. Returns immediately when already idle and never starts work. */
  readonly awaitIdle: (key: Key) => Effect.Effect<void>
}

/**
 * One execution is a busy period for one key: one fiber that drains from the first wake
 * until the key would stay idle. `pendingWake` is the doorbell: work recorded during the
 * execution rings it with the scope that work needs, and the execution loop drains again
 * instead of ending. The doorbell closes the gap between a drain's last eligibility check
 * and the idle transition, since those cannot be one atomic step. `done` resolves joiners
 * with this execution's exit.
 */
type Execution<E, Reason> = {
  readonly done: Deferred.Deferred<void, E>
  owner?: Fiber.Fiber<void>
  scope: Promotable
  pendingWake?: Promotable
  stopping: boolean
  interruptionReason?: Reason
  /** Fork (turn ends when the model stops): a drain ended the turn, so this execution ends there. */
  ended?: boolean
  /** Fork (turn ends when the model stops): a successor still asking whether anything wakes it. */
  probing?: boolean
  /** Fork (turn ends when the model stops): a `run` joined the probing successor: it drains forced. */
  forced?: boolean
}

/**
 * ```text
 *              wake | run
 *      idle ──────────────▶ execution (one fiber)
 *                             drain ⟲ doorbell rung mid-drain
 *                             │ exit (settled hook runs)
 *      doorbell quiet ◀───────┴───────▶ doorbell rung
 *      idle, waiters get exit          successor execution,
 *                                      waiters get this exit
 * ```
 */
export const make = <Key, E, Reason = never>(options: {
  /**
   * Fork (turn ends when the model stops): a drain that answers `true` ended a turn, and the execution ends with it,
   * though its doorbell rang: the next turn is a successor execution, started only when `ready` says input waits that
   * should start one.
   */
  readonly drain: (key: Key, force: boolean, scope: Promotable, continued: boolean) => Effect.Effect<unknown, E>
  readonly ready?: (key: Key) => Effect.Effect<boolean>
  /** Runs once when a process-local busy period begins, before its first drain. */
  readonly started?: (key: Key) => Effect.Effect<void>
  /**
   * Runs in the execution fiber for every exit, including interruption, after the final
   * drain and before the execution settles (waiters resolve after it completes).
   */
  readonly settled?: (key: Key, exit: Exit.Exit<void, E>, reason?: Reason) => Effect.Effect<void>
}): Effect.Effect<Coordinator<Key, E, Reason>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const executions = new Map<Key, Execution<E, Reason>>()
    const fork = yield* FiberSet.makeRuntime<never, void, never>().pipe(withoutParentSpan)

    const loop = (
      key: Key,
      execution: Execution<E, Reason>,
      force: boolean,
      continued: boolean,
    ): Effect.Effect<void, E> =>
      Effect.suspend(() => options.drain(key, force, execution.scope, continued)).pipe(
        Effect.flatMap((ended) =>
          Effect.suspend(() => {
            if (ended === true) {
              execution.ended = true
              return Effect.void
            }
            if (execution.stopping || execution.pendingWake === undefined) return Effect.void
            execution.scope = execution.pendingWake
            execution.pendingWake = undefined
            // Trampoline so drains that complete synchronously cannot grow the stack.
            return Effect.yieldNow.pipe(Effect.andThen(loop(key, execution, false, false)))
          }),
        ),
      )

    const start = (key: Key, force: boolean, scope: Promotable, continued = false, probe = false) => {
      const execution: Execution<E, Reason> = {
        done: Deferred.makeUnsafe<void, E>(),
        scope,
        stopping: false,
        probing: probe,
      }
      executions.set(key, execution)
      // Fork (turn ends when the model stops): a successor asks whether input waits that should start a turn, again
      // while a wake rings during the asking; with none it leaves no trace (no started or settled hook).
      const ask: Effect.Effect<boolean> = Effect.suspend(() => options.ready?.(key) ?? Effect.succeed(true)).pipe(
        Effect.flatMap((ready) =>
          Effect.suspend(() => {
            if (ready || execution.stopping) return Effect.succeed(ready)
            if (execution.pendingWake === undefined && !execution.forced) return Effect.succeed(false)
            execution.pendingWake = undefined
            return execution.forced ? Effect.succeed(true) : ask
          }),
        ),
      )
      // An execution that begins (not a probe that found nothing) runs the started and settled hooks, as before.
      let begun = !probe
      const asked = probe
        ? ask.pipe(
            Effect.map((ready) => {
              execution.probing = false
              begun = ready && !execution.stopping
              return begun
            }),
          )
        : Effect.succeed(true)
      // The leading yield lets `owner` be assigned before the drain can settle, and keeps
      // failing self-waking executions from growing the stack across successor starts.
      // Drains start one tick after wake; callers observe progress through events or run.
      execution.owner = fork(
        Effect.yieldNow.pipe(
          Effect.andThen(asked),
          Effect.flatMap((go) =>
            go
              ? Effect.uninterruptible(options.started?.(key) ?? Effect.void).pipe(
                  Effect.andThen(
                    Effect.suspend(() => loop(key, execution, force || execution.forced === true, continued)),
                  ),
                )
              : Effect.void,
          ),
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              execution.owner = undefined
              if (begun) return options.settled?.(key, exit, execution.interruptionReason) ?? Effect.void
              return Effect.void
            }),
          ),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (begun) return settle(key, execution, exit)
              execution.probing = false
              if (executions.get(key) === execution) executions.delete(key)
              Deferred.doneUnsafe(execution.done, Exit.void)
            }),
          ),
          Effect.exit,
          Effect.asVoid,
        ),
      )
      return execution
    }

    // A doorbell that survives the execution loop (rung after the loop decided to end, or
    // during failure or interruption cleanup) starts a fresh execution for the remaining work.
    const settle = (key: Key, execution: Execution<E, Reason>, exit: Exit.Exit<void, E>) => {
      if (execution.pendingWake) start(key, false, execution.pendingWake, false, execution.ended === true)
      // Fork (turn ends when the model stops): input left waiting at the turn's end starts the next turn, rung or not.
      else if (execution.ended === true && Exit.isSuccess(exit)) start(key, false, "input", false, true)
      else executions.delete(key)
      Deferred.doneUnsafe(execution.done, exit)
    }

    const isActive = (key: Key) => Effect.sync(() => executions.has(key))

    const run = (key: Key, runOptions?: { readonly continued?: boolean }): Effect.Effect<void, E> =>
      Effect.suspend(() => {
        const execution = executions.get(key)
        if (execution !== undefined) {
          // Fork (turn ends when the model stops): a probing successor runs for this caller, forced as `run` is.
          if (execution.probing) {
            execution.forced = true
            return Deferred.await(execution.done)
          }
          // A stopping execution refuses joiners, and so does one whose drains already ended: its settled hook has
          // decided and reported its outcome without this caller's work. Wait it out, then run fresh, joining the
          // successor a late doorbell starts.
          if (execution.stopping || execution.owner === undefined)
            return Deferred.await(execution.done).pipe(Effect.ignoreCause, Effect.andThen(run(key, runOptions)))
          return Deferred.await(execution.done)
        }
        return Deferred.await(start(key, true, "input", runOptions?.continued).done)
      })

    const wake = (key: Key, scope: Promotable = "input") =>
      Effect.sync(() => {
        const execution = executions.get(key)
        if (execution !== undefined) {
          // Coalesced wakes keep the widest scope: "input" subsumes "steer".
          execution.pendingWake = execution.pendingWake === "input" ? "input" : scope
          return
        }
        start(key, false, scope)
      })

    const interrupt = (key: Key, reason?: Reason): Effect.Effect<boolean> =>
      Effect.sync(() => {
        const execution = executions.get(key)
        if (execution === undefined || execution.stopping) return false
        if (execution.owner === undefined) {
          // Settlement window: the owner exited but the settled hook has not finished. The
          // terminal outcome is already decided, so no reason attaches — but the interrupt
          // still claims the recorded wakes so settle does not start a dead-intent successor.
          execution.pendingWake = undefined
          return false
        }
        execution.stopping = true
        // Wakes recorded so far belong to the interrupted intent; the interrupt claims them.
        // Wakes arriving during cleanup are new admissions and restart normally at settle.
        execution.pendingWake = undefined
        execution.interruptionReason = reason
        // Fire and forget: nobody benefits from waiting out cleanup here, and callers like
        // the interrupt endpoint must acknowledge immediately even when finalizers are slow.
        fork(Fiber.interrupt(execution.owner))
        return true
      })

    // One execution's `done` already spans coalesced continuations; re-check after it
    // settles to cover a successor execution started by a late doorbell.
    const awaitIdle = (key: Key): Effect.Effect<void> =>
      Effect.suspend(() => {
        const execution = executions.get(key)
        if (execution === undefined) return Effect.void
        return Deferred.await(execution.done).pipe(Effect.ignoreCause, Effect.andThen(awaitIdle(key)))
      })

    const interruption = (key: Key) => executions.get(key)?.interruptionReason

    const draining = Effect.sync(
      () =>
        new Set(
          [...executions.entries()].flatMap(([key, execution]) =>
            execution.owner !== undefined && !execution.stopping ? [key] : [],
          ),
        ),
    )

    const activeNonStopping = Effect.sync(
      () =>
        new Set(
          [...executions.entries()].flatMap(([key, execution]) => (execution.stopping ? [] : [key])),
        ),
    )

    return {
      active: Effect.sync(() => new Set(executions.keys())),
      draining,
      activeNonStopping,
      isActive,
      run,
      wake,
      interrupt,
      interruption,
      awaitIdle,
    }
  })
