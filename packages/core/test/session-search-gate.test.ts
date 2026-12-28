import { Database as Sqlite } from "bun:sqlite"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { sql } from "drizzle-orm"
import { Context, Deferred, Effect, Fiber, Layer, Logger, Scope } from "effect"
import { TestClock } from "effect/testing"
import type { SessionSearchIndexing } from "@opencode/plugin/search-index"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { SessionSearch } from "@opencode/core/session/search"
import { SessionSearchBuild } from "@opencode/core/session/search-build"
import { SessionSearchGate } from "@opencode/core/session/search-gate"
import { SessionSearchIndex } from "@opencode/core/session/search-index"
import { Plugin } from "@opencode/schema/plugin"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

// Stored text holds a secret in capitals; the index folds text, so there it would be in small letters.
const SECRET = /ZQ[A-Z0-9]{10}/g
const RARE = "ZQ7XKWVPLM3D"
const TWIN = "ZQ2AAAABBBB4"

type Rule = (event: SessionSearchIndexing) => void
type Events = Array<SessionSearchIndexing["part"]>

/** Keeps out what a secret file's reader printed, all of a vault's calls, and secrets anywhere else. */
const withholdSecrets: Rule = (event) => {
  const { part } = event
  if (part.type === "tool" && part.name === "vault") return void (event.withhold = true)
  if (part.type === "tool" || part.type === "shell") {
    if (part.input.includes(".secret")) part.output = ""
    part.input = part.input.replaceAll(SECRET, "[hidden]")
    part.output = part.output.replaceAll(SECRET, "[hidden]")
    return
  }
  part.text = part.text.replaceAll(SECRET, "[hidden]")
}

const tool = (id: string, name: string, input: unknown, output: string, error?: string) => ({
  type: "tool",
  id,
  name,
  state: {
    status: error === undefined ? "completed" : "error",
    input,
    ...(error === undefined ? {} : { error: { type: "unknown", message: error } }),
    content: [{ type: "text", text: output }],
  },
  time: { created: 1 },
})
const assistant = (content: ReadonlyArray<unknown>) => ({
  type: "assistant",
  data: {
    agent: "build",
    model: { id: "model", providerID: "provider" },
    content,
    time: { created: 1, completed: 2 },
  },
})
const user = (text: string) => ({ type: "user", data: { text, time: { created: 1 } } })
const shell = (command: string, output: string) => ({
  type: "shell",
  data: {
    shellID: "sh_1",
    command,
    status: "exited",
    exit: 0,
    output: { output, cursor: output.length, size: output.length, truncated: false },
    time: { created: 1, completed: 2 },
  },
})
const summary = (text: string) => ({
  type: "compaction",
  data: { status: "completed", reason: "manual", summary: text, recent: "", time: { created: 1 } },
})

type Row = { readonly type: string; readonly data: unknown }

/** Every kind of text the index takes, each with a visible and a withheld share. */
const sessions = (secret: string): Record<string, { readonly title: string; readonly rows: ReadonlyArray<Row> }> => ({
  a: {
    title: `Walrus deploy ${secret}`,
    rows: [
      user(`please check the walrus ${secret} config`),
      assistant([
        { type: "text", text: `Reading the walrus file ${secret} now` },
        tool("c1", "bash", { command: "cat app.secret" }, `WALRUS_TOKEN=${secret} walrus narwhal`),
        tool("c2", "vault", { key: secret }, `walrus vault ${secret}`),
        tool("c3", "bash", { command: `echo ${secret} walrus` }, "visible walrus output"),
        { type: "text", text: "The walrus deploy is ready" },
      ]),
    ],
  },
  b: {
    title: "Harbour notes",
    rows: [
      shell("cat other.secret", `walrus=${secret}`),
      shell("ls harbour", "walrus.txt pier.txt"),
      summary(`We looked at the walrus ${secret} twice`),
      assistant([tool("c4", "read", { path: "x.secret" }, "", `walrus failed near ${secret}`)]),
    ],
  },
  c: { title: "Walrus walrus", rows: [user('walrus deploy harbour "walrus deploy"')] },
})

const seed = (db: Database.Interface["db"], secret: string) =>
  Effect.gen(function* () {
    yield* db.run(sql`INSERT INTO project (id, worktree, sandboxes, time_created, time_updated)
      VALUES ('global', '/project', '[]', 1, 1)`)
    for (const [index, [id, session]] of Object.entries(sessions(secret)).entries()) {
      yield* addSession(db, id, session.title, index)
      for (const [seq, row] of session.rows.entries()) yield* addMessage(db, id, `${id}${seq}`, row, seq)
    }
  }).pipe(Effect.orDie)
