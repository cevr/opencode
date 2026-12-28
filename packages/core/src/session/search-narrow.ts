export * as SessionSearchNarrow from "./search-narrow.js"

import { sql, type SQL } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { SessionSearchNarrowing } from "@opencode/plugin/search-index"
import type { Database } from "../database/database.js"
import { SessionSearchGateSql } from "./search-gate-sql.js"
import { SessionTable } from "./sql.js"

/**
 * Which rows count for a search a plugin narrows by session, and how those rank. bm25 weighs a hit by every row of its
 * table, those of other sessions included, so a search of only some sessions of a table ranks by the counted rows alone.
 */

type DatabaseService = Database.Interface["db"]

/** How many session IDs a search may name. */
const MAX_SESSIONS = 1000

export class InvalidError extends Schema.TaggedError<InvalidError>()("SessionSearch.InvalidNarrowingError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

const Sessions = Schema.Struct({
  under: Schema.optional(Schema.String),
  among: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  extra: Schema.optional(
    Schema.Array(
      Schema.Struct({
        sessions: Schema.optional(Schema.Array(Schema.String)),
        under: Schema.optional(Schema.Array(Schema.String)),
        classes: Schema.Array(Schema.String),
      }),
    ),
  ),
})
// A plugin's input is unchecked, and a wrong shape must not count as nothing named.
const decode = Schema.decodeUnknownEffect(Sessions)

/** A full-text table a search reads, and the sessions whose rows in it count; all of them without `sessions`. */
interface Table {
  readonly name: string
  readonly sessions?: ReadonlyArray<string>
}

export interface Narrowed {
  /** Whether only some sessions' rows count in some table, so that {@link rank} has to rank them. */
  readonly bySession: boolean
  /** The sessions the search is limited to. */
  readonly within?: ReadonlyArray<string>
  /** The classes that count for a session, undefined for all text. */
  readonly classes: (session: string) => ReadonlyArray<string> | undefined
  readonly tables: (gate: SessionSearchGateSql.Gate | undefined) => ReadonlyArray<Table>
}

/** What `input` lets a search read, its subtrees as they are now. */
export const resolve = Effect.fnUntraced(function* (
  db: DatabaseService,
  input: SessionSearchNarrowing,
): Effect.fn.Return<Narrowed, InvalidError> {
  const { extra = [], under } = yield* decode(input).pipe(
    Effect.mapError((error) => new InvalidError({ reason: `Invalid search narrowing: ${error.message}` })),
  )
  const base = input.classes
  if (extra.length > 0 && !base)
    return yield* new InvalidError({ reason: "Extra classes need the classes of every other session named too." })
  if (extra.some((item) => !item.sessions && !item.under))
    return yield* new InvalidError({ reason: "Extra classes need the sessions they are for." })
  const count = extra.reduce((sum, item) => sum + (item.sessions?.length ?? 0) + (item.under?.length ?? 0), 0)
  if (count > MAX_SESSIONS)
    return yield* new InvalidError({
      reason: `Extra classes name ${count} sessions; a search takes at most ${MAX_SESSIONS}.`,
    })

  const within = under === undefined ? undefined : yield* subtree(db, [under])
  const sets = yield* Effect.forEach(extra, (item) =>
    Effect.map(item.under?.length ? subtree(db, item.under) : Effect.succeed([]), (below) => ({
      classes: item.classes,
      sessions: new Set([...(item.sessions ?? []), ...below]),
    })),
  )
  return {
    bySession: within !== undefined || sets.length > 0,
    within,
    classes: (session) => base && [...base, ...sets.flatMap((set) => (set.sessions.has(session) ? set.classes : []))],
    tables: (gate) => {
      const everywhere = SessionSearchGateSql.tables(gate, base)
      const inside = within && new Set(within)
      const some = sets.length === 0 || !gate ? [] : SessionSearchGateSql.classes(gate)
      return [
        ...everywhere.map((name) => ({ name, sessions: within })),
        ...some.flatMap((name, position) => {
          const table = SessionSearchGateSql.table(position)
          if (position === 0 || everywhere.includes(table)) return []
          const sessions = new Set(sets.flatMap((set) => (set.classes.includes(name) ? Array.from(set.sessions) : [])))
          return [{ name: table, sessions: Array.from(sessions).filter((id) => !inside || inside.has(id)) }]
        }),
      ].filter((table) => table.sessions?.length !== 0)
    },
  }
})

/** The sessions with these IDs and all below them. UNION, not UNION ALL: a parent cycle ends the walk. */
const subtree = (db: DatabaseService, roots: ReadonlyArray<string>) =>
  db
    .all<{ id: string }>(
      sql`WITH RECURSIVE family(id) AS (
          SELECT id FROM ${SessionTable} WHERE id IN ${values(roots)}
          UNION SELECT child.id FROM ${SessionTable} AS child JOIN family ON child.parent_id = family.id
        ) SELECT id FROM family`,
    )
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.id)),
    )

