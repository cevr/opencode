export * as SessionSearchGate from "./search-gate.js"

import { sql } from "drizzle-orm"
import {
  Cause,
  Context,
  Effect,
  Exit,
  Fiber,
  Latch,
  Layer,
  Option,
  Queue,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { SessionSearchIndexing, SessionSearchPart } from "@opencode/plugin/search-index"
import type { Plugin } from "@opencode/schema/plugin"
import { SessionEvent } from "@opencode/schema/session-event"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionSearchGateSql } from "./search-gate-sql.js"
import { SessionSearchIndex } from "./search-index.js"

/**
 * Lets plugins decide what the session search index holds (the `experimental.search.index` session hook). With no such
 * hook the index is as {@link SessionSearchIndex} builds it: SQLite's triggers write it. A hook gates it: the index is
 * emptied and built again, and from then on a changed source only loses its entry and waits in a queue. {@link
 * Interface.drain} takes it from there, asks the hooks, and writes what they leave; nothing else writes text.
 *
 * - The hooks run with no transaction open. A decision is written only while its queue entry and the index's epoch are
 *   still the ones it was made for (`test/session-search-gate/SearchGate.tla` models this).
 * - The index remembers the rules it was built under. While one of them has no plugin here to answer for it, sources
 *   wait and a search says it is partial: a plugin that is missing may as well have failed to load, or be hidden by a
 *   broken config, as be removed. Only its own start without the hook makes the index forget it.
 * - Until a new rule has taken the index over, a search reads nothing from it.
 */

type DatabaseService = Database.Interface["db"]
type State = SessionSearchIndex.State
type Gate = SessionSearchGateSql.Gate

export const Hook = "experimental.search.index"

/** Longest one hook may take over one part. */
const HOOK_LIMIT = "5 seconds"
/** Longest a search waits for the sources queued before it. */
const SEARCH_LIMIT = "2 seconds"
/** Free pages overwritten in one transaction. */
const ERASE_PAGES = 4096
const ERASE_ATTEMPTS = 5
const ERASE_RETRY = "1 second"

interface Rule {
  readonly version: string
}
interface Registered extends Rule {
  readonly plugin: string
  readonly callback: (event: SessionSearchIndexing) => Effect.Effect<unknown, unknown>
}

export interface Interface {
  readonly register: (input: {
    readonly plugin: string
    readonly callback: (event: SessionSearchIndexing) => Effect.Effect<unknown, unknown>
    readonly version?: string
  }) => Effect.Effect<{ readonly dispose: Effect.Effect<void> }, never, Scope.Scope>
  /**
   * Announces a location whose plugins are starting: the build of a new index waits for it, so it does not begin
   * without a hook that is on its way. The returned function says they settled, and how.
   */
  readonly activating: Effect.Effect<(plugins: ReadonlyArray<Plugin.Info>) => Effect.Effect<void>, never, Scope.Scope>
  /** Waits until no announced location is still starting. */
  readonly activated: Effect.Effect<void>
  /** {@link SessionSearchIndex.ensure} under the registered rules. */
  readonly ensure: ReturnType<typeof SessionSearchIndex.ensure>
  /** Overwrites what the index held before its rules last changed. Does nothing once that is done. */
  readonly erase: Effect.Effect<void>
  /** Decides and indexes the queued sources. */
  readonly drain: Effect.Effect<void>
  /** Runs `index` again whenever the rules change over an existing index. */
  readonly follow: (index: Effect.Effect<void>) => Effect.Effect<void>
  /** Waits a moment for the sources already queued. */
  readonly caughtUp: Effect.Effect<void>
  /** Whether a search may read the index in this state. */
  readonly open: (state: { readonly version: number } | undefined) => boolean
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionSearchGate") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const scope = yield* Effect.scope
    const hooks = new Set<Registered>()
    /** The last rule each plugin registered. It outlives the registration, so a reload does not change the index. */
    const wanted = new Map<string, Rule>()
    const removed = new Set<string>()
    /** Goes up with `wanted` and `removed`; the index has their rules once `applied` has caught up. */
    let revision = 0
    let applied = 0
    /** Whether the index had rules when last looked at. Without them or a hook there is nothing to drain. */
    let gated = false
    const changes = yield* Queue.sliding<void>(1)
    const settled = yield* Latch.make(true)
    let starting = 0
    const draining = yield* Semaphore.make(1)
    const reported = new Set<string>()
    const once = (key: string, message: string, details: Record<string, unknown>) =>
      Effect.suspend(() => {
        if (reported.has(key)) return Effect.void
        reported.add(key)
        return Effect.logWarning(message, details)
      })

