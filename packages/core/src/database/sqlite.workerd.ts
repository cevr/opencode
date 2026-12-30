import { Cause, Context, Effect, Exit, Layer, Semaphore, Stream } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient, Statement } from "effect/sql"
import type { Connection } from "effect/sql/SqlConnection"
import { classifySqliteError, SqlError, UnknownError } from "effect/sql/SqlError"
import type { NativeTransactionSqlClient } from "./drizzle/effect-sqlite/session.js"

const ATTR_DB_SYSTEM_NAME = "db.system.name"

// Minimal structural types for the Durable Object storage API so this adapter
// does not depend on @cloudflare/workers-types (whose ambient globals conflict
// with @types/bun). Shapes match the SqlStorage and DurableObjectStorage docs.
type SqlStorageValue = ArrayBuffer | string | number | null

interface SqlStorageCursor {
  readonly columnNames: Array<string>
  raw(): IterableIterator<Array<SqlStorageValue>>
  toArray(): Array<Record<string, SqlStorageValue>>
}

export interface SqlStorage {
  exec(query: string, ...bindings: Array<unknown>): SqlStorageCursor
}

export interface DurableObjectStorage {
  readonly sql: SqlStorage
  transaction<T>(closure: (txn: { rollback(): void }) => Promise<T>): Promise<T>
  transactionSync<T>(closure: () => T): T
  setAlarm(scheduledTime: number | Date): Promise<void>
  deleteAlarm?(): Promise<void>
}

interface Config {
  readonly storage: DurableObjectStorage
}

type Transaction = {
  readonly after: Array<Effect.Effect<void>>
  open: boolean
  failed?: SqlError
}

const transactionError = (cause: unknown, message: string) =>
  new SqlError({
    reason: new UnknownError({ cause, message, operation: "transaction" }),
  })

const make = (options: Config) =>
  Effect.gen(function* () {
    const native = options.storage
    const compiler = Statement.makeCompilerSqlite()

    // SqlClient.SafeIntegers is ignored: Durable Object SQLite has no bigint
    // mode and always returns integers as numbers. Blobs come back as
    // ArrayBuffer and are normalized to Uint8Array to match the other adapters.
    const normalize = (value: SqlStorageValue) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value)

    const exec = <A>(
      query: string,
      params: ReadonlyArray<unknown>,
      map: (cursor: SqlStorageCursor) => ReadonlyArray<A>,
    ) =>
      Effect.try({
        try: () => map(native.sql.exec(query, ...params)),
        catch: (cause) =>
          new SqlError({
            reason: classifySqliteError(cause, { message: "Failed to execute statement", operation: "execute" }),
          }),
      })

    const run = (query: string, params: ReadonlyArray<unknown>) =>
      exec(query, params, (cursor) => {
        const columns = cursor.columnNames
        return Array.from(cursor.raw(), (row) => {
          const record: Record<string, unknown> = {}
          for (let i = 0; i < columns.length; i++) record[columns[i]] = normalize(row[i])
          return record
        })
      })

    const checked = <A>(effect: Effect.Effect<A, SqlError>) =>
      Effect.flatMap(Effect.serviceOption(nativeTransaction), (option) => {
        if (option._tag === "None") return effect
        const failed = unavailable(option.value)
        return failed ? Effect.fail(failed) : effect
      })

    const execute: Connection["execute"] = (query, params, transformRows) =>
      checked(transformRows ? Effect.map(run(query, params), transformRows) : run(query, params))

    const values = (query: string, params: ReadonlyArray<unknown>) =>
      exec(query, params, (cursor) => Array.from(cursor.raw(), (row) => row.map(normalize)))

    const executeValues: Connection["executeValues"] = (query, params) => checked(values(query, params))

    const connection: Connection = {
      execute,
      executeRaw: (query, params) => checked(run(query, params)),
      executeValues,
      executeValuesUnprepared: executeValues,
      executeUnprepared: execute,
      executeStream: () => Stream.die("executeStream not implemented"),
    }

    const semaphore = yield* Semaphore.make(1)
    const acquirer = semaphore.withPermits(1)(Effect.succeed(connection))
    const transactionAcquirer = Effect.uninterruptibleMask((restore) =>
      Effect.as(restore(semaphore.takeScoped(1)), connection),
    )

    const client = yield* SqlClient.make({
      acquirer,
      compiler,
      transactionAcquirer,
      driver: "sqlite-do",
      spanAttributes: [[ATTR_DB_SYSTEM_NAME, "sqlite"]],
    })
    const transactionService = client.transactionService
    const nativeTransaction = Context.Service<Transaction>(`${transactionService.key}/workerd`)
    const ended = "Durable Object SQLite transaction has already ended"
    const unavailable = (state: Transaction) =>
      state.failed ?? (state.open ? undefined : transactionError(undefined, ended))

    // Fork (synthetic-archived): without savepoints, both SQL client and Drizzle
    // nesting join the native transaction. A failed inner write dooms the whole
    // unit, even if the outer body catches it.
    const withTransaction: SqlClient.SqlClient["withTransaction"] = (effect) =>
      Effect.flatMap(Effect.serviceOption(nativeTransaction), (outer) => {
        if (outer._tag === "Some") {
          const state = outer.value
          const failed = unavailable(state)
          if (failed) return Effect.fail(failed)
          return Effect.onExit(effect, (exit) =>
            Effect.sync(() => {
              if (Exit.isSuccess(exit) || state.failed) return
              const inner = Cause.squash(exit.cause)
              const name = inner instanceof Error ? inner.message || inner.name : String(inner)
              state.failed = transactionError(
                inner,
                `NestedTransactionFailed: a nested transaction failed (${name}), and this storage cannot roll back only its part`,
              )
            }),
          )
        }
        return Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const state: Transaction = { open: true, after: [] }
            const result = yield* Effect.scoped(
              Effect.gen(function* () {
                yield* restore(semaphore.takeScoped(1))
                // Native storage holds the transaction open until its callback returns.
                // Its promise, not the body's success, decides whether the commit happened.
                const ready = Promise.withResolvers<Exit.Exit<void, SqlError>>()
                const done = Promise.withResolvers<boolean>()
                const settled = Promise.resolve()
                  .then(() =>
                    native.transaction(async (txn) => {
                      ready.resolve(Exit.void)
                      if (!(await done.promise)) txn.rollback()
                    }),
                  )
                  .then(
                    () => Exit.void,
                    (cause) => {
                      const failure = Exit.fail(
                        new SqlError({
                          reason: classifySqliteError(cause, {
                            message: "Failed transaction",
                            operation: "transaction",
                          }),
                        }),
                      )
                      ready.resolve(failure)
                      return failure
                    },
                  )
                yield* Effect.flatten(Effect.promise(() => ready.promise))
                const exit = yield* restore(effect).pipe(
                  Effect.provideService(nativeTransaction, state),
                  Effect.provideService(transactionService, [connection, 0]),
                  Effect.flatMap((value) => (state.failed ? Effect.fail(state.failed) : Effect.succeed(value))),
                  Effect.exit,
                )
                state.open = false
                done.resolve(Exit.isSuccess(exit))
                return yield* Effect.onExit(exit, () => Effect.flatten(Effect.promise(() => settled)))
              }),
            )
            yield* Effect.forEach(state.after.splice(0), (work) => Effect.ignoreCause(work), { discard: true })
            return result
          }),
        )
      })

    const afterCommit: SqlClient.SqlClient["afterCommit"] = <R>(effect: Effect.Effect<void, never, R>) =>
      Effect.withFiber((fiber) => {
        const state = Context.getOrUndefined(fiber.context, nativeTransaction)
        if (!state) return Effect.ignoreCause(effect)
        if (!state.open) return Effect.die(new Error(ended))
        // Capture the registering fiber's services, but never the finished transaction.
        const context = Context.omit(nativeTransaction, transactionService)(fiber.context) as Context.Context<R>
        state.after.push(Effect.provideContext(effect, context))
        return Effect.void
      })

    return Object.assign(client, {
      withTransaction,
      afterCommit,
      // Durable Object SQLite rejects BEGIN/COMMIT/SAVEPOINT; consumers such
      // as the drizzle session detect this and route through withTransaction.
      transactionStatements: false,
    } as const) satisfies NativeTransactionSqlClient
  })

