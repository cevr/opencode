export * as PreparedRead from "./prepared-read.js"

import type { Database } from "./database.js"

type DatabaseService = Database.Interface["db"]

/**
 * Fork (reads prepare once): a read whose query is built on its first use against a database, then only run with new
 * placeholder values. Building a query (its conditions, its SQL text, its ordered fields) costs more than most
 * indexed reads it names.
 *
 * `shape` is everything that changes the SQL text, never a value it binds, so the queries kept stay few. They hang
 * off the database's own object: a reopened database is a new object and builds its own, and a closed one's are
 * collected with it.
 */
export const define = <Shape, Query>(build: (db: DatabaseService, shape: Shape) => { prepare(): Query }) => {
  const databases = new WeakMap<DatabaseService, Map<string, Query>>()
  return (db: DatabaseService, shape: Shape): Query => {
    let queries = databases.get(db)
    if (!queries) databases.set(db, (queries = new Map()))
    const key = JSON.stringify(shape)
    const existing = queries.get(key)
    if (existing) return existing
    const query = build(db, shape).prepare()
    queries.set(key, query)
    return query
  }
}