    const register: Interface["register"] = Effect.fn("SessionSearchGate.register")(function* (input) {
      const version = typeof input.version === "string" ? input.version : ""
      const hook: Registered = { plugin: input.plugin, version, callback: input.callback }
      hooks.add(hook)
      const dispose = Effect.sync(() => void hooks.delete(hook))
      yield* Effect.addFinalizer(() => dispose)
      removed.delete(input.plugin)
      if (wanted.get(input.plugin)?.version !== version) {
        wanted.set(input.plugin, { version })
        revision++
      }
      yield* Queue.offer(changes, undefined)
      return { dispose }
    })

    const activating: Interface["activating"] = Effect.gen(function* () {
      let waiting = true
      starting++
      settled.closeUnsafe()
      const release = Effect.sync(() => {
        if (!waiting) return
        waiting = false
        if (--starting === 0) settled.openUnsafe()
      })
      yield* Effect.addFinalizer(() => release)
      return (plugins) =>
        Effect.gen(function* () {
          const rules = gateOf(yield* SessionSearchIndex.state(db))?.rules ?? {}
          for (const { id, state } of plugins) {
            if (!id || !rules[id] || state.status !== "active") continue
            if ([...hooks].some((hook) => hook.plugin === id)) continue
            yield* Effect.logInfo("a plugin no longer decides what session search holds", { plugin: id })
            wanted.delete(id)
            removed.add(id)
            revision++
            yield* Queue.offer(changes, undefined)
          }
        }).pipe(
          Effect.catchCause((cause) => Effect.logWarning("failed to check session search rules", { cause })),
          Effect.andThen(release),
        )
    })

    const regate = (gate: Gate | undefined): Gate | undefined => {
      const rules: Record<string, Rule> = {}
      for (const [plugin, rule] of Object.entries(gate?.rules ?? {})) if (!removed.has(plugin)) rules[plugin] = rule
      for (const [plugin, rule] of wanted) if (rules[plugin]?.version !== rule.version) rules[plugin] = rule
      const names = Object.keys(rules)
      if (names.length === 0) return undefined
      const before = Object.keys(gate?.rules ?? {})
      if (gate && names.length === before.length && names.every((name) => gate.rules[name] === rules[name])) return gate
      return { rules, epoch: gate?.epoch ?? 0, erased: false }
    }

