export * as SessionHistoryCache from "./history-cache.js"

import { and, asc, eq, gt, gte, inArray, sql, type SQL } from "drizzle-orm"
import { Context, Effect } from "effect"
import { Database } from "../database/database.js"
import { DatabaseBatch } from "../database/batch.js"
import { managesTransactionsNatively } from "../database/drizzle/effect-sqlite/session.js"
import type { MessageDecodeError } from "./error.js"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable } from "./sql.js"

type DatabaseService = Database.Interface["db"]
type Row = typeof SessionMessageTable.$inferSelect
type Entry = { readonly seq: number; readonly message: SessionMessage.Info }
type Decode = (rows: ReadonlyArray<Row>) => Effect.Effect<ReadonlyArray<Entry>, MessageDecodeError>

/**
 * Decoded history, kept per session so a Step decodes only the rows that changed since the last read instead of the
 * whole transcript. Nothing here is trusted on its own: SQLite reports every change.
 *
 * - Writes on this connection, whoever makes them (the projector, a transfer, a cascade from a deleted session), are
 *   journaled by TEMP triggers on `session_message` and `session_part`. TEMP objects live only on this connection
 *   and are never stored, so the database file and its schema do not change.
 * - A commit by any other connection (a CLI, another server) moves `PRAGMA data_version`, and the next read of every
 *   session decodes its rows again.
 *
 * Bounded: at most {@link MaxSessions} sessions and {@link MaxRows} rows per connection, least recently read first out.
 * A session bigger than {@link MaxRows} is not kept. Durable Object SQLite, which rejects TEMP objects, is not cached.
 */
export const MaxSessions = 64
export const MaxRows = 20_000

/** Reads around the cache, as before it existed; for tests comparing the two. */
export const Disabled = Context.Reference<boolean>("@opencode/SessionHistoryCache/Disabled", {
  defaultValue: () => false,
})

interface Kept {
  readonly id: SessionMessage.ID
  readonly entry: Entry
}

interface Session {
  /** Every row at or after this sequence is in `rows`. */
  from: number
  /** The connection's `data_version` before the rows were read. */
  version: number
  /** The last journal row already reflected in `rows`. */
  cursor: number
  last: number
  rows: Map<SessionMessage.ID, Kept>
  /** Moves on each merge, so a read that raced a newer one leaves the newer rows in place. */
  revision: number
}

interface Cache {
  ready: boolean
  readonly sessions: Map<SessionSchema.ID, Session>
  rows: number
}

const caches = new WeakMap<DatabaseService, Cache | false>()

const run = (db: DatabaseService, query: SQL | string) => db.run(query).pipe(Effect.orDie)
const all = <A>(db: DatabaseService, query: SQL) => db.all<A>(query).pipe(Effect.orDie)
const get = <A>(db: DatabaseService, query: SQL) => db.get<A>(query).pipe(Effect.orDie)

const Triggers = {
  history_cache_message_insert: `AFTER INSERT ON main.session_message WHEN NEW.session_id IN (SELECT session_id FROM temp.history_cache_watch) BEGIN INSERT INTO temp.history_cache_dirty (session_id, message_id) VALUES (NEW.session_id, NEW.id); END`,
  history_cache_message_update: `AFTER UPDATE ON main.session_message WHEN NEW.session_id IN (SELECT session_id FROM temp.history_cache_watch) OR OLD.session_id IN (SELECT session_id FROM temp.history_cache_watch) BEGIN INSERT INTO temp.history_cache_dirty (session_id, message_id) VALUES (OLD.session_id, OLD.id), (NEW.session_id, NEW.id); END`,
  history_cache_message_delete: `AFTER DELETE ON main.session_message WHEN OLD.session_id IN (SELECT session_id FROM temp.history_cache_watch) BEGIN INSERT INTO temp.history_cache_dirty (session_id, message_id) VALUES (OLD.session_id, OLD.id); END`,
  history_cache_part_insert: `AFTER INSERT ON main.session_part WHEN NEW.session_id IN (SELECT session_id FROM temp.history_cache_watch) BEGIN INSERT INTO temp.history_cache_dirty (session_id, message_id) VALUES (NEW.session_id, NEW.message_id); END`,
  history_cache_part_update: `AFTER UPDATE ON main.session_part WHEN NEW.session_id IN (SELECT session_id FROM temp.history_cache_watch) OR OLD.session_id IN (SELECT session_id FROM temp.history_cache_watch) BEGIN INSERT INTO temp.history_cache_dirty (session_id, message_id) VALUES (OLD.session_id, OLD.message_id), (NEW.session_id, NEW.message_id); END`,
  history_cache_part_delete: `AFTER DELETE ON main.session_part WHEN OLD.session_id IN (SELECT session_id FROM temp.history_cache_watch) BEGIN INSERT INTO temp.history_cache_dirty (session_id, message_id) VALUES (OLD.session_id, OLD.message_id); END`,
}
const TriggerCount = Object.keys(Triggers).length