// Defends against the shared path-based Database.layer, which passes a
// filename instead of storage when resolved under the workerd condition.
export const sqliteLayer = (config: Config): Layer.Layer<SqlClient.SqlClient> =>
  config.storage
    ? Layer.effect(SqlClient.SqlClient, make(config)).pipe(Layer.provide(Reactivity.layer))
    : Layer.effect(
        SqlClient.SqlClient,
        Effect.die(
          new Error(
            "workerd sqlite cannot open a database from a path; use Database.layerFromClient.pipe(Layer.provide(sqliteLayer({ storage })))",
          ),
        ),
      )

// Durable Object SQLite throws a plain Error with no numeric code property;
// workerd only exposes the code in an undocumented message suffix. Return the
// primary code (not extended) for codes callers inspect, or undefined if the
// suffix is absent, unmapped, or changes format.
const resultCodes = new Map([
  ["SQLITE_ERROR", 1],
  ["SQLITE_BUSY", 5],
  ["SQLITE_LOCKED", 6],
  ["SQLITE_READONLY", 8],
  ["SQLITE_IOERR", 10],
  ["SQLITE_CORRUPT", 11],
  ["SQLITE_FULL", 13],
  ["SQLITE_CANTOPEN", 14],
  ["SQLITE_NOTADB", 26],
])

const resultCodeSuffix = /: (SQLITE_\w+)(?: \(extended: SQLITE_\w+\))?$/

export const resultCode = (cause: unknown): number | undefined => {
  if (!(cause instanceof Error)) return undefined
  const match = resultCodeSuffix.exec(cause.message)
  return match ? resultCodes.get(match[1]) : undefined
}

/** One connection to a lock file (DatabaseOwner): statements that fail throw, and closing it frees what it holds. */
export interface LockFile {
  readonly exec: (sql: string) => void
  readonly close: () => void
}

/** A Durable Object's storage has one instance and no path, so DatabaseOwner opens no lock for it. */
export const openLock = (_filename: string): LockFile => {
  throw new Error("workerd sqlite cannot open a lock file")
}