    const ensure: Interface["ensure"] = Effect.suspend(() => {
      const at = revision
      const run = SessionSearchIndex.ensure(db, regate).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (result.status !== "ready") return
            applied = Math.max(applied, at)
            gated = result.state.gate !== undefined
          }),
        ),
      )
      // Text leaves the database file with the pages it was on: SQLite zeroes the ones the dropped tables free.
      return applied === revision ? run : securely(db, run)
    })

    const erase = Effect.gen(function* () {
      const state = yield* SessionSearchIndex.state(db)
      const gate = gateOf(state)
      if (!gate || gate.erased) return
      yield* overwriteFreePages(db)
      for (let attempt = 1; !(yield* emptyLog(db)); attempt++) {
        // Another process is reading an older snapshot. The next start tries again.
        if (attempt === ERASE_ATTEMPTS) return
        yield* Effect.sleep(ERASE_RETRY)
      }
      yield* SessionSearchIndex.update(db, (state) =>
        state.gate?.epoch === gate.epoch ? { ...state, gate: { ...state.gate, erased: true } } : undefined,
      )
    })

    const run = Effect.fnUntraced(function* (hook: Registered, event: SessionSearchIndexing) {
      const { type } = event.part
      const exit = yield* Effect.suspend(() => hook.callback(event)).pipe(Effect.timeout(HOOK_LIMIT), Effect.exit)
      const problem = Exit.isFailure(exit)
        ? `it failed (${failureName(exit.cause)})`
        : exit.value !== undefined
          ? "it returned a value"
          : event.part.type !== type || Option.isNone(decodeEvent(event))
            ? "it left a wrong shape"
            : undefined
      if (problem === undefined) return !event.withhold
      // Its error's message may quote the text it was given.
      yield* once(`hook ${hook.plugin} ${hook.version}`, "a session search hook kept a part out of the index", {
        plugin: hook.plugin,
        problem,
        sessionID: event.sessionID,
        messageID: event.messageID,
      })
      return false
    })

    /** The one place that says what a text is indexed as. */
    const decide = Effect.fnUntraced(function* (
      rules: ReadonlyArray<Registered>,
      sessionID: string,
      messageID: string | undefined,
      stored: SessionSearchPart,
    ) {
      let part: SessionSearchPart = { ...stored }
      for (const hook of rules) {
        const event: SessionSearchIndexing = {
          sessionID: SessionSchema.ID.make(sessionID),
          ...(messageID === undefined ? {} : { messageID: SessionMessage.ID.make(messageID) }),
          part: { ...part },
          withhold: false,
        }
        if (!(yield* run(hook, event))) return undefined
        // A copy, so a hook that still holds the event cannot change what was checked.
        part = { ...event.part }
      }
      return part
    })

    const answer = Effect.fnUntraced(function* (
      rules: ReadonlyArray<Registered>,
      entry: { readonly id: number; readonly source: string },
    ) {
      const source = yield* read(db, entry.source)
      if (!source) return { id: entry.id }
      const parts: Array<SessionSearchPart> = []
      let same = true
      for (const stored of source.parts) {
        const part = yield* decide(rules, source.session, source.type === "title" ? undefined : entry.source, stored)
        if (part) parts.push(part)
        if (!part || JSON.stringify(part) !== JSON.stringify(stored)) same = false
      }
      return { id: entry.id, decision: { ...entry, session: source.session, ...stage(source.type, parts, same) } }
    })
    type Answer = Effect.Success<ReturnType<typeof answer>>

    const write = (epoch: number, answers: ReadonlyArray<Answer>) =>
      SessionSearchIndex.immediate(
        db,
        Effect.gen(function* () {
          const state = yield* SessionSearchIndex.state(db)
          if (gateOf(state)?.epoch !== epoch || !SessionSearchIndex.current(state)) return
          const ids = SessionSearchGateSql.list(answers.map((item) => item.id))
          const queue = sql.raw(SessionSearchGateSql.Queue)
          const waiting = new Set(
            (yield* db.all<{ id: number }>(sql`SELECT id FROM ${queue} WHERE id IN (${ids})`)).map((row) => row.id),
          )
          const decisions = answers.flatMap((item) => (item.decision && waiting.has(item.id) ? [item.decision] : []))
          yield* SessionSearchGateSql.staged(
            db,
            decisions,
            SessionSearchIndex.reindexBatch(
              db,
              state.layout,
              decisions.map((item) => ({ id: item.source, session: item.session })),
            ),
          )
          yield* db.run(sql`DELETE FROM ${queue} WHERE id IN (${ids})`)
        }),
      )

    const drain = draining
      .withPermits(1)(
        Effect.gen(function* () {
          if (hooks.size === 0 && !gated) return
          while (true) {
            const state = yield* SessionSearchIndex.state(db)
            const gate = gateOf(state)
            if (!gate) return
            const rules = new Array<Registered>()
            for (const [plugin, rule] of Object.entries(gate.rules)) {
              const hook = [...hooks].findLast((item) => item.plugin === plugin && item.version === rule.version)
              if (hook) rules.push(hook)
            }
            if (rules.length < Object.keys(gate.rules).length)
              return yield* once("missing", "session search waits for a plugin that decides what it holds", {
                plugins: Object.keys(gate.rules).filter((plugin) => !rules.some((hook) => hook.plugin === plugin)),
              })
            const entries = yield* db
              .all<{
                id: number
                source: string
              }>(
                sql`SELECT id, source_id AS source FROM ${sql.raw(SessionSearchGateSql.Queue)} ORDER BY id LIMIT ${SessionSearchIndex.ChunkLimit}`,
              )
              .pipe(Effect.orDie)
            if (entries.length === 0) return
            const answers = yield* Effect.forEach(entries, (entry) => answer(rules, entry))
            const exit = yield* write(gate.epoch, answers).pipe(Effect.exit)
            if (Exit.isFailure(exit)) {
              if (Cause.hasInterrupts(exit.cause) || SessionSearchIndex.isBusy(exit.cause)) return yield* exit
              // One source the index refuses only skips itself.
              for (const item of answers)
                yield* write(gate.epoch, [item]).pipe(
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterrupts(cause) && !SessionSearchIndex.isBusy(cause),
                    () =>
                      Effect.logWarning("session search skipped a source it could not index", {
                        queueID: item.id,
                      }).pipe(Effect.andThen(write(gate.epoch, [{ id: item.id }]))),
                  ),
                )
            }
            yield* Effect.yieldNow
          }
        }),
      )
      .pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) =>
            SessionSearchIndex.isBusy(cause)
              ? Effect.void
              : Effect.logWarning("session search could not index its queue", { cause }),
        ),
      )

    const follow: Interface["follow"] = Effect.fnUntraced(function* (index) {
      yield* Stream.fromQueue(changes).pipe(
        Stream.runForEach(() =>
          Effect.gen(function* () {
            // The first build starts on its own; it reads the rules then.
            if (!(yield* SessionSearchIndex.state(db))) return
            // At once, not behind a build that runs already: a search reads nothing until this is done.
            yield* ensure.pipe(Effect.catchCauseIf(SessionSearchIndex.isBusy, () => Effect.void))
            yield* Effect.forkIn(index, scope)
          }).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) => Effect.logError("session search could not take over its index", { cause }),
            ),
          ),
        ),
        Effect.forkIn(scope),
      )
      // Between searches too, so the first one after a long stretch of work finds little left to decide.
      yield* bus
        .subscribe([
          SessionEvent.Execution.Succeeded,
          SessionEvent.Execution.Failed,
          SessionEvent.Execution.Interrupted,
          SessionEvent.Shell.Ended,
        ])
        .pipe(
          Stream.runForEach(() => (hooks.size > 0 ? drain : Effect.void)),
          Effect.forkIn(scope, { startImmediately: true }),
        )
    })

    const open: Interface["open"] = (state) => {
      if (applied < revision) return false
      const rules = gateOf(state)?.rules
      return [...wanted.keys()].every((plugin) => rules?.[plugin] !== undefined)
    }

    const caughtUp = Effect.gen(function* () {
      if (hooks.size === 0) return
      if (applied === revision && !open(yield* SessionSearchIndex.state(db))) {
        // Another process started the index over without this one's rules.
        revision++
        yield* Queue.offer(changes, undefined)
      }
      yield* drain.pipe(
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.flatMap(Fiber.join),
        Effect.timeoutOption(SEARCH_LIMIT),
      )
    })

    return Service.of({
      register,
      activating,
      activated: settled.await,
      ensure,
      erase,
      drain,
      follow,
      caughtUp,
      open,
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Bus.node] })

