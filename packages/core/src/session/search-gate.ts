export * as SessionSearchGate from "./search-gate.js"

import { sql } from "drizzle-orm"
import { Cause, Context, Effect, Exit, Fiber, Latch, Layer, Queue, Scope, Semaphore, Stream } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type {
  SessionSearchDecided,
  SessionSearchIndexing,
  SessionSearchOptions,
  SessionSearchPart,
} from "@opencode/plugin/search-index"
import type { Plugin } from "@opencode/schema/plugin"
import { SessionEvent } from "@opencode/schema/session-event"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionSearchGateSql } from "./search-gate-sql.js"
import { SessionSearchGateText } from "./search-gate-text.js"
import { SessionSearchIndex } from "./search-index.js"

/**
 * Lets plugins decide what the session search index holds (the `experimental.search.index` session hook). With no such
 * hook the index is as {@link SessionSearchIndex} builds it: SQLite's triggers write it. A hook gates it: the index is
 * emptied and built again, and from then on a changed source only loses its entry and waits in a queue. {@link
 * Interface.drain} takes it from there, asks the hooks, and writes what they leave; nothing else writes text.
 *
 * - A hook gets many texts in one call, and may give each, or pieces of it, a class. A search that names classes reads the
 *   tables of those alone (see {@link SessionSearchGateSql}).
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

/** Longest one hook may take over one call. */
const HOOK_LIMIT = "5 seconds"
/** Longest a search waits for the sources queued before it. */
const SEARCH_LIMIT = "2 seconds"
/** Free pages overwritten in one transaction. */
const ERASE_PAGES = 4096
const ERASE_ATTEMPTS = 5
const ERASE_RETRY = "1 second"

type Callback = (event: SessionSearchIndexing) => Effect.Effect<unknown, unknown>
type Rule = SessionSearchGateSql.Rule
interface Registered extends Rule {
  readonly plugin: string
  readonly callback: Callback
}
const sameRule = (left: Rule | undefined, right: Rule) =>
  left?.version === right.version &&
  left.classes.length === right.classes.length &&
  left.classes.every((name, index) => name === right.classes[index])

/** Text of one part in one class, a field each. */
interface Share {
  readonly part: number
  readonly class: string
  readonly texts: ReadonlyArray<string>
}