// A rolled-back transaction takes TEMP objects created inside it with it, so their presence is checked on every read.
// AUTOINCREMENT: journal ids never repeat once read rows are deleted, so a cursor never skips a later write.
const install = Effect.fnUntraced(function* (db: DatabaseService) {
  yield* run(
    db,
    "CREATE TEMP TABLE IF NOT EXISTS history_cache_watch (session_id TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID",
  )
  yield* run(
    db,
    "CREATE TEMP TABLE IF NOT EXISTS history_cache_dirty (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, message_id TEXT NOT NULL)",
  )
  yield* run(
    db,
    "CREATE INDEX IF NOT EXISTS temp.history_cache_dirty_session_idx ON history_cache_dirty (session_id, id)",
  )
  for (const [name, body] of Object.entries(Triggers))
    yield* run(db, `CREATE TEMP TRIGGER IF NOT EXISTS ${name} ${body}`)
})

/**
 * The connection's `data_version`, whether every trigger is in place and whether `sessionID` is watched: a rolled-back
 * transaction takes TEMP objects and rows written inside it along.
 */
const state = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const row = yield* get<{ version: number; triggers: number; watched: number }>(
    db,
    sql`SELECT (SELECT data_version FROM pragma_data_version) AS version, (SELECT count(*) FROM temp.sqlite_master WHERE type = 'trigger' AND name GLOB 'history_cache_*') AS triggers, (SELECT count(*) FROM temp.history_cache_watch WHERE session_id = ${sessionID}) AS watched`,
  )
  const installed = row!.triggers === TriggerCount
  return { version: row!.version, installed, intact: installed && row!.watched === 1 }
})

const cacheFor = Effect.fnUntraced(function* (db: DatabaseService) {
  const known = caches.get(db)
  if (known !== undefined) return known || undefined
  if (managesTransactionsNatively(db.$client)) {
    caches.set(db, false)
    return undefined
  }
  const cache: Cache = { ready: false, sessions: new Map(), rows: 0 }
  caches.set(db, cache)
  return cache
})

const forget = (cache: Cache, sessionID: SessionSchema.ID) => {
  const session = cache.sessions.get(sessionID)
  if (!session) return
  cache.rows -= session.rows.size
  cache.sessions.delete(sessionID)
}

/** Drops every session, and the journal and watch list with them, after the TEMP objects went missing. */
const reset = Effect.fnUntraced(function* (db: DatabaseService, cache: Cache) {
  cache.sessions.clear()
  cache.rows = 0
  yield* install(db)
  yield* run(db, "DELETE FROM temp.history_cache_watch")
  yield* run(db, "DELETE FROM temp.history_cache_dirty")
  cache.ready = true
})

const unwatch = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  Effect.all([
    run(db, sql`DELETE FROM temp.history_cache_watch WHERE session_id = ${sessionID}`),
    run(db, sql`DELETE FROM temp.history_cache_dirty WHERE session_id = ${sessionID}`),
  ])

const select = (db: DatabaseService, sessionID: SessionSchema.ID, start: number | undefined, where?: SQL) =>
  db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        start === undefined ? undefined : gte(SessionMessageTable.seq, start),
        where,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)

const ordered = (rows: Iterable<Kept>, start: number | undefined) =>
  Array.from(rows, (kept) => kept.entry)
    .filter((entry) => start === undefined || entry.seq >= start)
    .sort((a, b) => a.seq - b.seq)

/**
 * The decoded rows of `sessionID` at or after `start` (all of them when undefined), in sequence order: what
 * `decode(rows)` returns for those rows read now, decoding only rows written since this connection last read them.
 */
