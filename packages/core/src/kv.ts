export * as KV from "./kv.js"

import { and, asc, eq, gt, gte, lt, sql } from "drizzle-orm"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { Database } from "./database/database.js"
import { PreparedRead } from "./database/prepared-read.js"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { KVTable } from "./kv/sql.js"

export type Value = Schema.Json

export interface Entry {
  readonly key: string
  readonly value: Value
}

export interface ScanOptions {
  readonly prefix: string
  readonly after?: string
  readonly limit?: number
}

export interface ScanResult {
  readonly entries: readonly Entry[]
  readonly next?: string
}

export interface Interface {
  readonly get: (key: string, options?: { onInvalid: Value }) => Effect.Effect<Value | undefined>
  readonly set: (key: string, value: Value) => Effect.Effect<void>
  /**
   * Write `value` only if the stored value is the one the caller read, in one statement (atomic across connections
   * and processes under SQLite's write lock); whether it was written. `rev` names what was read: the stored value's
   * numeric `rev` field (a stored value without one counts as 0), or `undefined` for a key that was absent, so the
   * write is an insert only if it still is. The caller keeps `rev` in `value` and raises it on each write.
   */
  readonly setIf: (key: string, value: Value, rev?: number) => Effect.Effect<boolean>
  readonly remove: (key: string) => Effect.Effect<void>
  readonly scan: (options: ScanOptions) => Effect.Effect<ScanResult>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/KV") {}

/** Every entry under `prefix`, following `scan`'s pages in key order. */
export const scanAll = Effect.fn("KV.scanAll")(function* (kv: Interface, prefix: string, limit?: number) {
  const entries: Entry[] = []
  let after: string | undefined
  while (true) {
    const page = yield* kv.scan({ prefix, after, limit })
    entries.push(...page.entries)
    if (page.next === undefined) return entries
    after = page.next
  }
})

// Drizzle decodes a column inside the row mapper; decoding here instead isolates a parse failure to its row and leaves
// a scan's look-ahead row undecoded.
const decode = Option.liftThrowable((value: string) => KVTable.value.mapFromDriverValue(value) as Value)
const stored = sql<string>`${KVTable.value}`

// Fork (reads prepare once): one query per database and shape.
const getQuery = PreparedRead.define((db, _: "key") =>
  db
    .select({ value: stored })
    .from(KVTable)
    .where(eq(KVTable.key, sql.placeholder("key"))),
)
const scanQuery = PreparedRead.define(
  (db, shape: { readonly prefix: boolean; readonly end: boolean; readonly after: boolean }) =>
    db
      .select({ key: KVTable.key, value: stored })
      .from(KVTable)
      .where(
        and(
          shape.prefix ? gte(KVTable.key, sql.placeholder("prefix")) : undefined,
          shape.end ? lt(KVTable.key, sql.placeholder("end")) : undefined,
          shape.after ? gt(KVTable.key, sql.placeholder("after")) : undefined,
        ),
      )
      .orderBy(asc(KVTable.key))
      .limit(sql.placeholder("limit")),
)

const readValue = Effect.fnUntraced(function* (key: string, value: Option.Option<Value>) {
  if (Option.isSome(value)) return Option.some(value.value)
  yield* Effect.logWarning("Invalid JSON in KV entry", { key })
  return Option.none<Value>()
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    return Service.of({
      get: Effect.fn("KV.get")(function* (key, options) {
        const row = yield* getQuery(db, "key").get({ key }).pipe(Effect.orDie)
        if (!row) return
        const value = yield* readValue(key, decode(row.value))
        return Option.isSome(value) ? value.value : options?.onInvalid
      }),
      set: Effect.fn("KV.set")(function* (key, value) {
        yield* db
          .insert(KVTable)
          .values({ key, value })
          .onConflictDoUpdate({ target: KVTable.key, set: { value, time_updated: Date.now() } })
          .run()
          .pipe(Effect.orDie)
      }),
      setIf: Effect.fn("KV.setIf")(function* (key, value, rev) {
        if (rev === undefined) {
          const inserted = yield* db
            .insert(KVTable)
            .values({ key, value })
            .onConflictDoNothing({ target: KVTable.key })
            .returning({ key: KVTable.key })
            .all()
            .pipe(Effect.orDie)
          return inserted.length === 1
        }
        const updated = yield* db
          .update(KVTable)
          .set({ value, time_updated: Date.now() })
          .where(and(eq(KVTable.key, key), sql`coalesce(json_extract(${KVTable.value}, '$.rev'), 0) = ${rev}`))
          .returning({ key: KVTable.key })
          .all()
          .pipe(Effect.orDie)
        return updated.length === 1
      }),
      remove: Effect.fn("KV.remove")(function* (key) {
        yield* db.delete(KVTable).where(eq(KVTable.key, key)).run().pipe(Effect.orDie)
      }),
      scan: Effect.fn("KV.scan")(function* (options) {
        const limit = Number.isNaN(options.limit) ? 100 : Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 1000)
        const end = prefixEnd(options.prefix)
        const { prefix, after } = options
        const rows = yield* scanQuery(db, {
          prefix: prefix !== "",
          end: end !== undefined,
          after: after !== undefined,
        })
          .all({ prefix, end, after, limit: limit + 1 })
          .pipe(Effect.orDie)
        const entries: Entry[] = []
        for (const row of rows.slice(0, limit)) {
          const value = yield* readValue(row.key, decode(row.value))
          if (Option.isSome(value)) entries.push({ key: row.key, value: value.value })
        }
        if (rows.length <= limit) return { entries }
        return { entries, next: rows[limit - 1].key }
      }),
    })
  }),
)

export function prefixEnd(prefix: string) {
  const points = Array.from(prefix)
  const index = points.findLastIndex((value) => value.codePointAt(0)! < 0x10ffff)
  if (index < 0) return undefined
  return `${points.slice(0, index).join("")}${String.fromCodePoint(points[index].codePointAt(0)! + 1)}`
}

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