export interface Interface {
  readonly register: (input: {
    readonly plugin: string
    readonly callback: Callback
    readonly options?: SessionSearchOptions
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
  readonly open: (state: StoredState) => boolean
  /** What a search's answer says of the rules behind it; nothing while no plugin decides. */
  readonly decided: (state: StoredState) => SessionSearchDecided
}
type StoredState = { readonly version: number } | undefined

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
      // Plain JavaScript may pass anything.
      const { version, classes }: { version?: unknown; classes?: unknown } = input.options ?? {}
      const rule: Rule = {
        version: typeof version === "string" ? version : "",
        classes: Array.isArray(classes) ? classes.filter((name) => typeof name === "string" && name !== "") : [],
      }
      const hook: Registered = { ...rule, plugin: input.plugin, callback: input.callback }
      hooks.add(hook)
      const dispose = Effect.sync(() => void hooks.delete(hook))
      yield* Effect.addFinalizer(() => dispose)
      removed.delete(input.plugin)
      if (!sameRule(wanted.get(input.plugin), rule)) {
        wanted.set(input.plugin, rule)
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
      for (const [plugin, rule] of wanted) if (!sameRule(rules[plugin], rule)) rules[plugin] = rule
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

    /** Asks one hook about shares of sources. A share it fails on, or leaves in a wrong shape, is kept out. */
    const ask = Effect.fnUntraced(function* (
      hook: Registered,
      sources: ReadonlyArray<SessionSearchGateText.Source>,
      shares: ReadonlyArray<Share & { readonly source: number }>,
      allowed: ReadonlySet<string>,
    ): Effect.fn.Return<ReadonlyArray<ReadonlyArray<Share & { readonly source: number }>>> {
      const parts = shares.map((share) => toPart(sources[share.source], share))
      const exit = yield* Effect.suspend(() => hook.callback({ parts: [...parts] })).pipe(
        Effect.timeout(HOOK_LIMIT),
        Effect.exit,
      )
      const failed = Exit.isFailure(exit)
        ? `it failed (${failureName(exit.cause)})`
        : exit.value !== undefined
          ? "it returned a value"
          : undefined
      // Only the parts it fails on alone are kept out.
      if (failed !== undefined && shares.length > 1)
        return yield* Effect.forEach(shares, (share) =>
          ask(hook, sources, [share], allowed).pipe(Effect.map(([left]) => left ?? [])),
        )
      const out: Array<ReadonlyArray<Share & { readonly source: number }>> = []
      for (const [index, share] of shares.entries()) {
        const part = parts[index]!
        const left = failed ?? answered(part, share, allowed)
        if (typeof left !== "string") {
          out.push(left.map((item) => ({ ...item, source: share.source })))
          continue
        }
        out.push([])
        // Its error's message may quote the text it was given.
        yield* once(`hook ${hook.plugin} ${hook.version}`, "a session search hook kept a part out of the index", {
          plugin: hook.plugin,
          problem: left,
          sessionID: part.sessionID,
          messageID: part.messageID,
        })
      }
      return out
    })

    /** The one place that says what the sources' texts are indexed as: the hooks in turn, all sources in one call each. */
    const decide = Effect.fnUntraced(function* (
      rules: ReadonlyArray<Registered>,
      sources: ReadonlyArray<SessionSearchGateText.Source>,
    ) {
      const classes = SessionSearchGateSql.classes({
        rules: Object.fromEntries(rules.map((rule) => [rule.plugin, rule])),
      })
      const allowed = new Set(classes)
      let shares = sources.flatMap((source, index) =>
        source.parts.map((part, at) => ({ source: index, part: at, class: "", texts: part.texts })),
      )
      for (const hook of rules) if (shares.length > 0) shares = (yield* ask(hook, sources, shares, allowed)).flat()
      const bySource = Map.groupBy(shares, (share) => share.source)
      return sources.map((source, index) => {
        const mine = bySource.get(index) ?? []
        const pieces = source.parts.flatMap((part, at) => {
          const ofPart = mine.filter((share) => share.part === at)
          return part.texts.flatMap((_, field) =>
            ofPart.map((share) => ({
              part: at,
              field,
              class: classes.indexOf(share.class),
              text: share.texts[field] ?? "",
            })),
          )
        })
        return { source, pieces }
      })
    })

    const entry = (
      id: number,
      { source, pieces }: Effect.Success<ReturnType<typeof decide>>[number],
    ): SessionSearchGateSql.Entry => {
      const cut = SessionSearchGateText.cut(source.parts, pieces)
      const texts = new Map(
        Array.from(Map.groupBy(cut, (piece) => piece.class)).map(([position, items]) => {
          const text = SessionSearchGateText.join(items)
          return [position, /[^\0-\x7f]/.test(text) ? SessionSearchIndex.foldText(text) : text] as const
        }),
      )
      const kept = pieces.filter((piece) => piece.text !== "")
      const same =
        kept.length === source.parts.flatMap((part) => part.texts.filter((text) => text !== "")).length &&
        kept.every((piece) => piece.class === 0 && source.parts[piece.part]?.texts[piece.field] === piece.text)
      return {
        id,
        source: source.id,
        session: source.session,
        column: source.column,
        texts,
        ...(same ? {} : { pieces: SessionSearchGateText.encode(source.parts, cut) }),
      }
    }
    interface Answer {
      readonly id: number
      /** Absent when the source is gone. */
      readonly entry?: SessionSearchGateSql.Entry
    }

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
          yield* SessionSearchGateSql.insert(
            db,
            state.layout,
            answers.flatMap((item) => (item.entry && waiting.has(item.id) ? [item.entry] : [])),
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
              const hook = [...hooks].findLast((item) => item.plugin === plugin && sameRule(item, rule))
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
            const sources = yield* SessionSearchGateText.read(
              db,
              entries.map((item) => item.source),
            )
            const decided = new Map(
              (yield* decide(rules, Array.from(sources.values()))).map((item) => [item.source.id, item]),
            )
            const answers = entries.map(({ id, source }): Answer => {
              const decision = decided.get(source)
              return decision ? { id, entry: entry(id, decision) } : { id }
            })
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

    const decided: Interface["decided"] = (state) => {
      const gate = gateOf(state)
      if (!gate && wanted.size === 0) return {}
      return {
        decided: {
          rules: Object.fromEntries(Object.entries(gate?.rules ?? {}).map(([plugin, rule]) => [plugin, rule.version])),
          pending: !open(state) || !SessionSearchIndex.current(state) || state.status !== "done",
        },
      }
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
      decided,
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Bus.node] })

const gateOf = (state: StoredState) => (SessionSearchIndex.current(state) ? state.gate : undefined)

/** How many sources wait for a decision. */
export const waiting = Effect.fnUntraced(function* (db: DatabaseService, state: State) {
  if (!state.gate) return 0
  const row = yield* db
    .get<{ count: number }>(sql`SELECT count(*) AS count FROM ${sql.raw(SessionSearchGateSql.Queue)}`)
    .pipe(Effect.orDie)
  return row?.count ?? 0
})

/**
 * What to show of a source in place of what it holds: the text a search finds it by, given the classes that count for its session, undefined for all
 * of it as stored, and "" for one that still waits for its decision or has nothing for this caller.
 */
export const shown = Effect.fnUntraced(function* (
  db: DatabaseService,
  state: StoredState,
  sources: ReadonlyArray<string>,
  counted: (session: string) => ReadonlyArray<string> | undefined,
) {
  const gate = gateOf(state)
  const texts = new Map<string, string>()
  if (gate && sources.length > 0) {
    const ids = SessionSearchGateSql.list(sources)
    const rows = yield* db
      .all<{ source: string; pieces: string | null }>(
        sql`SELECT source_id AS source, pieces FROM ${sql.raw(SessionSearchGateSql.Decided)} WHERE source_id IN (${ids})
          UNION ALL SELECT source_id, NULL FROM ${sql.raw(SessionSearchGateSql.Queue)} WHERE source_id IN (${ids})`,
      )
      .pipe(Effect.orDie)
    const stored = yield* SessionSearchGateText.read(
      db,
      rows.map((row) => row.source),
    )
    const classes = SessionSearchGateSql.classes(gate)
    for (const row of rows) {
      const named = counted(stored.get(row.source)?.session ?? "")
      const pieces =
        row.pieces === null ? [] : SessionSearchGateText.decode(stored.get(row.source)?.parts ?? [], row.pieces)
      const visible = named
        ? pieces.filter((piece) => piece.class > 0 && named.includes(classes[piece.class] ?? ""))
        : pieces
      texts.set(row.source, SessionSearchGateText.join(visible))
    }
  }
  return (source: string) => texts.get(source) ?? (counted("") ? "" : undefined)
})

/** A share as a hook gets it, `index` holding the same. */
const toPart = (source: SessionSearchGateText.Source | undefined, share: Share): SessionSearchPart => {
  const type = source?.parts[share.part]?.type ?? "text"
  const texts = () =>
    Object.fromEntries(SessionSearchGateText.Fields[type].map((name, at) => [name, share.texts[at] ?? ""]))
  // The fields are those of the type, which the compiler cannot follow through the lookup.
  return {
    sessionID: SessionSchema.ID.make(source?.session ?? ""),
    ...(!source || source.id === source.session ? {} : { messageID: SessionMessage.ID.make(source.id) }),
    ...(share.class === "" ? {} : { class: share.class }),
    type,
    ...texts(),
    index: texts(),
    withhold: false,
  } as unknown as SessionSearchPart
}

/** What a hook left of a share, by class, or what is wrong with it. Reads each value once, as a hook may still hold it. */
const answered = (
  part: SessionSearchPart,
  share: Share,
  allowed: ReadonlySet<string>,
): string | ReadonlyArray<Share> => {
  const { withhold, index }: { withhold: unknown; index: unknown } = part
  if (typeof withhold !== "boolean" || typeof index !== "object" || index === null) return "it left a wrong shape"
  if (withhold) return []
  const texts = new Map<string, Array<Array<string>>>()
  const names = SessionSearchGateText.Fields[part.type]
  const add = (name: string, field: number, text: string) => {
    const fields = texts.get(name) ?? names.map(() => [])
    texts.set(name, fields)
    fields[field]!.push(text)
  }
  for (const [field, name] of names.entries()) {
    const value: unknown = (index as Record<string, unknown>)[name]
    if (typeof value === "string") {
      if (value !== "") add(share.class, field, value)
      continue
    }
    if (!Array.isArray(value)) return "it left a wrong shape"
    for (const piece of value as ReadonlyArray<unknown>) {
      if (typeof piece !== "object" || piece === null) return "it left a wrong shape"
      const { text, class: given = share.class } = piece as { readonly text?: unknown; readonly class?: unknown }
      if (typeof text !== "string" || typeof given !== "string") return "it left a wrong shape"
      if (!allowed.has(given)) return "it named a class it was not registered with"
      if (text !== "") add(given, field, text)
    }
  }
  return Array.from(texts, ([name, fields]) => ({
    part: share.part,
    class: name,
    texts: fields.map((pieces) => pieces.join("\n")),
  }))
}

const failureName = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.name : typeof error
}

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