export const entries = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  start: number | undefined,
  decode: Decode,
) {
  const cache = (yield* Disabled) ? undefined : yield* cacheFor(db)
  if (!cache) return yield* decode(yield* select(db, sessionID, start))
  if (!cache.ready) yield* reset(db, cache)
  const from = start ?? Number.NEGATIVE_INFINITY
  const kept = cache.sessions.get(sessionID)
  if (kept && kept.from <= from) {
    const revision = kept.revision
    const dirty = yield* all<{ id: number; message_id: SessionMessage.ID }>(
      db,
      sql`SELECT id, message_id FROM temp.history_cache_dirty WHERE session_id = ${sessionID} AND id > ${kept.cursor} ORDER BY id`,
    )
    const cursor = dirty.at(-1)?.id ?? kept.cursor
    const ids = [...new Set(dirty.map((row) => row.message_id))]
    const fresh = [
      ...(yield* select(
        db,
        sessionID,
        kept.from === Number.NEGATIVE_INFINITY ? undefined : kept.from,
        gt(SessionMessageTable.seq, kept.last),
      )),
    ]
    for (const batch of DatabaseBatch.batches(ids, 1, 3))
      fresh.push(...(yield* select(db, sessionID, undefined, inArray(SessionMessageTable.id, batch))))
    const now = yield* state(db, sessionID)
    if (now.version === kept.version && now.intact) {
      const unique = [...new Map(fresh.map((row) => [row.id, row])).values()].sort((a, b) => a.seq - b.seq)
      const decoded = yield* decode(unique)
      // A read that started before another one merged keeps its answer but leaves the newer rows in place.
      const owner = kept.revision === revision && cache.sessions.get(sessionID) === kept
      const rows = owner ? kept.rows : new Map(kept.rows)
      const size = rows.size
      for (const id of ids) rows.delete(id)
      for (const [index, entry] of decoded.entries()) {
        const row = unique[index]!
        if (row.seq >= kept.from) rows.set(row.id, { id: row.id, entry })
      }
      if (owner) {
        cache.rows += rows.size - size
        kept.cursor = cursor
        kept.last = unique.reduce((last, row) => Math.max(last, row.seq), kept.last)
        kept.revision++
        cache.sessions.delete(sessionID)
        cache.sessions.set(sessionID, kept)
        yield* run(db, sql`DELETE FROM temp.history_cache_dirty WHERE session_id = ${sessionID} AND id <= ${cursor}`)
      }
      return ordered(rows.values(), start)
    }
    if (!now.installed) yield* reset(db, cache)
  }
  // Watched before the read, so a write after it is journaled; the version is taken before it, so a commit by another
  // connection during it shows on the next read.
  forget(cache, sessionID)
  yield* run(db, sql`INSERT OR IGNORE INTO temp.history_cache_watch (session_id) VALUES (${sessionID})`)
  const before = yield* state(db, sessionID)
  const cursor =
    (yield* get<{ id: number | null }>(db, sql`SELECT max(id) AS id FROM temp.history_cache_dirty`))?.id ?? 0
  const rows = yield* select(db, sessionID, start)
  const decoded = yield* decode(rows)
  if (rows.length > MaxRows || !before.installed) {
    yield* unwatch(db, sessionID)
    return decoded
  }
  const session: Session = {
    from,
    version: before.version,
    cursor,
    last: rows.at(-1)?.seq ?? Number.NEGATIVE_INFINITY,
    rows: new Map(decoded.map((entry, index) => [rows[index]!.id, { id: rows[index]!.id, entry }])),
    revision: 0,
  }
  // Another read may have kept this session meanwhile; the later one replaces it.
  forget(cache, sessionID)
  cache.sessions.set(sessionID, session)
  cache.rows += session.rows.size
  for (const [id] of cache.sessions) {
    if (cache.sessions.size <= MaxSessions && cache.rows <= MaxRows) break
    if (id === sessionID) continue
    forget(cache, id)
    yield* unwatch(db, id)
  }
  yield* run(db, sql`DELETE FROM temp.history_cache_dirty WHERE session_id = ${sessionID} AND id <= ${cursor}`)
  return decoded
})