const addSession = (db: Database.Interface["db"], id: string, title: string, time = 1) =>
  db
    .run(
      sql`INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated)
        VALUES (${"ses_" + id}, 'global', ${id}, '/project', ${title}, 'test', ${time}, ${time})`,
    )
    .pipe(Effect.orDie)
const addMessage = (db: Database.Interface["db"], session: string, id: string, row: Row, seq: number) =>
  db
    .run(
      sql`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
        VALUES (${"msg_" + id}, ${"ses_" + session}, ${row.type}, ${seq}, ${seq}, ${seq}, ${JSON.stringify(row.data)})`,
    )
    .pipe(Effect.orDie)

interface Host {
  readonly file: string
  readonly db: Database.Interface["db"]
  readonly search: SessionSearch.Service["Service"]["search"]
  readonly gate: SessionSearchGate.Interface
  readonly build: SessionSearchBuild.Interface
  readonly ran: Fiber.Fiber<void>
}

/** One start of the program over the database at `file`, with these plugins' hooks; `body` runs once it has built. */
const start = <A, E>(
  file: string,
  rules: ReadonlyArray<{ readonly plugin: string; readonly version?: string; readonly rule: Rule }>,
  body: (host: Host) => Effect.Effect<A, E, Scope.Scope>,
  options: { readonly build?: boolean; readonly secret?: string } = {},
) =>
  Effect.gen(function* () {
    const database = Database.layer({ path: file }).pipe(
      Layer.provide(Layer.succeed(Global.Service, Global.make({ data: path.dirname(file) }))),
    )
    const context = yield* Layer.build(
      AppNodeBuilder.build(
        LayerNode.group([Database.node, Bus.node, SessionSearch.node, SessionSearchBuild.node, SessionSearchGate.node]),
        [Database.node.replace(database)],
      ),
    )
    const db = Context.get(context, Database.Service).db
    const gate = Context.get(context, SessionSearchGate.Service)
    const build = Context.get(context, SessionSearchBuild.Service)
    if (options.secret) yield* seed(db, options.secret)
    for (const item of rules) yield* register(gate, item)
    const ran = yield* build.run.pipe(Effect.forkScoped)
    if (options.build !== false) {
      yield* build.start
      yield* Fiber.join(ran)
    }
    return yield* body({ file, db, gate, build, ran, search: Context.get(context, SessionSearch.Service).search })
  }).pipe(Effect.scoped)

const register = (
  gate: SessionSearchGate.Interface,
  item: { readonly plugin: string; readonly version?: string; readonly rule: Rule },
) =>
  gate.register({
    plugin: item.plugin,
    version: item.version,
    callback: (event) => Effect.sync(() => item.rule(event)),
  })

const secrets = { plugin: "secrets", version: "1", rule: withholdSecrets }

const database = tmpdirScoped().pipe(Effect.map((tmp) => path.join(tmp.path, "store.db")))

/** The rows of every table and index of the search, as SQLite reads them from the file. */
const stored = (file: string) => {
  const db = new Sqlite(file, { readonly: true })
  try {
    const names = db
      .query<
        { name: string },
        []
      >("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'session_search*' ORDER BY name")
      .all()
    return Object.fromEntries(
      names.map(({ name }) => [
        name,
        db
          .query(`SELECT * FROM "${name}"`)
          .values()
          .map((row) =>
            row.map((value) => (value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value)),
          ),
      ]),
    )
  } finally {
    db.close()
  }
}

/** Whether the bytes of the database or its log hold `text`. */
const onDisk = (file: string, text: string) =>
  Effect.promise(async () => {
    for (const name of [file, `${file}-wal`]) {
      const bytes = await fs.readFile(name).catch(() => Buffer.alloc(0))
      if (bytes.includes(text)) return true
    }
    return false
  })

const settled = (host: Host) =>
  host.search({ query: "walrus" }).pipe(Effect.repeat({ until: (output) => output.partial !== true }))