const gateOf = (state: { readonly version: number } | undefined) =>
  SessionSearchIndex.current(state) ? state.gate : undefined

/** How many sources wait for a decision. */
export const waiting = Effect.fnUntraced(function* (db: DatabaseService, state: State) {
  if (!state.gate) return 0
  const row = yield* db
    .get<{ count: number }>(sql`SELECT count(*) AS count FROM ${sql.raw(SessionSearchGateSql.Queue)}`)
    .pipe(Effect.orDie)
  return row?.count ?? 0
})

/**
 * What to show of the sources whose text a plugin changed, in place of what they hold; nothing for one that still waits
 * for its decision.
 */
export const shown = Effect.fnUntraced(function* (
  db: DatabaseService,
  state: { readonly version: number } | undefined,
  sources: ReadonlyArray<string>,
) {
  if (!gateOf(state) || sources.length === 0) return new Map<string, string>()
  const ids = SessionSearchGateSql.list(sources)
  const rows = yield* db
    .all<{ source: string; text: string }>(
      sql`SELECT source_id AS source, text FROM ${sql.raw(SessionSearchGateSql.Decided)} WHERE source_id IN (${ids})
        UNION ALL SELECT source_id, '' FROM ${sql.raw(SessionSearchGateSql.Queue)} WHERE source_id IN (${ids})`,
    )
    .pipe(Effect.orDie)
  return new Map(rows.map((row) => [row.source, row.text]))
})

