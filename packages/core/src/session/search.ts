export * as SessionSearch from "./search.js"

import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, sql, type SQL } from "drizzle-orm"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { SessionSearchDecided, SessionSearchNarrowing, SessionSearchPaging } from "@opencode/plugin/search-index"
import { optional } from "@opencode/schema/schema"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/schema/session"
import type { Tool } from "@opencode/schema/tool"
import { Database } from "../database/database.js"
import { SessionHistory } from "./history.js"
import { SessionMessage } from "./message.js"
import { SessionSearchGate } from "./search-gate.js"
import { SessionSearchIndex } from "./search-index.js"
import { SessionSearchNarrow } from "./search-narrow.js"
import { SessionMessageTable, SessionTable } from "./sql.js"

type DatabaseService = Database.Interface["db"]

/** Characters of context on each side of a snippet's match. */
const SNIPPET_CONTEXT = 120
/** Characters of a tool's input shown in its one-line summary. Full text goes through the tool output limit. */
const TOOL_SUMMARY_INPUT = 120
const MAX_MATCHES_PER_SESSION = 3

const VISIBLE_TYPES = ["user", "assistant", "compaction", "shell", "synthetic", "skill"] as const
const VISIBLE_WITH_SYSTEM = [...VISIBLE_TYPES, "system"] as const

class IndexUnavailableError extends Schema.TaggedError<IndexUnavailableError>()(
  "SessionSearch.IndexUnavailableError",
  {
    reason: Schema.String,
  },
) {
  override get message() {
    return this.reason
  }
}

class InvalidDateError extends Schema.TaggedError<InvalidDateError>()("SessionSearch.InvalidDateError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

class SessionNotFoundError extends Schema.TaggedError<SessionNotFoundError>()(
  "SessionSearch.SessionNotFoundError",
  {
    sessionID: Session.ID,
  },
) {
  override get message() {
    return `Session not found: ${this.sessionID}`
  }
}

class MessageNotFoundError extends Schema.TaggedError<MessageNotFoundError>()(
  "SessionSearch.MessageNotFoundError",
  {
    sessionID: Session.ID,
    messageID: SessionMessage.ID,
  },
) {
  override get message() {
    return `Message ${this.messageID} not found in session ${this.sessionID}`
  }
}

const SessionSummary = Schema.Struct({
  sessionID: Session.ID,
  title: Schema.String,
  directory: Schema.String,
  created: Schema.String,
  updated: Schema.String,
  parentID: Session.ID.pipe(optional),
})
type SessionSummary = typeof SessionSummary.Type

const Match = Schema.Struct({
  messageID: SessionMessage.ID.pipe(optional),
  type: Schema.String,
  time: Schema.String,
  snippet: Schema.String,
})
type Match = typeof Match.Type

const SearchItem = Schema.Struct({
  ...SessionSummary.fields,
  matches: Schema.Array(Match).pipe(optional),
  /** A listed session also says how many messages and compactions it holds. */
  messageCount: Schema.Number.pipe(optional),
  compactionCount: Schema.Number.pipe(optional),
})
type SearchItem = typeof SearchItem.Type

/** The index's progress while its build runs: the results so far cover only what it has reached. */
const IndexProgress = Schema.Struct({
  status: Schema.Literals(["building", "failed"]),
  processed: Schema.Number,
  total: Schema.Number,
})

// Status and cursor come before items, so they survive when a long response is cut at the tool output limit.
export const SearchOutput = Schema.Struct({
  partial: Schema.Boolean.annotate({
    description: "True while the search index is still building or incomplete; results may be missing.",
  }).pipe(optional),
  next: Schema.NullOr(Schema.Number).pipe(optional),
  index: IndexProgress.pipe(optional),
  items: Schema.Array(SearchItem),
})
export type SearchOutput = typeof SearchOutput.Type

const CallDetail = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  error: Schema.String.pipe(optional),
  input: Schema.String.pipe(optional),
  output: Schema.String.pipe(optional),
  metadata: Schema.Record(Schema.String, Schema.Json).pipe(optional),
})
type CallDetail = typeof CallDetail.Type

const ReadMessage = Schema.Struct({
  messageID: SessionMessage.ID,
  type: Schema.String,
  time: Schema.String,
  text: Schema.String.pipe(optional),
  calls: Schema.Array(Schema.Union([Schema.String, CallDetail])).pipe(optional),
  metadata: Schema.Record(Schema.String, Schema.Unknown).pipe(optional),
})
type ReadMessage = typeof ReadMessage.Type

// The cursors come before messages, so they survive when a long page is cut at the tool output limit.
export const ReadOutput = Schema.Struct({
  session: SessionSummary,
  older: SessionMessage.ID.pipe(optional),
  newer: SessionMessage.ID.pipe(optional),
  messages: Schema.Array(ReadMessage),
})
export type ReadOutput = typeof ReadOutput.Type

