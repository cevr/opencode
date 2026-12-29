import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm"
import { Effect, Option } from "effect"
import type { Database } from "@opencode/core/database/database"
import { KV } from "@opencode/core/kv"
import { KVTable } from "@opencode/core/kv/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionHistory } from "@opencode/core/session/history"
import { fromRow } from "@opencode/core/session/info"
import { SessionSide } from "@opencode/core/session/side"
import { SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import type { SessionStore } from "@opencode/core/session/store"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"

type DB = Database.Interface["db"]

// The reads as they were when each one built its query: the model the prepared reads must equal.

const decoded = sql<string>`${KVTable.value}`.mapWith(Option.liftThrowable(KVTable.value.mapFromDriverValue))

export const kvGet = Effect.fnUntraced(function* (db: DB, key: string, options?: { onInvalid: KV.Value }) {
  const row = yield* db.select({ value: decoded }).from(KVTable).where(eq(KVTable.key, key)).get()
  if (!row) return
  return Option.isSome(row.value) ? row.value.value : options?.onInvalid
})

export const kvScan = Effect.fnUntraced(function* (db: DB, options: KV.ScanOptions) {
  const limit = Number.isNaN(options.limit) ? 100 : Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 1000)
  const end = KV.prefixEnd(options.prefix)
  const rows = yield* db
    .select({ key: KVTable.key, value: decoded })
    .from(KVTable)
    .where(
      and(
        options.prefix === "" ? undefined : gte(KVTable.key, options.prefix),
        end === undefined ? undefined : lt(KVTable.key, end),
        options.after === undefined ? undefined : gt(KVTable.key, options.after),
      ),
    )
    .orderBy(asc(KVTable.key))
    .limit(limit + 1)
    .all()
  const entries = rows
    .slice(0, limit)
    .flatMap((row) => (Option.isSome(row.value) ? [{ key: row.key, value: row.value.value }] : []))
  return rows.length <= limit ? { entries } : { entries, next: rows[limit - 1]!.key }
})

export const sessionGet = Effect.fnUntraced(function* (db: DB, sessionID: Session.ID) {
  const row = yield* db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get()
  return row ? fromRow(row) : undefined
})

/** `glob` is the pattern the store makes of `search`. */
export const sessionList = Effect.fnUntraced(function* (db: DB, input: SessionStore.ListInput, glob?: string) {
  const direction = input.anchor?.direction ?? "next"
  const requestedOrder = input.order ?? "desc"
  const order = direction === "previous" ? (requestedOrder === "asc" ? "desc" : "asc") : requestedOrder
  const sortColumn = SessionTable.time_updated
  const conditions: SQL[] = [
    sql`(${SessionTable.fork_session_id} IS NULL OR ${SessionTable.metadata} IS NULL OR json_type(${SessionTable.metadata}, ${SessionSide.METADATA_PATH}) IS NOT 'true')`,
  ]
  if ("directory" in input) conditions.push(eq(SessionTable.directory, input.directory))
  if (input.workspaceID) conditions.push(eq(SessionTable.workspace_id, input.workspaceID))
  if ("project" in input) conditions.push(eq(SessionTable.project_id, input.project))
  if ("project" in input && input.subpath !== undefined) {
    const exact = eq(SessionTable.path, input.subpath)
    const root =
      input.subpath === ""
        ? db.select({ worktree: ProjectTable.worktree }).from(ProjectTable).where(eq(ProjectTable.id, input.project))
        : undefined
    conditions.push(root ? or(exact, and(isNull(SessionTable.path), eq(SessionTable.directory, root)))! : exact)
  }
  if (input.search) conditions.push(sql`${SessionTable.title} GLOB ${glob}`)
  if (input.parentID !== undefined)
    conditions.push(
      input.parentID === null ? isNull(SessionTable.parent_id) : eq(SessionTable.parent_id, input.parentID),
    )
  if (input.archived !== undefined)
    conditions.push(input.archived ? isNotNull(SessionTable.time_archived) : isNull(SessionTable.time_archived))
  if (input.anchor) {
    conditions.push(
      order === "asc"
        ? or(
            gt(sortColumn, input.anchor.time),
            and(eq(sortColumn, input.anchor.time), gt(SessionTable.id, input.anchor.id)),
          )!
        : or(
            lt(sortColumn, input.anchor.time),
            and(eq(sortColumn, input.anchor.time), lt(SessionTable.id, input.anchor.id)),
          )!,
    )
  }
  const query = db
    .select()
    .from(SessionTable)
    .where(and(...conditions))
    .orderBy(
      order === "asc" ? asc(sortColumn) : desc(sortColumn),
      order === "asc" ? asc(SessionTable.id) : desc(SessionTable.id),
    )
  const rows = yield* input.limit === undefined ? query.all() : query.limit(input.limit).all()
  return (direction === "previous" ? rows.toReversed() : rows).map((row) => fromRow(row))
})

const withParts = Effect.fnUntraced(function* (db: DB, rows: Array<typeof SessionMessageTable.$inferSelect>) {
  const ids = rows.flatMap((row) => (row.type === "assistant" ? [row.id] : []))
  if (ids.length === 0) return rows
  const parts = yield* db
    .select()
    .from(SessionPartTable)
    .where(inArray(SessionPartTable.message_id, ids))
    .orderBy(asc(SessionPartTable.message_id), asc(SessionPartTable.ordinal))
    .all()
  return rows.map((row) => {
    const own = parts.filter((part) => part.message_id === row.id).map((part) => part.data)
    if (own.length === 0) return row
    const inline = "content" in row.data && Array.isArray(row.data.content) ? row.data.content : []
    return { ...row, data: { ...row.data, content: [...own, ...inline] } } as typeof row
  })
})

export const message = Effect.fnUntraced(function* (db: DB, id: SessionMessage.ID) {
  const row = yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, id)).get()
  if (!row) return undefined
  return {
    sessionID: row.session_id,
    message: yield* SessionHistory.decodeMessageRow((yield* withParts(db, [row]))[0]!),
  }
})

export const messages = Effect.fnUntraced(function* (db: DB, input: SessionStore.MessagesInput) {
  const direction = input.cursor?.direction ?? "next"
  const requestedOrder = input.order ?? "desc"
  const order = direction === "previous" ? (requestedOrder === "asc" ? "desc" : "asc") : requestedOrder
  const anchor = input.cursor
    ? yield* db
        .select({ seq: SessionMessageTable.seq })
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, input.sessionID), eq(SessionMessageTable.id, input.cursor.id)))
        .get()
    : undefined
  if (input.cursor && !anchor) return []
  const boundary = anchor
    ? order === "asc"
      ? gt(SessionMessageTable.seq, anchor.seq)
      : lt(SessionMessageTable.seq, anchor.seq)
    : undefined
  const query = db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, input.sessionID),
        boundary,
        input.type === undefined ? undefined : eq(SessionMessageTable.type, input.type),
      ),
    )
    .orderBy(order === "asc" ? asc(SessionMessageTable.seq) : desc(SessionMessageTable.seq))
  const rows = yield* input.limit === undefined ? query.all() : query.limit(input.limit).all()
  return yield* Effect.forEach(
    yield* withParts(db, direction === "previous" ? rows.toReversed() : rows),
    SessionHistory.decodeMessageRow,
  )
})