/** A list as one parameter, since a statement takes only so many. */
export const values = (list: ReadonlyArray<string>) => sql`(SELECT value FROM json_each(${JSON.stringify(list)}))`

/**
 * The counted rows that match every phrase, as the CTE `scored`, and how many rows counted. Each phrase a row holds adds
 * more the rarer it is among the counted rows, by the weight of the row's column, and less in a long text; how often the
 * row repeats it is known only to bm25. So nothing in it is taken from a row that does not count.
 *
 * With `among`, the count a first page gave, only that many of the oldest rows count: entries get rising IDs, so those
 * are the rows it had, ranked as it ranked them, whatever was written since.
 */
export const rank = Effect.fnUntraced(function* (
  db: DatabaseService,
  tables: ReadonlyArray<Table>,
  phrases: ReadonlyArray<string>,
  among: number | undefined,
) {
  const union = (each: (name: SQL, counts: SQL) => SQL) =>
    sql.join(
      tables.map(({ name, sessions }) =>
        each(sql.raw(name), sessions ? sql`d.session_id IN ${values(sessions)}` : sql`1 = 1`),
      ),
      sql` UNION ALL `,
    )
  // Every full-text table keeps one row for each of its entries here, with the entry's word count per column.
  const entries = union(
    (name, counts) =>
      sql`SELECT z.id FROM ${name}_docsize AS z JOIN session_search_document AS d ON d.id = z.id WHERE ${counts}`,
  )
  const [total] =
    among === undefined ? yield* db.all<{ n: number }>(sql`SELECT count(*) AS n FROM (${entries})`) : [{ n: among }]
  const count = total?.n ?? 0
  const [last] = among
    ? yield* db.all<{ id: number }>(sql`SELECT id FROM (${entries}) ORDER BY id LIMIT 1 OFFSET ${among - 1}`)
    : []
  const matches = (terms: ReadonlyArray<unknown>, columns: SQL) =>
    union(
      (name, counts) => sql`SELECT ${columns} FROM json_each(${JSON.stringify(terms)}) AS p
        CROSS JOIN ${name} CROSS JOIN session_search_document AS d ON d.id = ${name}.rowid
        CROSS JOIN ${name}_docsize AS z ON z.id = d.id
        WHERE ${name} MATCH json_extract(p.value, '$[0]') AND ${counts}${last ? sql` AND d.id <= ${last.id}` : sql``}`,
    )
  const found = new Map(
    (yield* db.all<{ phrase: number; n: number }>(
      sql`SELECT phrase, count(*) AS n FROM (${matches(
        phrases.map((phrase) => [phrase]),
        sql`p.key AS phrase`,
      )}) GROUP BY phrase`,
    )).map((row) => [row.phrase, row.n]),
  )
  // The logarithm is taken here, as not every SQLite has one.
  const terms = phrases.map((phrase, index) => {
    const n = found.get(index) ?? 0
    return [phrase, Math.log(1 + (count - n + 0.5) / (n + 0.5))]
  })
  // An entry has text in one column. The size of its word count, a byte for each factor of 128, stands for its length.
  const score = sql`-json_extract(p.value, '$[1]') / (length(z.sz) - 3) * CASE WHEN substr(z.sz, 1, 1) > x'00' THEN 3.0
    WHEN substr(z.sz, 2, 1) > x'00' THEN 2.0 WHEN substr(z.sz, 3, 1) > x'00' THEN 1.5 ELSE 1.0 END`
  return {
    count,
    scored: sql`found AS MATERIALIZED (${matches(terms, sql`d.id AS id, p.key AS phrase, ${score} AS score`)}),
      scored AS (SELECT id AS rowid, sum(score) AS score FROM found GROUP BY id
        HAVING count(DISTINCT phrase) = ${phrases.length})`,
  }
})