interface SearchInput extends SessionSearchNarrowing {
  readonly query?: string
  /** Only sessions in this project. Ignored when `sessionID` or `directory` is set. */
  readonly projectID?: Project.ID
  readonly sessionID?: Session.ID
  readonly directory?: string
  readonly subagents?: boolean
  readonly sort?: "relevance" | "recent"
  readonly since?: string
  readonly until?: string
  readonly limit?: number
  readonly offset?: number
}

interface ReadInput {
  readonly sessionID: Session.ID
  readonly messageID?: SessionMessage.ID
  readonly direction?: "around" | "before" | "after"
  readonly limit?: number
  readonly full?: boolean
}

type Answer = SearchOutput & SessionSearchDecided & SessionSearchPaging

interface Interface {
  readonly search: (
    input?: SearchInput,
  ) => Effect.Effect<Answer, IndexUnavailableError | InvalidDateError | SessionSearchNarrow.InvalidError>
  readonly read: (input: ReadInput) => Effect.Effect<ReadOutput, SessionNotFoundError | MessageNotFoundError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionSearch") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const gate = yield* SessionSearchGate.Service

    const search = Effect.fn("SessionSearch.search")(function* (input: SearchInput = {}) {
      const range = parseDateRange(input.since, input.until)
      if (range instanceof InvalidDateError) return yield* range
      const query = input.query?.trim()
      yield* gate.caughtUp
      if (!query) return yield* listSessions(db, gate, input, range)
      // One snapshot, so what is shown of a hit is what the index held when it matched.
      return yield* db
        .transaction(() => searchSessions(db, gate, { ...input, query }, range))
        .pipe(
          Effect.catch((error) =>
            error instanceof IndexUnavailableError || error instanceof SessionSearchNarrow.InvalidError
              ? Effect.fail(error)
              : Effect.die(error),
          ),
        )
    })

    const read = Effect.fn("SessionSearch.read")(function* (input: ReadInput) {
      return yield* readSession(db, input)
    })

    return Service.of({ search, read })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, SessionSearchGate.node],
})

const listSessions = Effect.fnUntraced(function* (
  db: DatabaseService,
  gate: Pick<SessionSearchGate.Interface, "decided">,
  input: SearchInput,
  range: DateRange,
): Effect.fn.Return<Answer, SessionSearchNarrow.InvalidError> {
  const narrowed = yield* SessionSearchNarrow.resolve(db, input)
  const limit = clamp(input.limit ?? 20, 1, 100)
  const offset = Math.max(0, input.offset ?? 0)
  const conditions = sessionConditions({
    sessionID: input.sessionID,
    projectID: input.sessionID || input.directory ? undefined : input.projectID,
    directory: input.directory,
    subagents: input.sessionID ? true : (input.subagents ?? narrowed.within !== undefined),
  })
  if (narrowed.within) conditions.push(sql`session_v2.id IN ${SessionSearchNarrow.values(narrowed.within)}`)
  const among = narrowed.bySession ? (input.among ?? (yield* countSessions(db, conditions))) : undefined
  // A page after the first covers only the sessions the first one did; rows get rising IDs.
  if (input.among && narrowed.bySession)
    conditions.push(sql`session_v2.rowid <= coalesce((SELECT max(id) FROM (SELECT session_v2.rowid AS id FROM session_v2
      ${conditions.length > 0 ? sql`WHERE ${and(...conditions)}` : sql``} ORDER BY id LIMIT ${input.among})), 0)`)
  if (range.since !== undefined) conditions.push(gte(SessionTable.time_updated, range.since))
  if (range.until !== undefined) conditions.push(lte(SessionTable.time_updated, range.until))
  const rows = yield* db
    .select()
    .from(SessionTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(SessionTable.time_updated), desc(SessionTable.id))
    .limit(limit + 1)
    .offset(offset)
    .all()
    .pipe(Effect.orDie)
  const page = rows.slice(0, limit)
  const state = yield* SessionSearchIndex.state(db)
  const shown = yield* SessionSearchGate.shown(
    db,
    state,
    page.map((row) => row.id),
    narrowed.classes,
  )
  const counts = new Map(
    page.length === 0
      ? []
      : (yield* db
          .all<{ session_id: string; messages: number; compactions: number }>(sql`
            SELECT session_id, count(*) AS messages, coalesce(sum(type = 'compaction'), 0) AS compactions
            FROM session_message WHERE session_id IN (${sql.join(
              page.map((row) => sql`${row.id}`),
              sql`, `,
            )}) GROUP BY session_id
          `)
          .pipe(Effect.orDie)).map((row) => [row.session_id, row] as const),
  )
  return {
    ...gate.decided(state),
    next: rows.length > limit ? offset + limit : null,
    ...(rows.length > limit && among !== undefined ? { among } : {}),
    items: page.map((row) => ({
      ...toSummary(row, shown(row.id)),
      messageCount: counts.get(row.id)?.messages ?? 0,
      compactionCount: counts.get(row.id)?.compactions ?? 0,
    })),
  }
})