const QUERIES = [
  "walrus",
  "walr*",
  '"walrus deploy"',
  '"walrus" deploy',
  "walrus NOT deploy",
  "walrus OR deploy",
  "walrus AND deploy",
  "bash",
  "vault",
  "hidden",
  "narwhal",
  "token",
  "secret",
  "failed",
  "near",
  RARE,
  TWIN,
  `${RARE.slice(0, 4)}*`,
  `${TWIN.slice(0, 4)}*`,
  `"walrus ${RARE}"`,
]
const SCOPES: ReadonlyArray<Parameters<Host["search"]>[0]> = [
  {},
  { limit: 1 },
  { sort: "recent" },
  { directory: "/project" },
  { projectID: "global" as never },
  { subagents: false },
  { sessionID: "ses_a" as never },
  { sessionID: "ses_b" as never, limit: 1 },
]
/** Every page of every query form, following each cursor to its end. */
const answers = (host: Host) =>
  Effect.gen(function* () {
    const out: unknown[] = []
    for (const query of [undefined, ...QUERIES])
      for (const scope of SCOPES)
        for (let offset: number | null | undefined = 0; offset != null; ) {
          const page: SessionSearch.SearchOutput = yield* host.search({ ...scope, query, offset })
          out.push({ query, scope, offset, page })
          offset = page.next
        }
    return JSON.stringify(out)
  })