const decodeEvent = Schema.decodeUnknownOption(
  Schema.Struct({
    withhold: Schema.Boolean,
    part: Schema.Union([
      Schema.Struct({ type: Schema.Literals(["title", "user", "text", "summary"]), text: Schema.String }),
      Schema.Struct({ type: Schema.Literal("tool"), name: Schema.String, input: Schema.String, output: Schema.String }),
      Schema.Struct({ type: Schema.Literal("shell"), input: Schema.String, output: Schema.String }),
    ]),
  }),
)

const failureName = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.name : typeof error
}

type Kind = "title" | "user" | "assistant" | "compaction" | "shell"
interface Source {
  readonly session: string
  readonly type: Kind
  readonly parts: ReadonlyArray<SessionSearchPart>
}

/** A stored source's texts, the ones the index's view reads, whole. Undefined when the source is gone. */
const read = Effect.fnUntraced(function* (db: DatabaseService, source: string): Effect.fn.Return<Source | undefined> {
  const session = yield* db
    .get<{ title: string | null }>(sql`SELECT title FROM session_v2 WHERE id = ${source}`)
    .pipe(Effect.orDie)
  if (session) return { session: source, type: "title", parts: [{ type: "title", text: session.title ?? "" }] }
  const row = yield* db
    .get<{
      session: string
      type: string
      data: string
    }>(sql`SELECT session_id AS session, type, data FROM session_message WHERE id = ${source}`)
    .pipe(Effect.orDie)
  if (!row) return undefined
  const data = record(parse(row.data))
  const parts = (): SessionSearchPart[] => {
    if (row.type === "user") return [{ type: "user", text: string(data.text) }]
    if (row.type === "compaction")
      return data.status === "completed" ? [{ type: "summary", text: string(data.summary) }] : []
    if (row.type === "shell")
      return [{ type: "shell", input: string(data.command), output: string(record(data.output).output) }]
    return []
  }
  if (row.type !== "assistant") return { session: row.session, type: row.type as Kind, parts: parts() }
  if (record(data.time).completed == null) return { session: row.session, type: "assistant", parts: [] }
  const stored = yield* db
    .all<{
      type: string
      data: string
    }>(
      sql`SELECT type, data FROM session_part WHERE message_id = ${source} AND type IN ('text', 'tool') ORDER BY ordinal`,
    )
    .pipe(Effect.orDie)
  const inline = Array.isArray(data.content) ? data.content.map(record) : []
  return {
    session: row.session,
    type: "assistant",
    parts: [
      ...stored.flatMap((item) => contentPart(item.type, record(parse(item.data)))),
      ...inline.flatMap((item) => contentPart(item.type, item)),
    ],
  }
})

const contentPart = (type: unknown, data: Record<string, unknown>): SessionSearchPart[] => {
  if (type === "text") return [{ type, text: string(data.text) }]
  if (type !== "tool") return []
  const state = record(data.state)
  const content =
    (state.status === "completed" || state.status === "error") && Array.isArray(state.content) ? state.content : []
  const output = [
    record(state.error).message,
    ...content.map(record).flatMap((item) => (item.type === "text" ? [item.text] : [])),
  ].filter((item) => typeof item === "string")
  return [{ type, name: string(data.name), input: string(state.input), output: output.join("\n") }]
}

/** The rows the view reads decided texts from, and all of them as one text when a plugin changed any. */
const stage = (
  type: Kind,
  parts: ReadonlyArray<SessionSearchPart>,
  same: boolean,
): Pick<SessionSearchGateSql.Decision, "title" | "message" | "parts" | "text"> => {
  const text = same ? {} : { text: quoted(parts) }
  const [part] = parts
  if (type === "title") return { parts: [], ...text, ...(part?.type === "title" ? { title: part.text } : {}) }
  if (type === "assistant")
    return {
      ...text,
      message: { type, data: { time: { completed: 1 } } },
      parts: parts.flatMap((item): Array<{ readonly type: string; readonly data: unknown }> => {
        if (item.type === "text") return [{ type: item.type, data: { type: item.type, text: item.text } }]
        if (item.type !== "tool") return []
        const content = [{ type: "text", text: item.output }]
        return [
          {
            type: item.type,
            data: { type: item.type, name: item.name, state: { status: "completed", input: item.input, content } },
          },
        ]
      }),
    }
  const data =
    part?.type === "user"
      ? { text: part.text }
      : part?.type === "summary"
        ? { status: "completed", summary: part.text }
        : part?.type === "shell"
          ? { command: part.input, output: { output: part.output } }
          : undefined
  return { parts: [], ...text, ...(data ? { message: { type, data } } : {}) }
}