const readable = <A, E>(query: Effect.Effect<A, E>) =>
  query.pipe(
    Effect.catch((error) => {
      if (!SessionSearchIndex.isQueryError(error)) return Effect.die(error)
      return Effect.fail(new IndexUnavailableError({ reason: "Session search index is unavailable." }))
    }),
  )

const countSessions = Effect.fnUntraced(function* (db: DatabaseService, conditions: ReadonlyArray<SQL>) {
  const row = yield* db
    .select({ n: sql<number>`count(*)` })
    .from(SessionTable)
    .where(and(...conditions))
    .get()
    .pipe(Effect.orDie)
  return row?.n ?? 0
})

const searchSessions = Effect.fnUntraced(function* (
  db: DatabaseService,
  gate: Pick<SessionSearchGate.Interface, "open" | "decided">,
  input: SearchInput & { readonly query: string },
  range: DateRange,
): Effect.fn.Return<Answer, IndexUnavailableError | SessionSearchNarrow.InvalidError> {
  const narrowed = yield* SessionSearchNarrow.resolve(db, input)
  // SQLite's FTS5 MATCH parser truncates at NUL mid-quote, leaving quoted terms unterminated.
  const query = input.query.replaceAll("\0", " ")
  const phrases = matchQuery(SessionSearchIndex.foldText(query))
  // Read index state before querying so a build finishing mid-query does not hide partial results.
  const state = yield* SessionSearchIndex.state(db)
  const decided = gate.decided(state)
  if (phrases.length === 0) return { ...decided, items: [] }

  // With `sessionID` a page is that session's matches; without it, ranked sessions with their best matches each.
  const scoped = input.sessionID !== undefined
  const limit = clamp(input.limit ?? (scoped ? MAX_MATCHES_PER_SESSION : 5), 1, 20)
  const offset = Math.max(0, Math.floor(input.offset ?? 0))
  const filters = sessionConditions({
    sessionID: input.sessionID,
    projectID: input.sessionID || input.directory ? undefined : input.projectID,
    directory: input.directory,
    subagents: input.sessionID ? true : (input.subagents ?? true),
  })
  const recent = input.sort === "recent"
  const needsTime = recent || range.since !== undefined || range.until !== undefined
  if (range.since !== undefined) filters.push(sql`coalesce(m.time_created, session_v2.time_created) >= ${range.since}`)
  if (range.until !== undefined) filters.push(sql`coalesce(m.time_created, session_v2.time_created) <= ${range.until}`)
  // A plugin's new rule has not taken the index over yet, so it may hold what the plugin withholds.
  if (!gate.open(state)) {
    if (!state) return yield* new IndexUnavailableError({ reason: "Session search index is unavailable." })
    const total = SessionSearchIndex.current(state) ? state.total : 0
    return { ...decided, partial: true, index: { status: "building", processed: 0, total }, items: [] }
  }
  const waiting = SessionSearchIndex.current(state) ? yield* SessionSearchGate.waiting(db, state) : 0
  const progress = {
    ...decided,
    ...(SessionSearchIndex.current(state) && (state.status !== "done" || waiting > 0)
      ? {
          partial: true,
          index: {
            status: state.status === "failed" ? state.status : ("building" as const),
            processed: Math.max(0, state.processed - waiting),
            total: state.total,
          },
        }
      : {}),
  }
  const tables = narrowed.tables(SessionSearchIndex.current(state) ? state.gate : undefined)
  if (tables.length === 0) return { ...progress, items: [] }
  const ranked = narrowed.bySession
    ? yield* readable(SessionSearchNarrow.rank(db, tables, phrases, input.among))
    : undefined
  const native = ranked || tables.length > 1 ? undefined : sql.raw(tables[0]!.name)
  // Every hit, with the key a page orders by (lower first). MATERIALIZED keeps bm25 inside the full-text query, out of
  // the aggregate and window that rank it; the page's sessions are filtered with IN, one pass over the hits, rather than
  // joined, which scans them once per session. Ties fall to the score, the session ID and the index row, so the same
  // index pages the same way every time. The default relevance query stays free of the session_message join.
  // Title hits (source_id = session_id) fall back to session_v2.time_created rather than time_updated.
  const [table, score] = native
    ? [native, sql`bm25(${native}, 3.0, 2.0, 1.5, 1.0)`]
    : [sql`scored`, sql`scored.score`]
  const hits = sql`
    WITH ${native ? sql`` : sql`${ranked?.scored ?? scoredAcross(tables.map((item) => item.name), phrases)},`}
    hit AS MATERIALIZED (
      SELECT d.id AS doc, d.source_id AS source_id, d.session_id AS session_id, ${score} AS score,
        ${recent ? sql`-coalesce(m.time_created, session_v2.time_created)` : score} AS sort
      FROM ${table}
      JOIN session_search_document AS d ON d.id = ${table}.rowid
      JOIN session_v2 ON session_v2.id = d.session_id
      ${needsTime ? sql`LEFT JOIN session_message AS m ON m.id = d.source_id` : sql``}
      WHERE ${native ? sql`${table} MATCH ${phrases.join(" AND ")}` : sql`1 = 1`}${filters.length > 0 ? sql` AND ${and(...filters)}` : sql``}
    )`
  const statement = scoped
    ? sql`${hits}
        SELECT source_id, session_id FROM hit ORDER BY sort, score, doc LIMIT ${limit + 1} OFFSET ${offset}`
    : sql`${hits},
        ranked AS MATERIALIZED (
          SELECT session_id, min(sort) AS best, min(score) AS top FROM hit GROUP BY session_id
          ORDER BY best, top, session_id LIMIT ${limit + 1} OFFSET ${offset}
        ),
        numbered AS (
          SELECT hit.source_id, hit.session_id, hit.sort, hit.score, hit.doc,
            (SELECT best FROM ranked WHERE ranked.session_id = hit.session_id) AS best,
            (SELECT top FROM ranked WHERE ranked.session_id = hit.session_id) AS top,
            row_number() OVER (PARTITION BY hit.session_id ORDER BY hit.sort, hit.score, hit.doc) AS n
          FROM hit WHERE hit.session_id IN (SELECT session_id FROM ranked)
        )
        SELECT source_id, session_id FROM numbered WHERE n <= ${MAX_MATCHES_PER_SESSION}
        ORDER BY best, top, session_id, sort, score, doc`
  const rows = yield* readable(db.all<{ source_id: string; session_id: string }>(statement))

  // One row past the page says another page exists.
  const grouped = new Map<Session.ID, string[]>()
  let more = false
  if (scoped) {
    more = rows.length > limit
    for (const row of rows.slice(0, limit)) {
      const sessionID = Session.ID.make(row.session_id)
      grouped.set(sessionID, [...(grouped.get(sessionID) ?? []), row.source_id])
    }
  } else
    for (const row of rows) {
      const sessionID = Session.ID.make(row.session_id)
      const list = grouped.get(sessionID)
      if (list) list.push(row.source_id)
      else if (grouped.size < limit) grouped.set(sessionID, [row.source_id])
      else more = true
    }
  const paging = more ? { next: offset + limit, ...(ranked ? { among: ranked.count } : {}) } : {}
  if (grouped.size === 0) return { ...progress, ...paging, items: [] }

  const sessionIDs = Array.from(grouped.keys())
  const sessionMap = new Map(
    (yield* db.select().from(SessionTable).where(inArray(SessionTable.id, sessionIDs)).all().pipe(Effect.orDie)).map(
      (row) => [row.id, row] as const,
    ),
  )

  const messageIDs = Array.from(grouped.entries()).flatMap(([sessionID, sources]) =>
    sources.flatMap((source) => (source === sessionID ? [] : [SessionMessage.ID.make(source)])),
  )
  const messageRows =
    messageIDs.length === 0
      ? []
      : yield* db
          .select()
          .from(SessionMessageTable)
          .where(inArray(SessionMessageTable.id, messageIDs))
          .all()
          .pipe(Effect.orDie)
  const messageMap = new Map(
    (yield* decodeWindowRows(db, messageRows)).map((decoded) => [decoded.row.id, decoded] as const),
  )
  const terms = parseSnippetTerms(query)
  const shown = yield* SessionSearchGate.shown(db, state, [...sessionIDs, ...messageIDs], narrowed.classes)

  const items: SearchItem[] = []
  for (const [sessionID, sources] of grouped) {
    const session = sessionMap.get(sessionID)
    if (!session) continue
    const matches: Match[] = []
    for (const source of sources) {
      if (source === sessionID) {
        const title = shown(sessionID) ?? session.title
        if (!title) continue
        matches.push({
          type: "title",
          time: formatTime(session.time_created),
          snippet: makeSnippet(title, terms),
        })
        continue
      }
      const decoded = messageMap.get(SessionMessage.ID.make(source))
      if (!decoded) continue
      const text = shown(source) ?? extractIndexedText(decoded.message)
      if (!text) continue
      matches.push({
        messageID: decoded.row.id,
        type: decoded.row.type,
        time: formatTime(decoded.row.time_created),
        snippet: makeSnippet(text, terms),
      })
    }
    if (matches.length === 0) continue
    const summary = toSummary(session, shown(sessionID))
    items.push({ ...summary, matches })
  }

  return { ...progress, ...paging, items }
})

