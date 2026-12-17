export * as SlowStatement from "./slow-statement.js"

import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import type { Connection } from "effect/sql/SqlConnection"

/**
 * Statements run synchronously on the event loop, so a slow one stalls the whole server. One that takes this many ms or
 * more logs one warning naming it. `OPENCODE_DB_SLOW_MS` sets it; 0 turns it off.
 */
export const DefaultMs = 250

export const thresholdMs = () => {
  const value = Number(process.env.OPENCODE_DB_SLOW_MS || DefaultMs)
  return Number.isFinite(value) ? value : DefaultMs
}

/** The SQL text only: parameters are bound separately and never logged. */
const MaxSql = 300

const timed = <A>(sql: string, ms: number, run: Effect.Effect<A, any>) =>
  Effect.suspend(() => {
    const start = performance.now()
    return Effect.flatMap(run, (result) => {
      const elapsed = performance.now() - start
      if (elapsed < ms) return Effect.succeed(result)
      return Effect.as(
        Effect.logWarning("sqlite: slow statement", {
          sql: sql.slice(0, MaxSql),
          rows: Array.isArray(result) ? result.length : 0,
          ms: Math.round(elapsed),
        }),
        result,
      )
    })
  })

/**
 * Times every statement call of `connection` in place, at the driver call, so each client and transaction over it is
 * timed and the client keeps its own locking. The originals run against an unpatched copy, so a driver method that
 * calls another (bun's executeUnprepared calls execute) is timed once.
 */
export const watch = (connection: Connection, ms: number) => {
  const base = { ...connection }
  Object.assign(connection, {
    execute: (sql, params, transform) => timed(sql, ms, base.execute.call(base, sql, params, transform)),
    executeRaw: (sql, params) => timed(sql, ms, base.executeRaw.call(base, sql, params)),
    executeValues: (sql, params) => timed(sql, ms, base.executeValues.call(base, sql, params)),
    executeValuesUnprepared: (sql, params) => timed(sql, ms, base.executeValuesUnprepared.call(base, sql, params)),
    executeUnprepared: (sql, params, transform) =>
      timed(sql, ms, base.executeUnprepared.call(base, sql, params, transform)),
  } satisfies Omit<Connection, "executeStream">)
}

/** `client` with its connection watched; with a threshold of 0 or less, `client` as it is. */
export const layer = (client: Layer.Layer<SqlClient.SqlClient>): Layer.Layer<SqlClient.SqlClient> => {
  const ms = thresholdMs()
  if (ms <= 0) return client
  return Layer.effect(
    SqlClient.SqlClient,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* Effect.scoped(Effect.tap(sql.reserve, (connection) => Effect.sync(() => watch(connection, ms))))
      return sql
    }).pipe(Effect.orDie),
  ).pipe(Layer.provide(client))
}
