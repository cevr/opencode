import { SqliteClient } from "@effect/sql-sqlite-node"
import { Layer, Option, Schema } from "effect"
import type { SqlClient } from "effect/sql"
import { DatabaseSync } from "node:sqlite"
import { SlowStatement } from "./slow-statement.js"

// Opening the database can only fail on a broken file or a lock held past
// busyTimeout; Database.layer treats both as fatal.
export const sqliteLayer = (config: SqliteClient.SqliteClientConfig): Layer.Layer<SqlClient.SqlClient> =>
  SlowStatement.layer(Layer.orDie(SqliteClient.layer(config)))

// node:sqlite has no error class: SQLite failures are an Error marked ERR_SQLITE_ERROR that carries SQLite's extended
// result code in errcode.
const decodeDriverError = Schema.decodeUnknownOption(
  Schema.Struct({ code: Schema.Literal("ERR_SQLITE_ERROR"), errcode: Schema.Number }),
)

export const resultCode = (cause: unknown) =>
  decodeDriverError(cause).pipe(
    Option.map((error) => error.errcode),
    Option.getOrUndefined,
  )

/** One connection to a lock file (DatabaseOwner): statements that fail throw, and closing it frees what it holds. */
export interface LockFile {
  readonly exec: (sql: string) => void
  readonly close: () => void
}

export const openLock = (filename: string): LockFile => {
  const db = new DatabaseSync(filename)
  // An answer at once: a lock another process holds is held for that process's life.
  db.exec("PRAGMA busy_timeout = 0")
  return { exec: (sql) => db.exec(sql), close: () => db.close() }
}