/**
 * Reads up to `limit` messages around, before or after `messageID`, or from the newest (around, before) or oldest
 * (after) message without one. Before and after exclude the anchor, and the cursors are the oldest and newest message
 * returned, so passing one back with the same direction never repeats a message.
 */
const readSession = Effect.fnUntraced(function* (
  db: DatabaseService,
  input: ReadInput,
): Effect.fn.Return<ReadOutput, SessionNotFoundError | MessageNotFoundError> {
  const session = yield* db
    .select()
    .from(SessionTable)
    .where(eq(SessionTable.id, input.sessionID))
    .get()
    .pipe(Effect.orDie)
  if (!session) return yield* new SessionNotFoundError({ sessionID: input.sessionID })

  const full = input.full === true
  const visible = full ? VISIBLE_WITH_SYSTEM : VISIBLE_TYPES
  const filter = and(eq(SessionMessageTable.session_id, input.sessionID), inArray(SessionMessageTable.type, visible))
  const limit = clamp(input.limit ?? 7, 1, 50)
  const direction = input.direction ?? "around"
  const pageRows = (dir: "older" | "newer", seq: number | undefined, count: number) =>
    db
      .select()
      .from(SessionMessageTable)
      .where(
        seq === undefined
          ? filter
          : and(filter, dir === "older" ? lt(SessionMessageTable.seq, seq) : gt(SessionMessageTable.seq, seq)),
      )
      .orderBy(dir === "older" ? desc(SessionMessageTable.seq) : asc(SessionMessageTable.seq))
      .limit(count + 1)
      .all()
      .pipe(Effect.orDie)

  const anchor = input.messageID
    ? yield* db
        .select()
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, input.sessionID), eq(SessionMessageTable.id, input.messageID)))
        .get()
        .pipe(Effect.orDie)
    : undefined
  if (input.messageID && !anchor)
    return yield* new MessageNotFoundError({ sessionID: input.sessionID, messageID: input.messageID })

  if (anchor && direction === "around") {
    const beforeCount = Math.floor((limit - 1) / 2)
    const afterCount = limit - 1 - beforeCount
    const before = yield* pageRows("older", anchor.seq, beforeCount)
    const after = yield* pageRows("newer", anchor.seq, afterCount)
    const rows = [...before.slice(0, beforeCount).toReversed(), anchor, ...after.slice(0, afterCount)]
    return formatReadOutput(
      session,
      yield* decodeWindowRows(db, rows),
      full,
      before.length > beforeCount ? rows[0]?.id : undefined,
      after.length > afterCount ? rows.at(-1)?.id : undefined,
    )
  }

  if (direction === "after") {
    const rows = yield* pageRows("newer", anchor?.seq, limit)
    const page = rows.slice(0, limit)
    return formatReadOutput(
      session,
      yield* decodeWindowRows(db, page),
      full,
      anchor ? (page[0]?.id ?? anchor.id) : undefined,
      rows.length > limit ? page.at(-1)?.id : undefined,
    )
  }

  const rows = yield* pageRows("older", anchor?.seq, limit)
  const page = rows.slice(0, limit).toReversed()
  return formatReadOutput(
    session,
    yield* decodeWindowRows(db, page),
    full,
    rows.length > limit ? page[0]?.id : undefined,
    anchor ? (page.at(-1)?.id ?? anchor.id) : undefined,
  )
})

