import { describe, expect, spyOn } from "bun:test"
import path from "path"
import { Effect, Exit } from "effect"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { KV } from "@opencode/core/kv"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Project } from "@opencode/schema/project"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath, RelativePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdirScoped } from "./fixture/tmpdir"
import { kvGet, kvScan, message, messages, sessionGet, sessionList } from "./fixture/unprepared-reads"
import { testEffect } from "./lib/effect"

type DB = Database.Interface["db"]

const nodes = LayerNode.group([Database.node, KV.node, SessionStore.node])
const it = testEffect(LayerNode.compile(nodes))
const projects = ["one", "two"].map((id) => Project.ID.make(id))
const sessionID = (index: number) => Session.ID.make(`ses_${String(index).padStart(3, "0")}`)
const messageID = (session: number, seq: number) => SessionMessage.ID.make(`msg_${session}_${seq}`)
const model = { providerID: Provider.ID.make("anthropic"), id: Model.ID.make("claude") }

// Seeded so a failure replays.
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const addProjects = (db: DB) =>
  Effect.forEach(projects, (id) =>
    db
      .insert(ProjectTable)
      .values({ id, worktree: AbsolutePath.make(`/${id}`), sandboxes: [] })
      .run(),
  )

const addSession = (db: DB, index: number, values: Partial<typeof SessionTable.$inferInsert> = {}) =>
  db
    .insert(SessionTable)
    .values({
      id: sessionID(index),
      project_id: projects[0]!,
      slug: "s",
      directory: "/one",
      version: "test",
      time_created: index,
      time_updated: index,
      ...values,
    })
    .run()

const addUser = (db: DB, session: number, seq: number, text: string) =>
  db
    .insert(SessionMessageTable)
    .values({
      id: messageID(session, seq),
      session_id: sessionID(session),
      seq,
      type: "user",
      time_created: seq,
      time_updated: seq,
      data: { text, time: { created: seq } },
    })
    .run()

const addAssistant = Effect.fnUntraced(function* (
  db: DB,
  session: number,
  seq: number,
  inline: ReadonlyArray<string>,
  parts: ReadonlyArray<string>,
) {
  yield* db
    .insert(SessionMessageTable)
    .values({
      id: messageID(session, seq),
      session_id: sessionID(session),
      seq,
      type: "assistant",
      time_created: seq,
      time_updated: seq,
      data: {
        agent: Agent.ID.make("build"),
        model,
        content: inline.map((text) => ({ type: "text" as const, text })),
        time: { created: seq },
      },
    })
    .run()
  for (const [ordinal, text] of parts.entries())
    yield* db
      .insert(SessionPartTable)
      .values({
        message_id: messageID(session, seq),
        session_id: sessionID(session),
        ordinal,
        type: "text",
        time_created: seq,
        time_updated: seq,
        data: { type: "text", text },
      })
      .run()
})

/** Queries built while `body` runs: every one, prepared or not, passes the session's `prepareQuery`. */
const prepares = Effect.fnUntraced(function* <A, E, R>(db: DB, body: Effect.Effect<A, E, R>) {
  const session = (db as unknown as { session: { prepareQuery: (...args: Array<never>) => unknown } }).session
  const spy = spyOn(session, "prepareQuery")
  return yield* body.pipe(
    Effect.map(() => spy.mock.calls.length),
    Effect.ensuring(Effect.sync(() => spy.mockRestore())),
  )
})

/** Every statement `body` sends to the client, with the values it binds. */
const statements = Effect.fnUntraced(function* <A, E, R>(db: DB, body: Effect.Effect<A, E, R>) {
  const sent: Array<readonly [string, ReadonlyArray<unknown>]> = []
  const original = db.$client.unsafe
  const spy = spyOn(db.$client, "unsafe").mockImplementation(((text: string, params?: ReadonlyArray<unknown>) => {
    sent.push([text, params ?? []])
    return original(text, params)
  }) as typeof original)
  const result = yield* body.pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())))
  return { result, sent }
})

