import { Database, SQLiteError } from "bun:sqlite"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Layer } from "effect"
import type { SqlClient } from "effect/sql"
import { SlowStatement } from "./slow-statement.js"

// Opening the database can only fail on a broken file or a lock held past
// busyTimeout; Database.layer treats both as fatal.
export const sqliteLayer = (config: SqliteClient.SqliteClientConfig): Layer.Layer<SqlClient.SqlClient> =>
  SlowStatement.layer(Layer.orDie(SqliteClient.layer(config)))

// bun:sqlite throws SQLiteError, whose errno is SQLite's extended result code.
export const resultCode = (cause: unknown) => (cause instanceof SQLiteError ? cause.errno : undefined)

/** One connection to a lock file (DatabaseOwner): statements that fail throw, and closing it frees what it holds. */
export interface LockFile {
  readonly exec: (sql: string) => void
  readonly close: () => void
}

export const openLock = (filename: string): LockFile => {
  const db = new Database(filename, { create: true, readwrite: true })
  // An answer at once: a lock another process holds is held for that process's life.
  db.exec("PRAGMA busy_timeout = 0")
  return { exec: (sql) => void db.exec(sql), close: () => db.close() }
}