type DecodedRow = {
  readonly row: typeof SessionMessageTable.$inferSelect
  readonly message: SessionMessage.MediaInfo
}

/** Decodes rows without hydrating media blobs. A row that no longer decodes is skipped instead of failing the page. */
const decodeWindowRows = (
  db: DatabaseService,
  rows: ReadonlyArray<typeof SessionMessageTable.$inferSelect>,
): Effect.Effect<DecodedRow[]> => {
  if (rows.length === 0) return Effect.succeed([])
  return SessionHistory.decodeMessageRowsWithRefs(db, rows).pipe(
    Effect.map((messages) =>
      rows.flatMap((row, index) => {
        const message = messages[index]
        return message ? [{ row, message }] : []
      }),
    ),
    Effect.catch(() =>
      rows.length === 1
        ? Effect.succeed([])
        : Effect.forEach(rows, (row) =>
            SessionHistory.decodeMessageRowsWithRefs(db, [row]).pipe(
              Effect.map(([message]) => (message ? [{ row, message }] : [])),
              Effect.orElseSucceed(() => []),
            ),
          ).pipe(Effect.map((decoded) => decoded.flat())),
    ),
  )
}

function formatReadOutput(
  session: typeof SessionTable.$inferSelect,
  rows: ReadonlyArray<DecodedRow>,
  full: boolean,
  older: SessionMessage.ID | undefined,
  newer: SessionMessage.ID | undefined,
): ReadOutput {
  return {
    session: toSummary(session),
    ...(older === undefined ? {} : { older }),
    ...(newer === undefined ? {} : { newer }),
    messages: rows.map((entry) => formatMessage(entry.row, entry.message, full)),
  }
}

