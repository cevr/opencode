export * as StepReads from "./step-reads.js"

import { Context, Deferred, Effect, Exit } from "effect"

/**
 * What a runner Step reads many times while it prepares: its Session row and the saved credentials, each read by the
 * runner, the model catalog and plugin hooks. Inside an open {@link Memo} the first read's value answers the rest, as
 * if the runner passed it down. A memo serves one Step's preparation and is closed before its request is sent, so
 * nothing outlives the Step: a retry, a tool or another Step reads the store again.
 *
 * The Session row is the Step's view of it, as the selection it carries already is. A credential written in this
 * process while a memo is open is read again ({@link forget}).
 */
export interface Memo {
  open: boolean
  readonly values: Map<string, { readonly generation: number; readonly value: Deferred.Deferred<unknown, unknown> }>
  generation: number
}

export const Current = Context.Reference<Memo | undefined>("@opencode/StepReads/Current", {
  defaultValue: () => undefined,
})

const open = new Set<Memo>()

export const make = (): Memo => {
  const memo: Memo = { open: true, values: new Map(), generation: 0 }
  open.add(memo)
  return memo
}

export const close = (memo: Memo | undefined) =>
  Effect.sync(() => {
    if (!memo) return
    memo.open = false
    memo.values.clear()
    open.delete(memo)
  })

/** Closes the current Step's memo: what is read after it comes from the store. */
export const closeCurrent = Effect.flatMap(Current, close)

/** `read`, once per open memo; concurrent reads of one key share the first. Outside a Step it runs every time. */
export const read = <A, E, R>(key: string, read: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(Current, (memo) => {
    if (!memo?.open) return read
    const kept = memo.values.get(key)
    // A read that failed or was interrupted leaves each waiter to read for itself.
    if (kept)
      return Effect.flatMap(Effect.exit(Deferred.await(kept.value)), (exit) =>
        Exit.isSuccess(exit) ? Effect.succeed(exit.value as A) : read,
      )
    const generation = memo.generation
    return Effect.flatMap(Deferred.make<unknown, unknown>(), (value) => {
      memo.values.set(key, { generation, value })
      return read.pipe(
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            // A failed read, or one a write raced, is not kept.
            if ((Exit.isFailure(exit) || memo.generation !== generation) && memo.values.get(key)?.value === value)
              memo.values.delete(key)
            return Deferred.done(value, exit)
          }),
        ),
      )
    })
  })

/** Drops `key` from every open memo, after a write in this process changed what it holds. */
export const forget = (key: string) =>
  Effect.sync(() => {
    for (const memo of open) {
      memo.generation++
      memo.values.delete(key)
    }
  })