/** The JavaScript side of the index's view, which a snippet is cut from. */
const quoted = (parts: ReadonlyArray<SessionSearchPart>) => {
  const { MaxText, ToolInput, ToolOutput, readableHead } = SessionSearchIndex
  return parts
    .map((part) => {
      if (part.type === "tool")
        return [part.name, readableHead(part.input, ToolInput) ?? "", readableHead(part.output, ToolOutput) ?? ""].join(
          "\n",
        )
      if (part.type === "shell")
        return [part.input.slice(0, ToolInput), readableHead(part.output, ToolOutput) ?? ""].join("\n")
      return part.text.slice(0, MaxText)
    })
    .filter((text) => text.trim() !== "")
    .join("\n\n")
    .slice(0, MaxText)
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
/** As SQLite's json_extract gives it: a string as it is, nothing for null, else its JSON. */
const string = (value: unknown) => (typeof value === "string" ? value : value == null ? "" : JSON.stringify(value))

/** Runs `effect` with SQLite overwriting whatever it deletes or frees. */
const securely = <A, E>(db: DatabaseService, effect: Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    db.get<{ secure_delete: number }>("PRAGMA secure_delete").pipe(
      Effect.tap(() => db.run("PRAGMA secure_delete = ON")),
      Effect.orDie,
    ),
    () => effect,
    (before) =>
      db
        .run(
          `PRAGMA secure_delete = ${before?.secure_delete === 2 ? "FAST" : before?.secure_delete === 1 ? "ON" : "OFF"}`,
        )
        .pipe(Effect.orDie),
  )

/**
 * Overwrites the pages already free, where an index edited or rebuilt earlier may have left text, by giving them to a
 * table of zeros and dropping it. Unlike VACUUM this copies nothing and locks the database only for a chunk at a time.
 */
const overwriteFreePages = Effect.fnUntraced(function* (db: DatabaseService) {
  const pragma = (name: "freelist_count" | "page_size") =>
    db.get<Record<string, number>>(`PRAGMA ${name}`).pipe(
      Effect.orDie,
      Effect.map((row) => row?.[name] ?? 0),
    )
  const size = yield* pragma("page_size")
  yield* db.run("CREATE TABLE IF NOT EXISTS session_search_zero (id INTEGER PRIMARY KEY, zero BLOB)").pipe(Effect.orDie)
  for (let left = yield* pragma("freelist_count"); left > 0; left -= ERASE_PAGES) {
    const pages = Math.min(yield* pragma("freelist_count"), ERASE_PAGES)
    if (pages === 0) break
    yield* db.run(`INSERT INTO session_search_zero (zero) VALUES (zeroblob(${pages * size}))`).pipe(Effect.orDie)
    yield* Effect.yieldNow
  }
  yield* db.run("DROP TABLE session_search_zero").pipe(Effect.orDie)
})

/** Moves the write-ahead log into the database and empties it. False while another process still reads from it. */
const emptyLog = Effect.fnUntraced(function* (db: DatabaseService) {
  const checkpoint = (mode: "PASSIVE" | "TRUNCATE") =>
    db.get<{ busy: number; log: number; checkpointed: number }>(`PRAGMA wal_checkpoint(${mode})`).pipe(Effect.orDie)
  // PASSIVE never waits; TRUNCATE would, for busy_timeout and on this thread, so it only follows one that finished.
  const row = yield* checkpoint("PASSIVE")
  if (!row || row.busy !== 0 || row.log !== row.checkpointed) return false
  return (yield* checkpoint("TRUNCATE"))?.busy === 0
})