function formatMessage(
  row: typeof SessionMessageTable.$inferSelect,
  message: SessionMessage.MediaInfo,
  full: boolean,
): ReadMessage {
  const base: {
    messageID: SessionMessage.ID
    type: string
    time: string
    text?: string
    calls?: Array<string | CallDetail>
    metadata?: ReadMessage["metadata"]
  } = {
    messageID: row.id,
    type: row.type,
    time: formatTime(row.time_created),
  }
  if (full && message.metadata && Object.keys(message.metadata).length > 0) base.metadata = message.metadata

  if (
    message.type === "user" ||
    message.type === "synthetic" ||
    message.type === "system" ||
    message.type === "skill"
  ) {
    const text = nonEmpty(message.text)
    if (text !== undefined) base.text = text
    return base
  }
  if (message.type === "compaction") {
    const raw =
      message.status === "completed"
        ? message.summary
        : message.status === "failed"
          ? message.error.message
          : "(compaction running)"
    const text = nonEmpty(raw)
    if (text !== undefined) base.text = text
    return base
  }
  if (message.type === "shell") {
    const raw =
      full && message.output?.output ? `$ ${message.command}\n${message.output.output}` : `$ ${message.command}`
    const text = nonEmpty(raw)
    if (text !== undefined) base.text = text
    return base
  }
  if (message.type === "assistant") {
    const joined = message.content
      .flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text] : []))
      .join("\n\n")
    const text = nonEmpty(joined)
    if (text !== undefined) base.text = text
    const calls = message.content.flatMap((part) => (part.type === "tool" ? [formatCall(part, full)] : []))
    if (calls.length > 0) base.calls = calls
    return base
  }
  return base
}

function formatCall(part: SessionMessage.AssistantTool, full: boolean): string | CallDetail {
  const inputText = part.state.status === "streaming" ? part.state.input : JSON.stringify(part.state.input)
  if (!full) {
    const args = cap(inputText, TOOL_SUMMARY_INPUT) ?? ""
    const suffix = part.state.status === "error" ? " → error" : ""
    return `${part.name}(${args})${suffix}`
  }
  const detail: {
    name: string
    status: string
    input?: string
    output?: string
    error?: string
    metadata?: CallDetail["metadata"]
  } = { name: part.name, status: part.state.status }
  const input = nonEmpty(inputText)
  if (input !== undefined) detail.input = input
  if (part.state.status === "completed") {
    const output = nonEmpty(toolContentText(part.state.content))
    if (output !== undefined) detail.output = output
  }
  if (part.state.status === "error") {
    const error = nonEmpty(part.state.error.message)
    if (error !== undefined) detail.error = error
    if (part.state.content) {
      const output = nonEmpty(toolContentText(part.state.content))
      if (output !== undefined) detail.output = output
    }
  }
  if (part.state.status !== "streaming" && part.state.metadata && Object.keys(part.state.metadata).length > 0) {
    detail.metadata = part.state.metadata
  }
  return detail
}

function toolContentText(content: ReadonlyArray<Tool.Content>) {
  return content.map((item) => (item.type === "text" ? item.text : `[file: ${item.name ?? item.mime}]`)).join("\n")
}

function extractIndexedText(message: SessionMessage.MediaInfo) {
  if (message.type === "user") return message.text.slice(0, SessionSearchIndex.MaxText)
  if (message.type === "compaction" && message.status === "completed")
    return message.summary.slice(0, SessionSearchIndex.MaxText)
  if (message.type === "assistant")
    return message.content
      .flatMap((part) => {
        const text =
          part.type === "text"
            ? part.text.slice(0, SessionSearchIndex.MaxText)
            : part.type === "tool"
              ? SessionSearchIndex.toolText(part)
              : ""
        return text.trim() ? [text] : []
      })
      .join("\n\n")
      .slice(0, SessionSearchIndex.MaxText)
  if (message.type === "shell") return SessionSearchIndex.shellText(message)
  return ""
}

/** `title` stands in for the session's own where a plugin decided it. */
function toSummary(row: typeof SessionTable.$inferSelect, title = row.title): SessionSummary {
  const summary: {
    sessionID: Session.ID
    title: string
    directory: string
    created: string
    updated: string
    parentID?: Session.ID
  } = {
    sessionID: row.id,
    title: title || "(untitled)",
    directory: row.directory,
    created: formatTime(row.time_created),
    updated: formatTime(row.time_updated),
  }
  if (row.parent_id !== null) summary.parentID = row.parent_id
  return summary
}

function formatTime(ms: number) {
  return DateTime.formatIso(DateTime.makeUnsafe(ms)).slice(0, 16).replace("T", " ")
}