describe("experimental.search.index", () => {
  it.live("hands a hook every kind of text whole, with a call's input and output apart", () =>
    Effect.gen(function* () {
      const seen: Events = []
      yield* start(
        yield* database,
        [{ plugin: "watch", rule: (event) => void seen.push({ ...event.part }) }],
        settled,
        {
          secret: RARE,
        },
      )
      expect(seen).toContainEqual({ type: "title", text: `Walrus deploy ${RARE}` })
      expect(seen).toContainEqual({ type: "user", text: `please check the walrus ${RARE} config` })
      expect(seen).toContainEqual({ type: "text", text: "The walrus deploy is ready" })
      expect(seen).toContainEqual({ type: "summary", text: `We looked at the walrus ${RARE} twice` })
      expect(seen).toContainEqual({ type: "shell", input: "cat other.secret", output: `walrus=${RARE}` })
      expect(seen).toContainEqual({
        type: "tool",
        name: "bash",
        input: '{"command":"cat app.secret"}',
        output: `WALRUS_TOKEN=${RARE} walrus narwhal`,
      })
      expect(seen).toContainEqual({
        type: "tool",
        name: "read",
        input: '{"path":"x.secret"}',
        output: `walrus failed near ${RARE}\n`,
      })
      expect(seen).toHaveLength(14)
    }),
  )

  it.live("answers as an index without a hook does when the hook changes nothing", () =>
    Effect.gen(function* () {
      const file = yield* database
      const plain = yield* start(file, [], answers, { secret: RARE })
      // Without a hook the index has no table, trigger or work beyond its own (its SQL is pinned elsewhere).
      expect(Object.keys(stored(file)).filter((name) => /queue|decided|staged/.test(name))).toEqual([])
      const gated = yield* start(yield* database, [{ plugin: "watch", rule: () => {} }], answers, { secret: RARE })
      expect(gated).toBe(plain)
    }),
  )

  it.live("answers a store and its twin with other withheld text alike, and stores nothing of it", () =>
    Effect.gen(function* () {
      const [file, twin] = [yield* database, yield* database]
      const [left, right] = [
        yield* start(file, [secrets], answers, { secret: RARE }),
        yield* start(twin, [secrets], answers, { secret: TWIN }),
      ]
      expect(left).toBe(right)
      const rows = stored(file)
      expect(rows).toEqual(stored(twin))
      expect(JSON.stringify(rows).toLowerCase()).not.toContain(RARE.toLowerCase())
      expect(yield* onDisk(file, RARE.toLowerCase())).toBe(false)
      const found = JSON.parse(left) as Array<{ query?: string; scope: object; page: SessionSearch.SearchOutput }>
      const items = (query: string) =>
        found.find((item) => item.query === query && Object.keys(item.scope).length === 0)?.page.items ?? []
      expect(
        items("walrus")
          .map((item) => item.sessionID as string)
          .toSorted(),
      ).toEqual(["ses_a", "ses_b", "ses_c"])
      expect(items("narwhal")).toEqual([])
      expect(items("vault")).toEqual([])
      expect(items("hidden").map((item) => item.title)).toContain("Walrus deploy [hidden]")
      expect(left.replaceAll(/"query":"[^,]*,/g, "")).not.toContain(RARE)
    }),
  )

  it.live("keeps text written after the build out as well", () =>
    Effect.gen(function* () {
      const file = yield* database
      yield* start(
        file,
        [secrets],
        (host) =>
          Effect.gen(function* () {
            yield* addSession(host.db, "d", "Late")
            yield* addMessage(host.db, "d", "d0", shell("cat late.secret", "pelican walrus"), 0)
            yield* addMessage(host.db, "d", "d1", user(`pelican ${RARE} here`), 1)
            yield* host.db.run(sql`UPDATE session_v2 SET title = ${"Renamed " + RARE} WHERE id = 'ses_c'`)
            const found = yield* host.search({ query: "pelican" })
            expect(found.partial).toBeUndefined()
            expect(found.items.map((item) => item.matches?.map((match) => match.snippet))).toEqual([
              ["pelican [hidden] here"],
            ])
            expect((yield* host.search({ query: "renamed" })).items[0]?.title).toBe("Renamed [hidden]")
            yield* host.db.run(sql`DELETE FROM session_v2 WHERE id = 'ses_d'`)
            expect((yield* host.search({ query: "pelican" })).items).toEqual([])
          }),
        { secret: RARE },
      )
      expect(yield* onDisk(file, RARE.toLowerCase())).toBe(false)
    }),
  )

  const failures: Record<string, (event: SessionSearchIndexing) => unknown> = {
    "it failed (Error)": () => {
      throw new Error(`cannot read ${RARE}`)
    },
    "it returned a value": () => "text",
    "it left a wrong shape": (event) => void Object.assign(event.part, { text: 1, output: undefined }),
  }
  for (const [problem, callback] of Object.entries(failures))
    it.live(`keeps a part out when ${problem}, and says so once`, () =>
      Effect.gen(function* () {
        const logged: unknown[] = []
        yield* start(
          yield* database,
          [],
          (host) =>
            Effect.gen(function* () {
              yield* host.gate.register({
                plugin: "broken",
                callback: (event) =>
                  Effect.sync(() => (JSON.stringify(event.part).includes("deploy") ? callback(event) : undefined)),
              })
              yield* host.build.start
              yield* Fiber.join(host.ran)
              // The message holding the refused parts keeps its others.
              expect((yield* host.search({ query: "deploy" })).items).toEqual([])
              expect((yield* host.search({ query: "visible" })).items.map((item) => item.sessionID as string)).toEqual([
                "ses_a",
              ])
            }),
          { secret: RARE, build: false },
        ).pipe(
          Effect.provideService(
            Logger.CurrentLoggers,
            new Set([Logger.make((entry) => void logged.push(entry.message))]),
          ),
        )
        const lines = logged.map((entry) => JSON.stringify(entry)).filter((line) => line.includes("search hook"))
        expect(lines).toHaveLength(1)
        expect(lines[0]).toContain(problem)
        expect(lines[0]).not.toContain(RARE)
      }),
    )

  it.effect("keeps a part out when its hook does not answer in time", () =>
    Effect.gen(function* () {
      yield* start(
        yield* database,
        [],
        (host) =>
          Effect.gen(function* () {
            const asked = yield* Deferred.make<void>()
            yield* host.gate.register({
              plugin: "slow",
              callback: (event) =>
                event.part.type === "title" && event.part.text === "Harbour notes"
                  ? Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
            })
            yield* host.gate.ensure
            while (!(yield* SessionSearchIndex.buildChunk(host.db)).done) yield* Effect.void
            const draining = yield* host.gate.drain.pipe(Effect.forkScoped)
            yield* Deferred.await(asked)
            yield* TestClock.adjust("5 seconds")
            yield* Fiber.join(draining)
            expect((yield* host.search({ query: "notes" })).items).toEqual([])
            expect((yield* host.search({ query: "pier" })).items).toHaveLength(1)
          }),
        { secret: RARE, build: false },
      )
    }),
  )

  it.live("drops a decision about text that changed while a hook decided", () =>
    Effect.gen(function* () {
      yield* start(
        yield* database,
        [],
        (host) =>
          Effect.gen(function* () {
            const entry = host.db.all(sql`SELECT id FROM session_search_document WHERE source_id = 'ses_b'`)
            let meanwhile: unknown
            yield* host.gate.register({
              plugin: "slow",
              callback: (event) => {
                if (event.part.type !== "title") return Effect.void
                // The first decision is about a title that is gone by the time it is made.
                if (event.part.text === "Harbour notes")
                  return host.db
                    .run(sql`UPDATE session_v2 SET title = 'Pier notes' WHERE id = 'ses_b'`)
                    .pipe(Effect.asVoid)
                if (event.part.text !== "Pier notes") return Effect.void
                return entry.pipe(Effect.map((rows) => void (meanwhile = rows)))
              },
            })
            yield* host.build.start
            yield* Fiber.join(host.ran)
            expect(meanwhile).toEqual([])
            expect((yield* host.search({ query: "harbour notes" })).items).toEqual([])
            expect((yield* host.search({ query: "pier notes" })).items).toHaveLength(1)
          }),
        { secret: RARE, build: false },
      )
    }),
  )
})

describe("a rule that changes while its hook decides", () => {
  it.live("writes nothing the old version decided into the index of the new one", () =>
    Effect.gen(function* () {
      yield* start(
        yield* database,
        [],
        (host) =>
          Effect.gen(function* () {
            const scope = yield* Effect.scope
            let changed = false
            let held: unknown
            yield* host.gate.register({
              plugin: "secrets",
              version: "0",
              callback: () =>
                Effect.gen(function* () {
                  if (changed) return
                  changed = true
                  yield* host.gate.register({
                    plugin: "secrets",
                    version: "1",
                    callback: (event) =>
                      Effect.gen(function* () {
                        held ??= yield* host.db.all(sql`SELECT id FROM session_search_document`)
                        withholdSecrets(event)
                      }),
                  })
                  // The new index queues the same sources, under IDs the old one used as well.
                  yield* host.gate.ensure
                  yield* SessionSearchIndex.buildChunk(host.db)
                }).pipe(Scope.provide(scope)),
            })
            yield* host.build.start
            yield* Fiber.join(host.ran)
            yield* settled(host)
            expect(held).toEqual([])
            expect((yield* host.search({ query: RARE })).items).toEqual([])
          }),
        { secret: RARE, build: false },
      )
    }),
  )
})

describe("an index built before a hook", () => {
  it.live("loses the withheld text from the database file, and holds each source once", () =>
    Effect.gen(function* () {
      const file = yield* database
      yield* start(
        file,
        [],
        (host) =>
          Effect.gen(function* () {
            expect((yield* host.search({ query: RARE })).items).not.toEqual([])
            // Free pages keep what an index edited since had on them.
            yield* addSession(host.db, "gone", "Gone")
            yield* Effect.forEach(Array.from({ length: 300 }).keys(), (index) =>
              addMessage(host.db, "gone", `gone${index}`, user(`${RARE} ${"filler ".repeat(200)}${index}`), index),
            )
            yield* host.db.run(sql`DELETE FROM session_v2 WHERE id = 'ses_gone'`)
          }),
        { secret: RARE },
      )
      expect(yield* onDisk(file, RARE.toLowerCase())).toBe(true)
      const sources = (db: Database.Interface["db"]) =>
        db.all(sql`SELECT id, type, data FROM session_message ORDER BY id`).pipe(Effect.orDie)
      const before = yield* start(file, [], (host) => sources(host.db))
      yield* start(file, [secrets], (host) =>
        Effect.gen(function* () {
          expect((yield* host.search({ query: RARE })).items).toEqual([])
          expect(yield* sources(host.db)).toEqual(before)
        }),
      )
      expect(yield* onDisk(file, RARE.toLowerCase())).toBe(false)
      const documents = (stored(file).session_search_document ?? []).map((row) => row[1])
      expect(documents.length).toBeGreaterThan(5)
      expect(new Set(documents).size).toBe(documents.length)
    }),
  )

  it.live("gives nothing but partial until the hook's rule has taken it over", () =>
    Effect.gen(function* () {
      const file = yield* database
      yield* start(file, [], () => Effect.void, { secret: RARE })
      yield* start(
        file,
        [secrets],
        (host) =>
          Effect.gen(function* () {
            // Whether or not the index was emptied by now, none of its old rows answer.
            for (const query of ["walrus", RARE]) {
              const found = yield* host.search({ query })
              expect(found.partial).toBe(true)
              expect(JSON.stringify(found.items).toLowerCase()).not.toContain(RARE.toLowerCase())
              expect(found.index?.status).toBe("building")
            }
            expect(yield* onDisk(file, "walrus")).toBe(true)
          }),
        { build: false },
      )
    }),
  )

  it.live("goes on after a crash part way, with every source once", () =>
    Effect.gen(function* () {
      const [file, whole] = [yield* database, yield* database]
      const rows = (host: Host) =>
        host.db
          .all<{ source: string }>(sql`SELECT source_id AS source FROM session_search_document ORDER BY source_id`)
          .pipe(Effect.orDie)
      const complete = yield* start(whole, [secrets], rows, { secret: RARE })
      yield* start(file, [], () => Effect.void, { secret: RARE })
      // Ends with some sources decided, some waiting and some not reached, and with old text still in free pages.
      yield* start(
        file,
        [secrets],
        (host) =>
          Effect.gen(function* () {
            yield* host.gate.ensure
            yield* SessionSearchIndex.buildChunk(host.db, { limit: 2 })
            yield* host.gate.drain
            yield* SessionSearchIndex.buildChunk(host.db, { limit: 2 })
            expect((yield* rows(host)).length).toBeLessThan(complete.length)
          }),
        { build: false },
      )
      yield* start(file, [secrets], (host) =>
        Effect.gen(function* () {
          expect((yield* host.search({ query: "walrus" })).partial).toBeUndefined()
          expect(yield* rows(host)).toEqual(complete)
        }),
      )
      expect(yield* onDisk(file, RARE.toLowerCase())).toBe(false)
    }),
  )

  it.live("starts over for another version of the rule, and only then", () =>
    Effect.gen(function* () {
      const file = yield* database
      const seen = { count: 0 }
      const lax = { plugin: "secrets", version: "0", rule: () => void seen.count++ }
      yield* start(
        file,
        [lax],
        (host) =>
          host
            .search({ query: RARE })
            .pipe(Effect.tap((found) => Effect.sync(() => expect(found.items).not.toEqual([])))),
        { secret: RARE },
      )
      const first = seen.count
      yield* start(file, [lax], settled)
      expect(seen.count).toBe(first)
      yield* start(file, [secrets], (host) =>
        host.search({ query: RARE }).pipe(Effect.tap((found) => Effect.sync(() => expect(found.items).toEqual([])))),
      )
      expect(yield* onDisk(file, RARE.toLowerCase())).toBe(false)
    }),
  )

  it.live("takes a rule that arrives or changes while it runs", () =>
    Effect.gen(function* () {
      const file = yield* database
      yield* start(
        file,
        [],
        (host) =>
          Effect.gen(function* () {
            yield* register(host.gate, { plugin: "secrets", version: "0", rule: () => {} })
            expect(yield* host.search({ query: RARE })).toMatchObject({ partial: true, items: [] })
            yield* settled(host)
            expect((yield* host.search({ query: RARE })).items).not.toEqual([])
            yield* register(host.gate, secrets)
            expect(yield* host.search({ query: RARE })).toMatchObject({ partial: true, items: [] })
            yield* settled(host)
            expect((yield* host.search({ query: RARE })).items).toEqual([])
          }),
        { secret: RARE },
      )
    }),
  )
})

describe("a remembered rule with no plugin to answer for it", () => {
  it.live("keeps new text out and says partial until the plugin is back", () =>
    Effect.gen(function* () {
      const file = yield* database
      yield* start(file, [secrets], settled, { secret: RARE })
      yield* start(file, [], (host) =>
        Effect.gen(function* () {
          expect((yield* host.search({ query: "walrus" })).partial).toBeUndefined()
          yield* addMessage(host.db, "a", "late", user(`pelican ${RARE}`), 9)
          expect(yield* host.search({ query: "pelican" })).toMatchObject({ partial: true, items: [] })
        }),
      )
      yield* start(file, [secrets], (host) =>
        Effect.gen(function* () {
          expect((yield* host.search({ query: "pelican" })).items).toHaveLength(1)
          expect((yield* host.search({ query: RARE })).items).toEqual([])
        }),
      )
    }),
  )

  it.live("forgets the rule once the plugin itself starts without the hook, not when it fails", () =>
    Effect.gen(function* () {
      const file = yield* database
      yield* start(file, [secrets], settled, { secret: RARE })
      const starts = (host: Host, state: Plugin.State) =>
        Effect.gen(function* () {
          const activated = yield* host.gate.activating
          yield* activated([
            Plugin.Info.make({ id: Plugin.ID.make("secrets"), source: { type: "builtin" }, features: {}, state }),
          ])
        })
      yield* start(file, [], (host) =>
        Effect.gen(function* () {
          yield* starts(host, { status: "failed", error: "broken" })
          expect((yield* SessionSearchIndex.state(host.db)) as unknown).toHaveProperty("gate")
          yield* starts(host, { status: "active" })
          yield* host
            .search({ query: RARE })
            .pipe(Effect.repeat({ until: (found) => found.partial !== true && found.items.length > 0 }))
          expect((yield* SessionSearchIndex.state(host.db)) as unknown).not.toHaveProperty("gate")
        }),
      )
    }),
  )
})