/** JSON texts holding `marker` parsed while `body` runs. */
const decodes = Effect.fnUntraced(function* <A, E, R>(marker: string, body: Effect.Effect<A, E, R>) {
  const parsed: Array<string> = []
  const original = JSON.parse
  const spy = spyOn(JSON, "parse").mockImplementation((text, reviver) => {
    if (typeof text === "string" && text.includes(marker)) parsed.push(text)
    return original(text, reviver)
  })
  const result = yield* body.pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())))
  return { result, count: parsed.length }
})

describe("reads prepare once", () => {
  it.effect("1,000 reads of one shape build at most one query", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const kv = yield* KV.Service
      const store = yield* SessionStore.Service
      yield* addProjects(db)
      for (let index = 0; index < 10; index++) {
        yield* addSession(db, index, { parent_id: index === 0 ? null : sessionID(0) })
        yield* addUser(db, index, 1, "hi")
        yield* kv.set(`k:${index}`, { index })
      }
      const reads: Record<string, (index: number) => Effect.Effect<unknown, unknown>> = {
        "KV.get": (index) => kv.get(`k:${index % 10}`),
        "KV.scan": (index) => kv.scan({ prefix: `k:${index % 10}`, limit: 1 + (index % 5) }),
        "SessionStore.get": (index) => store.get(sessionID(index % 10)),
        "SessionStore.list": (index) => store.list({ parentID: sessionID(index % 10), limit: 1 + (index % 5) }),
        "SessionStore.messages": (index) => store.messages({ sessionID: sessionID(index % 10), limit: 5 }),
      }
      const counts: Record<string, number> = {}
      for (const [name, read] of Object.entries(reads))
        counts[name] = yield* prepares(
          db,
          Effect.forEach(
            Array.from({ length: 1000 }, (_, index) => index),
            read,
            { discard: true },
          ),
        )
      expect(counts).toEqual({
        "KV.get": 1,
        "KV.scan": 1,
        "SessionStore.get": 1,
        "SessionStore.list": 1,
        "SessionStore.messages": 1,
      })
      // Assistant messages add one query for their parts.
      for (let index = 0; index < 10; index++) yield* addAssistant(db, index, 2, [], ["part"])
      expect(
        yield* prepares(
          db,
          Effect.forEach(
            Array.from({ length: 1000 }, (_, index) => index),
            (index) => store.messages({ sessionID: sessionID(index % 10), limit: 5 }),
            { discard: true },
          ),
        ),
      ).toBe(1)
    }),
  )

  it.effect("a read of N rows decodes each row once", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const kv = yield* KV.Service
      const store = yield* SessionStore.Service
      yield* addProjects(db)
      const size = 25
      for (let index = 0; index < size; index++) {
        yield* kv.set(`k:${String(index).padStart(2, "0")}`, `mark-kv-${index}`)
        yield* addSession(db, index, { metadata: { note: "mark-session" } })
        yield* addUser(db, 0, index + 1, "mark-message")
      }
      yield* addAssistant(db, 0, size + 1, [], ["mark-message", "mark-message"])

      expect((yield* decodes("mark-kv", kv.get("k:03"))).count).toBe(1)
      // Paged, so a page's look-ahead row is read by two statements and still decoded once.
      const scanned = yield* decodes("mark-kv", KV.scanAll(kv, "k:", 4))
      expect(scanned.result.length).toBe(size)
      expect(scanned.count).toBe(size)
      expect((yield* decodes("mark-session", store.get(sessionID(3)))).count).toBe(1)
      expect((yield* decodes("mark-session", store.list({}))).count).toBe(size)
      // The user rows and the assistant's two parts.
      expect((yield* decodes("mark-message", store.messages({ sessionID: sessionID(0) }))).count).toBe(size + 2)
    }),
  )

  it.effect("random stores read the same rows through the same statements as the unprepared reads", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const kv = yield* KV.Service
      const store = yield* SessionStore.Service
      const next = random(0x1221)
      const int = (max: number) => Math.floor(next() * max)
      const pick = <T>(items: ReadonlyArray<T>) => items[int(items.length)]!
      const maybe = <T>(value: () => T) => (next() < 0.5 ? value() : undefined)
      const same = Effect.fnUntraced(function* <A, B, E1, E2>(
        label: unknown,
        now: Effect.Effect<A, E1>,
        old: Effect.Effect<B, E2>,
      ) {
        const [a, b] = [yield* statements(db, now), yield* statements(db, old)]
        expect({ label, ...a }).toEqual({ label, ...b } as never)
        return a.result
      })
      const texts = ["", "a", 'it\'s "q"', "%_*?[", "雪", "null"]
      const keys = ["", "a", "a:", "a:b", "b%", "雪", "雪:1", "\u{10ffff}"]
      const directories = ["/one", "/two", "/one/sub", ""]
      const paths = ["", "sub", "sub/deep"]

      yield* addProjects(db)
      for (let index = 0; index < 60; index++)
        yield* addSession(db, index, {
          project_id: pick(projects),
          parent_id: index > 0 && next() < 0.6 ? sessionID(int(index)) : null,
          directory: pick(directories),
          path: next() < 0.4 ? null : RelativePath.make(pick(paths)),
          title: next() < 0.2 ? null : pick(texts),
          metadata: maybe(() => ({ note: pick(texts), nested: [int(9), null] })),
          model: maybe(() => ({ id: "m", providerID: "p" })),
          cost: next(),
          time_updated: 1000 + int(12),
          time_archived: maybe(() => int(100)),
          time_busy: maybe(() => int(100)),
        })
      for (let session = 0; session < 8; session++)
        for (let seq = 1; seq <= int(14); seq++)
          yield* next() < 0.5
            ? addUser(db, session, seq, pick(texts))
            : addAssistant(
                db,
                session,
                seq,
                Array.from({ length: int(3) }, () => pick(texts)),
                Array.from({ length: int(4) }, () => pick(texts)),
              )

      let rows = 0
      for (let round = 0; round < 400; round++) {
        const key = pick(keys) + int(6)
        // The store changes between reads, so a kept query must not keep an answer.
        if (next() < 0.5)
          yield* kv.set(key, pick<KV.Value>([0, false, "x", { a: [1, null] }, [texts[int(texts.length)]!]]))
        else if (next() < 0.2) yield* db.run(`INSERT OR REPLACE INTO kv VALUES ('a:bad${int(4)}', '{', 0, 0)`)
        else if (next() < 0.3) yield* kv.remove(key)
        const fallback = maybe(() => ({ onInvalid: "bad" }))
        const wanted = pick([key, `a:bad${int(4)}`])
        yield* same({ wanted }, kv.get(wanted, fallback), kvGet(db, wanted, fallback))
        const scan = {
          prefix: pick(keys),
          after: maybe(() => pick(keys)),
          limit: maybe(() => pick([0, 1, 2, 5, 2.5, Number.NaN, 5000])),
        }
        rows += (yield* same({ scan }, kv.scan(scan), kvScan(db, scan))).entries.length

        const id = sessionID(int(64))
        yield* same({ id }, store.get(id), sessionGet(db, id))
        const scope = int(3)
        const search = maybe(() => pick(["a", "1", "%"]))
        const list: SessionStore.ListInput = {
          ...(scope === 0 ? { directory: AbsolutePath.make(pick(["/one", "/two", "/one/sub"])) } : {}),
          ...(scope === 1 ? { project: pick(projects), subpath: maybe(() => RelativePath.make(pick(paths))) } : {}),
          search,
          limit: maybe(() => 1 + int(20)),
          order: maybe(() => pick(["asc", "desc"] as const)),
          parentID: maybe(() => (next() < 0.5 ? null : sessionID(int(20)))),
          archived: maybe(() => next() < 0.5),
          anchor: maybe(() => ({
            id: sessionID(int(60)),
            time: 1000 + int(12),
            direction: pick(["next", "previous"] as const),
          })),
        }
        const glob = search === undefined ? undefined : { a: "*[aA]*", "1": "*1*", "%": "***" }[search]
        rows += (yield* same({ list }, store.list(list), sessionList(db, list, glob))).length

        const session = int(9)
        const single = messageID(session, 1 + int(14))
        yield* same({ single }, store.message(single), message(db, single))
        const page: SessionStore.MessagesInput = {
          sessionID: sessionID(session),
          limit: maybe(() => 1 + int(6)),
          order: maybe(() => pick(["asc", "desc"] as const)),
          type: maybe(() => pick(["user", "assistant"] as const)),
          cursor: maybe(() => ({
            id: messageID(session, 1 + int(14)),
            direction: pick(["next", "previous"] as const),
          })),
        }
        rows += (yield* same({ page }, store.messages(page), messages(db, page))).length
      }
      // Not a comparison of empty answers.
      expect(rows).toBeGreaterThan(2000)
    }),
  )

  it.effect("a read inside a transaction sees its writes, and not after a rollback", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const kv = yield* KV.Service
      yield* kv.set("tx", 1)
      expect(yield* kv.get("tx")).toBe(1)
      const exit = yield* db
        .transaction(() =>
          Effect.gen(function* () {
            yield* kv.set("tx", 2)
            expect(yield* kv.get("tx")).toBe(2)
            return yield* Effect.fail("undo" as const)
          }),
        )
        .pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(yield* kv.get("tx")).toBe(1)
    }),
  )

  it.live("prepared reads end with their database and never answer from another", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      // Provided with `local`, so each open builds its own layers.
      const open = (name: string) =>
        AppNodeBuilder.build(nodes, [Database.node.replace(Database.configured({ path: path.join(tmp.path, name) }))])
      const use = Effect.gen(function* () {
        const { db } = yield* Database.Service
        return { db, kv: yield* KV.Service, store: yield* SessionStore.Service }
      })
      const closed = yield* Effect.gen(function* () {
        const { db, kv, store } = yield* use
        yield* addProjects(db)
        yield* addSession(db, 1, { title: "first" })
        yield* kv.set("name", "first")
        expect(yield* kv.get("name")).toBe("first")
        expect((yield* store.get(sessionID(1)))?.title).toBe("first")
        // Another database open beside it, read through the same queries' code.
        yield* Effect.gen(function* () {
          const other = yield* use
          expect(yield* other.kv.get("name")).toBeUndefined()
          expect(yield* other.store.get(sessionID(1))).toBeUndefined()
        }).pipe(Effect.provide(open("other.db"), { local: true }), Effect.scoped)
        expect(yield* kv.get("name")).toBe("first")
        return { kv, store }
      }).pipe(Effect.provide(open("same.db"), { local: true }), Effect.scoped)

      yield* Effect.gen(function* () {
        const { db, kv, store } = yield* use
        const built = yield* prepares(
          db,
          Effect.gen(function* () {
            for (let index = 0; index < 5; index++) {
              expect(yield* kv.get("name")).toBe("first")
              expect((yield* store.get(sessionID(1)))?.title).toBe("first")
            }
          }),
        )
        // Built again for this handle, once for each of the two reads.
        expect(built).toBe(2)
        // The closed handle's reads fail; they are not answered by the open one.
        expect(Exit.isFailure(yield* Effect.exit(closed.kv.get("name")))).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(closed.store.get(sessionID(1))))).toBe(true)
      }).pipe(Effect.provide(open("same.db"), { local: true }), Effect.scoped)
    }),
  )
})