type DateRange = {
  readonly since: number | undefined
  readonly until: number | undefined
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/

function parseDateRange(sinceInput: string | undefined, untilInput: string | undefined): DateRange | InvalidDateError {
  const since = sinceInput === undefined ? undefined : parseIsoDate(sinceInput, "start")
  if (sinceInput !== undefined && since === undefined) {
    return new InvalidDateError({
      reason: `Invalid since date ${JSON.stringify(sinceInput)}. Use UTC ISO 8601 (e.g. 2026-11-01 or 2026-11-01T12:00:00Z).`,
    })
  }
  const until = untilInput === undefined ? undefined : parseIsoDate(untilInput, "end")
  if (untilInput !== undefined && until === undefined) {
    return new InvalidDateError({
      reason: `Invalid until date ${JSON.stringify(untilInput)}. Use UTC ISO 8601 (e.g. 2026-11-01 or 2026-11-01T12:00:00Z).`,
    })
  }
  if (since !== undefined && until !== undefined && since > until) {
    return new InvalidDateError({
      reason: `Invalid date range: since (${JSON.stringify(sinceInput)}) is after until (${JSON.stringify(untilInput)}).`,
    })
  }
  return { since, until }
}

function parseIsoDate(value: string, bound: "start" | "end") {
  const match = ISO_DATE.exec(value)
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hasTime = match[4] !== undefined
  const endOfDay = !hasTime && bound === "end"
  const hour = hasTime ? Number(match[4]) : endOfDay ? 23 : 0
  const minute = hasTime ? Number(match[5]) : endOfDay ? 59 : 0
  const second = match[6] !== undefined ? Number(match[6]) : endOfDay ? 59 : 0
  const ms = match[7] !== undefined ? Number(match[7].padEnd(3, "0")) : endOfDay ? 999 : 0
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return undefined

  // setUTCFullYear avoids Date.UTC mapping years 00-99 into 1900-1999.
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, ms)
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined

  const tz = match[8]
  if (!tz || tz === "Z") return date.getTime()
  const tzHour = Number(tz.slice(1, 3))
  const tzMinute = Number(tz.slice(4, 6))
  if (tzHour > 23 || tzMinute > 59) return undefined
  const sign = tz[0] === "+" ? 1 : -1
  return date.getTime() - sign * (tzHour * 60 + tzMinute) * 60_000
}

function sessionConditions(input: {
  readonly sessionID?: Session.ID
  readonly projectID?: Project.ID
  readonly directory?: string
  readonly subagents: boolean
}) {
  const conditions: SQL[] = []
  if (input.sessionID) conditions.push(eq(SessionTable.id, input.sessionID))
  if (input.projectID) conditions.push(eq(SessionTable.project_id, input.projectID))
  if (input.directory) {
    const dir = normalizeDir(input.directory)
    const base = dir === "/" ? "" : dir
    // '0' (0x30) immediately follows '/' (0x2F) in SQLite's default BINARY collation, matching the
    // exact `${base}/` prefix without LIKE's wildcard escaping, ASCII case folding, or 50-byte limit
    // on Durable Objects (and keeping the predicate usable by an index on directory). Use raw sql
    // bindings so directoryColumn.toDriver does not reject synthetic bounds like "0" or "C:0".
    conditions.push(
      sql`(${SessionTable.directory} = ${dir} OR (${SessionTable.directory} >= ${`${base}/`} AND ${SessionTable.directory} < ${`${base}0`}))`,
    )
  }
  if (!input.subagents) conditions.push(isNull(SessionTable.parent_id))
  return conditions
}

function normalizeDir(directory: string) {
  const slashed = directory.trim().replaceAll("\\", "/").replace(/\/+$/, "")
  return slashed || "/"
}

/**
 * Builds an FTS5 MATCH expression from plain words, `"quoted phrases"` (including unclosed quotes), and trailing
 * `prefix*` terms joined with `AND`. Every term is double-quoted so punctuation and uppercase `AND`/`OR`/`NOT`/`NEAR`
 * are matched as ordinary text instead of FTS5 operators.
 */
function matchQuery(folded: string) {
  return Array.from(folded.matchAll(/"([^"]*)"?(\**)|([^\s"]+)/g))
    .flatMap((match) => {
      const quoted = match[1]
      if (quoted !== undefined) {
        const inner = quoted.trim()
        if (!/[\p{L}\p{N}]/u.test(inner)) return []
        const prefix = Boolean(match[2]) && /[\p{L}\p{N}]$/u.test(inner)
        return [prefix ? `"${inner}"*` : `"${inner}"`]
      }
      const raw = match[3] ?? ""
      const base = raw.replace(/\*+$/g, "").replaceAll("*", " ").trim()
      if (!/[\p{L}\p{N}]/u.test(base)) return []
      // Only attach `*` after a letter or digit so terms like `foo-*` do not end on an empty prefix token.
      const prefix = raw.endsWith("*") && /[\p{L}\p{N}]$/u.test(base)
      return [prefix ? `"${base}"*` : `"${base}"`]
    })
}

/**
 * The rows that match every phrase in the tables of some classes, each phrase in any of them, and their scores: the sum
 * of what each table gives a row for the phrases it holds. A table of another class has no part in either.
 */
function scoredAcross(tables: ReadonlyArray<string>, phrases: ReadonlyArray<string>) {
  const union = (each: (table: SQL) => SQL) => sql.join(tables.map((name) => each(sql.raw(name))), sql` UNION ALL `)
  return sql`matched AS MATERIALIZED (${sql.join(
    phrases.map(
      (phrase) =>
        sql`SELECT id FROM (${union((table) => sql`SELECT rowid AS id FROM ${table} WHERE ${table} MATCH ${phrase}`)})`,
    ),
    sql` INTERSECT `,
  )}), scores AS MATERIALIZED (${union(
      (table) => sql`SELECT rowid AS id, bm25(${table}, 3.0, 2.0, 1.5, 1.0) AS score FROM ${table}
        WHERE ${table} MATCH ${phrases.join(" OR ")} AND +rowid IN (SELECT id FROM matched)`,
  )}), scored AS (SELECT id AS rowid, sum(score) AS score FROM scores GROUP BY id)`
}

/**
 * Normalizes `text` the same way FTS5 + `Folds` index it while keeping a map back to original character offsets,
 * so the returned excerpt centers on accented or stemmed matches while preserving the original spelling.
 */
function parseSnippetTerms(query: string) {
  return Array.from(
    new Set(
      normalizeText(query)
        .split(/[^\p{L}\p{N}]+/u)
        .filter((term) => term.length > 0 && term !== "and" && term !== "or" && term !== "not"),
    ),
  ).toSorted((a, b) => b.length - a.length)
}

function makeSnippet(text: string, terms: ReadonlyArray<string>) {
  const { normalized, offsets } = normalizeWithOffsets(text)
  const exact = terms.map((term) => normalized.indexOf(term)).find((at) => at >= 0)
  const stemmed =
    exact !== undefined ? exact : terms.map((term) => normalized.indexOf(stemPrefix(term))).find((at) => at >= 0)
  const origin = stemmed !== undefined ? (offsets[stemmed] ?? 0) : 0
  const { start, end } = tokenBounds(text, Math.max(0, origin - SNIPPET_CONTEXT), Math.min(text.length, origin + SNIPPET_CONTEXT))
  const body = text.slice(start, end).replace(/\s+/g, " ").trim()
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`
}

/**
 * Narrows `[start, end)` to whole whitespace-separated tokens, so a cut never keeps part of one: a secret cut in
 * half no longer looks like one to the mask a reader applies.
 */
function tokenBounds(text: string, start: number, end: number) {
  const inside = (at: number) => at > 0 && at < text.length && /\S/.test(text[at - 1]!) && /\S/.test(text[at]!)
  let from = start
  if (inside(from)) while (from < end && /\S/.test(text[from]!)) from++
  let to = end
  if (inside(to)) while (to > from && /\S/.test(text[to - 1]!)) to--
  return { start: from, end: Math.max(from, to) }
}

/** Strips common English inflection suffixes (including doubled consonants like `running` -> `run`) for snippet centering. */
function stemPrefix(term: string) {
  const stripped = term.replace(/(?:ies|ing|ed|es|s|ly|er|est|tion|ment|ness)$/, (suffix) =>
    term.length - suffix.length >= 3 ? "" : suffix,
  )
  const base = stripped.length >= 4 ? stripped.replace(/([bcdfghjklmnpqrstvwxyz])\1$/, "$1") : stripped
  return base.slice(0, Math.max(3, base.length))
}

function normalizeText(value: string) {
  return SessionSearchIndex.foldText(value)
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
}

function normalizeWithOffsets(value: string) {
  let normalized = ""
  const offsets: number[] = []
  let offset = 0
  let runStart = 0

  const flushAscii = (end: number) => {
    if (end > runStart) normalized += value.slice(runStart, end).toLowerCase()
  }

  while (offset < value.length) {
    const code = value.charCodeAt(offset)
    if (code < 128) {
      // Unicode \p{Diacritic} strips ASCII '^' (94) and '`' (96).
      if (code === 94 || code === 96) {
        flushAscii(offset)
        offset += 1
        runStart = offset
        continue
      }
      offsets.push(offset)
      offset += 1
      continue
    }
    flushAscii(offset)
    const isSurrogatePair =
      code >= 0xd800 &&
      code <= 0xdbff &&
      offset + 1 < value.length &&
      value.charCodeAt(offset + 1) >= 0xdc00 &&
      value.charCodeAt(offset + 1) <= 0xdfff
    const step = isSurrogatePair ? 2 : 1
    const piece = normalizeText(value.slice(offset, offset + step))
    normalized += piece
    for (let j = 0; j < piece.length; j++) offsets.push(offset)
    offset += step
    runStart = offset
  }
  flushAscii(offset)
  return { normalized, offsets }
}

function nonEmpty(text: string | undefined) {
  return text ? text : undefined
}

function cap(text: string | undefined, max: number) {
  if (!text) return undefined
  if (text.length <= max) return text
  const { end } = tokenBounds(text, 0, max)
  return `${text.slice(0, end).trimEnd()}… [${text.length - end} more chars]`
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}
