import { Database as Sqlite } from "bun:sqlite"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { sql } from "drizzle-orm"
import { Context, Deferred, Effect, Fiber, Layer, Logger, Scope } from "effect"
import { TestClock } from "effect/testing"
import type {
  SessionSearchIndexing,
  SessionSearchNarrowing,
  SessionSearchPaging,
  SessionSearchPart,
} from "@opencode/plugin/search-index"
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

type Rule = (part: SessionSearchPart) => void

/** Keeps out what a secret file's reader printed, all of a vault's calls, and secrets anywhere else. */
const withholdSecrets: Rule = (part) => {
  if (part.type === "tool" && part.name === "vault") return void (part.withhold = true)
  if (part.type === "tool" || part.type === "shell") {
    part.index.input = part.input.replaceAll(SECRET, "[hidden]")
    part.index.output = part.input.includes(".secret") ? "" : part.output.replaceAll(SECRET, "[hidden]")
    return
  }
  part.index.text = part.text.replaceAll(SECRET, "[hidden]")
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

interface Hooked {
  readonly plugin: string
  readonly version?: string
  readonly classes?: ReadonlyArray<string>
  readonly rule: Rule
}

/** One start of the program over the database at `file`, with these plugins' hooks; `body` runs once it has built. */
const start = <A, E>(
  file: string,
  rules: ReadonlyArray<Hooked>,
  body: (host: Host) => Effect.Effect<A, E, Scope.Scope>,
  options: {
    readonly build?: boolean
    readonly secret?: string
    readonly seed?: (db: Database.Interface["db"]) => Effect.Effect<void>
    /** Stands in for an SQLite that cannot create the compact one. */
    readonly layout?: SessionSearchIndex.Layout
  } = {},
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
    if (options.seed) yield* options.seed(db)
    if (options.layout) {
      const { layout } = options
      yield* SessionSearchIndex.ensure(db)
      yield* SessionSearchIndex.update(db, (state) => ({ ...state, layout }))
    }
    for (const item of rules) yield* register(gate, item)
    const ran = yield* build.run.pipe(Effect.forkScoped)
    if (options.build !== false) {
      yield* build.start
      yield* Fiber.join(ran)
    }
    return yield* body({ file, db, gate, build, ran, search: Context.get(context, SessionSearch.Service).search })
  }).pipe(Effect.scoped)

const register = (gate: SessionSearchGate.Interface, item: Hooked) =>
  gate.register({
    plugin: item.plugin,
    options: { version: item.version, classes: item.classes },
    callback: (event) => Effect.sync(() => event.parts.forEach(item.rule)),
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
const answers = (
  host: Host,
  { queries = QUERIES, ...narrowing }: SessionSearchNarrowing & { readonly queries?: ReadonlyArray<string> } = {},
) =>
  Effect.gen(function* () {
    const out: unknown[] = []
    for (const query of [undefined, ...queries])
      for (const scope of SCOPES)
        for (let offset: number | null | undefined = 0, among: number | undefined; offset != null; ) {
          const page: SessionSearch.SearchOutput & SessionSearchPaging = yield* host.search({
            ...scope,
            ...narrowing,
            query,
            offset,
            among,
          })
          out.push({ query, scope, offset, page })
          offset = page.next
          among = page.among
        }
    return JSON.stringify(out)
  })

describe("experimental.search.index", () => {
  it.live("hands a hook every kind of text whole, with a call's input and output apart", () =>
    Effect.gen(function* () {
      const seen: unknown[] = []
      yield* start(
        yield* database,
        [{ plugin: "watch", rule: ({ type, index }) => void seen.push({ type, ...index }) }],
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
      for (const layout of ["compact", "text"] as const) {
        const gated = yield* start(yield* database, [{ plugin: "watch", version: "3", rule: () => {} }], answers, {
          secret: RARE,
          layout,
        })
        // It only says as well which rule it was built by.
        expect(gated.replaceAll('"decided":{"rules":{"watch":"3"},"pending":false},', "")).toBe(plain)
      }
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

  const refused = (event: SessionSearchIndexing) =>
    event.parts.filter((part) => JSON.stringify(part).includes("deploy"))
  const failures: Record<string, (event: SessionSearchIndexing) => unknown> = {
    "it failed (Error)": () => {
      throw new Error(`cannot read ${RARE}`)
    },
    "it returned a value": () => "text",
    "it left a wrong shape": (event) =>
      refused(event).forEach((part) => void Object.assign(part.index, { text: 1, output: undefined })),
    "it named a class it was not registered with": (event) =>
      refused(event).forEach((part) => {
        const piece = [{ class: "other", text: "deploy" }]
        Object.assign(part.index, { text: piece, output: piece })
      }),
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
                  Effect.sync(() => (JSON.stringify(event.parts).includes("deploy") ? callback(event) : undefined)),
              })
              yield* host.build.start
              yield* Fiber.join(host.ran)
              // The message holding the refused parts keeps its others.
              expect((yield* host.search({ query: "deploy" })).items).toEqual([])
              // Its text is not in the log, and other sources asked about in the same call are not kept out with it.
              expect((yield* host.search({ query: "pier" })).items).toHaveLength(1)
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
            const [asked, alone] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
            yield* host.gate.register({
              plugin: "slow",
              callback: ({ parts }) =>
                parts.some((part) => part.type === "title" && part.text === "Harbour notes")
                  ? Deferred.succeed(parts.length > 1 ? asked : alone, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
            })
            yield* host.gate.ensure
            while (!(yield* SessionSearchIndex.buildChunk(host.db)).done) yield* Effect.void
            const draining = yield* host.gate.drain.pipe(Effect.forkScoped)
            yield* Deferred.await(asked)
            yield* TestClock.adjust("5 seconds")
            yield* Deferred.await(alone)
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
              callback: ({ parts }) => {
                const titled = (text: string) => parts.some((part) => part.type === "title" && part.text === text)
                // The first decision is about a title that is gone by the time it is made.
                if (titled("Harbour notes"))
                  return host.db
                    .run(sql`UPDATE session_v2 SET title = 'Pier notes' WHERE id = 'ses_b'`)
                    .pipe(Effect.asVoid)
                if (!titled("Pier notes")) return Effect.void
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

/** A store whose texts, one kind each, hold words of their own; what each kind holds is a parameter. */
const Kinds = ["said", "input", "output", "withheld"] as const
type Words = Record<(typeof Kinds)[number], string>
const LEFT: Words = {
  said: "walrus pelican osprey",
  input: "walrus walrus heron",
  output: "walrus egret walrus deploy",
  withheld: "walrus puffin",
}
// Other words, other counts and other lengths, all of which a ranking would show.
const RIGHT: Words = {
  said: "deploy tern",
  input: "gannet deploy walrus deploy gannet skua",
  output: "petrel",
  withheld: "walrus walrus walrus fulmar deploy pelican heron egret",
}
const seedKinds = (given: Words | ((session: string) => Words)) => (db: Database.Interface["db"]) =>
  Effect.gen(function* () {
    yield* db.run(sql`INSERT INTO project (id, worktree, sandboxes, time_created, time_updated)
      VALUES ('global', '/project', '[]', 1, 1)`)
    for (const [at, id] of ["a", "b", "c", "d"].entries()) {
      const words = typeof given === "function" ? given(`ses_${id}`) : given
      yield* addSession(db, id, at === 1 ? `Walrus ${words.said}` : "Harbour walrus", at)
      const rows = [
        user(`walrus ${"deploy ".repeat(at)}${words.said}`),
        assistant([
          tool("c1", "bash", { command: `${"walrus ".repeat(at)}${words.input}` }, `${words.output} number${at}`),
          { type: "text", text: `harbour ${words.said}` },
          tool("c2", "vault", { key: words.withheld }, words.withheld),
        ]),
        shell(words.input, at % 2 ? words.output : ""),
        summary(`deploy ${words.said} walrus`),
        assistant([tool("c3", "read", {}, `${words.output} walrus`)]),
      ]
      for (const [seq, row] of rows.entries()) yield* addMessage(db, id, `${id}${seq}`, row, seq)
    }
  }).pipe(Effect.orDie)
const kinds = {
  plugin: "kinds",
  version: "1",
  classes: ["said", "input", "output"],
  rule: (part) => {
    if (part.type === "tool" && part.name === "vault") return void (part.withhold = true)
    if (part.type === "tool" || part.type === "shell") {
      if (part.type === "tool") part.index.name = [{ class: "said", text: part.name }]
      // A call's first word can be read by all, the rest by fewer.
      const [head = "", ...rest] = part.input.split(" ")
      part.index.input = [
        { class: "said", text: head.replaceAll(/walrus|deploy|gannet/g, "") },
        { class: "input", text: `${head} ${rest.join(" ")}` },
      ]
      part.index.output = [{ class: "output", text: part.output }]
      return
    }
    part.index.text = [{ class: "said", text: part.text }]
  },
} satisfies Hooked
const KIND_QUERIES = [
  "walrus",
  "deploy",
  "walr*",
  "walrus deploy",
  "deploy walrus harbour",
  '"walrus deploy"',
  "bash",
  "command",
  "harbour",
  "number1",
  ...Object.values(LEFT).flatMap((text) => text.split(" ")),
  ...Object.values(RIGHT).flatMap((text) => text.split(" ")),
]
const subsets = kinds.classes.reduce<ReadonlyArray<ReadonlyArray<string>>>(
  (sets, name) => [...sets, ...sets.map((set) => [...set, name])],
  [[]],
)

describe("text in classes", () => {
  for (const layout of ["compact", "text"] as const)
    it.live(
      `answers a search of some classes as if there were no other text (${layout} layout)`,
      () =>
        Effect.gen(function* () {
          const ask = (words: Words, classes: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              return yield* start(
                yield* database,
                [kinds],
                (host) => answers(host, { queries: KIND_QUERIES, classes }),
                { seed: seedKinds(words), layout },
              )
            })
          for (const classes of subsets) {
            const outside = Object.fromEntries(
              Kinds.map((kind) => [kind, classes.includes(kind) ? LEFT[kind] : RIGHT[kind]]),
            ) as Words
            const answer = yield* ask(LEFT, classes)
            expect(yield* ask(outside, classes)).toBe(answer)
            // Its own classes do show.
            const found = JSON.parse(answer) as Array<{ query?: string; page: SessionSearch.SearchOutput }>
            const finds = (query: string) => found.some((item) => item.query === query && item.page.items.length > 0)
            expect([finds("osprey"), finds("heron"), finds("egret")]).toEqual(
              kinds.classes.map((name) => classes.includes(name)),
            )
            expect(answer.includes("Harbour walrus")).toBe(classes.includes("said"))
          }
        }),
      30_000,
    )

  it.live("finds every word that is not withheld when all classes are named, and when none is", () =>
    Effect.gen(function* () {
      const file = yield* database
      yield* start(
        file,
        [kinds],
        (host) =>
          Effect.gen(function* () {
            const visible = [LEFT.said, LEFT.input, LEFT.output, "bash command harbour number3"].join(" ").split(" ")
            for (const classes of [kinds.classes, undefined]) {
              for (const query of visible) expect((yield* host.search({ query, classes })).items).not.toEqual([])
              // Words of different classes in one message meet.
              expect((yield* host.search({ query: "heron egret osprey", classes })).items).toHaveLength(4)
              expect((yield* host.search({ query: "puffin", classes })).items).toEqual([])
            }
            // A class the rule does not have holds nothing.
            expect((yield* host.search({ query: "walrus", classes: ["other", ""] })).items).toEqual([])
          }),
        { seed: seedKinds(LEFT) },
      )
      expect(JSON.stringify(stored(file))).not.toContain("puffin")
    }),
  )

  it.live("cuts long text of one class without regard to another's", () =>
    Effect.gen(function* () {
      const long = assistant([
        { type: "text", text: "secret ".repeat(20_000) },
        { type: "text", text: "walrus at the end" },
      ])
      const rule: Rule = (part) => {
        if ("text" in part)
          part.index.text = [{ class: part.text.startsWith("secret") ? "closed" : "open", text: part.text }]
      }
      yield* start(
        yield* database,
        [{ plugin: "split", classes: ["open", "closed"], rule }],
        (host) =>
          Effect.gen(function* () {
            yield* addMessage(host.db, "a", "long", long, 9)
            const found = yield* host.search({ query: "end", classes: ["open"] })
            expect(found.items[0]?.matches?.[0]?.snippet).toBe("walrus at the end")
          }),
        { seed: seedKinds(LEFT) },
      )
    }),
  )

  it.live("follows edits and deletes in every class", () =>
    Effect.gen(function* () {
      const file = yield* database
      yield* start(
        file,
        [kinds],
        (host) =>
          Effect.gen(function* () {
            const items = (query: string) =>
              host.search({ query, classes: kinds.classes }).pipe(Effect.map((found) => found.items.length))
            yield* host.db.run(
              sql`UPDATE session_message SET data = ${JSON.stringify(shell("kestrel ls", "merlin").data)} WHERE id = 'msg_d2'`,
            )
            expect([yield* items("kestrel"), yield* items("merlin")]).toEqual([1, 1])
            yield* host.db.run(sql`DELETE FROM session_v2`)
            for (const query of ["kestrel", "merlin", "walrus"]) expect(yield* items(query)).toBe(0)
          }),
        { seed: seedKinds(LEFT) },
      )
      expect(stored(file).session_search_decided).toEqual([])
    }),
  )

  it.live("starts over when the same text gets another class", () =>
    Effect.gen(function* () {
      const file = yield* database
      const finds = (name: string) => (host: Host) =>
        host.search({ query: "egret", classes: [name] }).pipe(Effect.map((found) => found.items.length))
      const outputs = finds("output")
      expect(yield* start(file, [kinds], outputs, { seed: seedKinds(LEFT) })).toBe(4)
      // Other classes are another rule even under the same version.
      const renamed: Hooked = {
        ...kinds,
        classes: ["said", "input", "printed"],
        rule: (part) => {
          kinds.rule(part)
          if ("output" in part) part.index.output = [{ class: "printed", text: part.output }]
        },
      }
      expect(yield* start(file, [renamed], finds("printed"))).toBe(4)
      const relabelled: Hooked = {
        ...kinds,
        version: "2",
        rule: (part) => {
          if ("text" in part) part.index.text = [{ class: "input", text: part.text }]
          else part.index.output = [{ class: "said", text: part.output }]
        },
      }
      expect(yield* start(file, [relabelled], outputs)).toBe(0)
    }),
  )

  it.live("gives a second plugin only what the first left, a class at a time", () =>
    Effect.gen(function* () {
      const seen: Array<string> = []
      yield* start(
        yield* database,
        [
          kinds,
          {
            plugin: "second",
            rule: (part) => {
              seen.push(`${part.class}:${"output" in part ? part.output : ""}`)
              if ("output" in part && part.class === "output")
                part.index.output = part.output.replaceAll("egret", "ibis")
            },
          },
        ],
        (host) =>
          Effect.gen(function* () {
            expect((yield* host.search({ query: "ibis", classes: ["output"] })).items).toHaveLength(4)
            expect((yield* host.search({ query: "egret" })).items).toEqual([])
          }),
        { seed: seedKinds(LEFT) },
      )
      expect(new Set(seen.map((entry) => entry.split(":")[0]))).toEqual(new Set(kinds.classes))
      expect(seen.filter((entry) => !entry.startsWith("output:") && !entry.endsWith(":"))).toEqual([])
      expect(seen.join()).not.toContain("puffin")
    }),
  )
})

describe("text that counts in some sessions only", () => {
  /** `a` has `b` below it, and that has `c`; `d` is on its own. */
  const family = (words: (session: string) => Words) => (db: Database.Interface["db"]) =>
    seedKinds(words)(db).pipe(
      Effect.andThen(db.run(sql`UPDATE session_v2 SET parent_id = 'ses_a' WHERE id = 'ses_b'`)),
      Effect.andThen(db.run(sql`UPDATE session_v2 SET parent_id = 'ses_b' WHERE id = 'ses_c'`)),
      Effect.andThen(db.run(sql`UPDATE session_v2 SET title = ${`Pier ${words("ses_d").said}`} WHERE id = 'ses_d'`)),
      Effect.asVoid,
      Effect.orDie,
    )
  const FAMILY = ["ses_a", "ses_b", "ses_c"]
  const OWN: SessionSearchNarrowing = { classes: ["said"], extra: [{ under: ["ses_a"], classes: ["output"] }] }
  type Page = { query?: string; page: SessionSearch.SearchOutput }
  const sessions = (answer: string, query: string) =>
    Array.from(
      new Set(
        (JSON.parse(answer) as Array<Page>).flatMap((item) =>
          item.query === query ? item.page.items.map((found) => found.sessionID as string) : [],
        ),
      ),
    ).sort()

  for (const layout of ["compact", "text"] as const)
    it.live(
      `answers as if the text that does not count were not there (${layout} layout)`,
      () =>
        Effect.gen(function* () {
          const ask = (words: (session: string) => Words, narrowing: SessionSearchNarrowing) =>
            Effect.gen(function* () {
              return yield* start(
                yield* database,
                [kinds],
                (host) => answers(host, { queries: KIND_QUERIES, ...narrowing }),
                { seed: family(words), layout },
              )
            })
          const all = () => LEFT
          // Everything the caller may not read, and nothing else, differs.
          const twin = (session: string): Words => ({
            said: LEFT.said,
            input: RIGHT.input,
            // None at all, so that there are fewer rows too.
            output: FAMILY.includes(session) ? LEFT.output : "",
            withheld: RIGHT.withheld,
          })
          const own = yield* ask(all, OWN)
          expect(yield* ask(twin, OWN)).toBe(own)
          expect(sessions(own, "egret")).toEqual(FAMILY)
          expect(sessions(own, "osprey")).toEqual([...FAMILY, "ses_d"])
          expect(sessions(own, "heron")).toEqual([])
          // The same sessions by their IDs, one of them twice, in more than one entry.
          const listed = [
            ["ses_a", "ses_b"],
            ["ses_b", "ses_c", "ses_none"],
          ]
          const extra = listed.map((sessions) => ({ sessions, classes: ["output"] }))
          expect(yield* ask(all, { classes: ["said"], extra })).toBe(own)

          const outside = (session: string) => (FAMILY.includes(session) ? LEFT : { ...RIGHT, output: "" })
          for (const narrowing of [{}, { classes: ["said", "output"] }, OWN]) {
            const within = yield* ask(all, { ...narrowing, under: "ses_a" })
            expect(yield* ask(outside, { ...narrowing, under: "ses_a" })).toBe(within)
            for (const query of ["walrus", "egret", "osprey"]) expect(sessions(within, query)).toEqual(FAMILY)
          }
        }),
      60_000,
    )

  it.live("limits a search to a subtree without a hook too", () =>
    Effect.gen(function* () {
      const ask = (words: (session: string) => Words) =>
        Effect.gen(function* () {
          return yield* start(yield* database, [], (host) => answers(host, { queries: KIND_QUERIES, under: "ses_b" }), {
            seed: family(words),
          })
        })
      const inside = yield* ask(() => LEFT)
      expect(yield* ask((session) => (["ses_b", "ses_c"].includes(session) ? LEFT : RIGHT))).toBe(inside)
      expect(sessions(inside, "puffin")).toEqual(["ses_b", "ses_c"])
    }),
  )

  it.live("pages on over the rows the first page ran over, whatever is written meanwhile", () =>
    Effect.gen(function* () {
      yield* start(
        yield* database,
        [kinds],
        (host) =>
          Effect.gen(function* () {
            let added = 0
            const add = Effect.gen(function* () {
              const id = `new${added++}`
              yield* addSession(host.db, id, "Walrus walrus", 99)
              yield* host.db.run(sql`UPDATE session_v2 SET parent_id = 'ses_a' WHERE id = ${`ses_${id}`}`)
              yield* addMessage(host.db, id, id, user("walrus"), 99)
              yield* addMessage(host.db, "b", `more${id}`, user("walrus deploy osprey"), 99 + added)
            }).pipe(Effect.orDie)
            const pages = (input: Parameters<Host["search"]>[0], between: Effect.Effect<void>) =>
              Effect.gen(function* () {
                const out: Array<unknown> = []
                for (let offset: number | null | undefined = 0, among: number | undefined; offset != null; ) {
                  const page: Effect.Success<ReturnType<Host["search"]>> = yield* host.search({
                    ...input,
                    offset,
                    among,
                  })
                  out.push(page.items.map(({ sessionID, matches }) => ({ sessionID, matches })))
                  offset = page.next
                  among = page.among
                  if (out.length === 1) yield* between
                }
                return out
              })
            for (const narrowing of [OWN, { under: "ses_a" }, { ...OWN, under: "ses_a" }])
              for (const input of [
                { query: "walrus", limit: 1 },
                { query: "walr* osprey", limit: 1, sort: "recent" as const },
                { query: "walrus", limit: 1, sessionID: "ses_b" as never },
                { limit: 1 },
              ]) {
                const still = yield* pages({ ...input, ...narrowing }, Effect.void)
                expect(still.length).toBeGreaterThan(1)
                expect(yield* pages({ ...input, ...narrowing }, add)).toEqual(still)
              }
          }),
        { seed: family(() => LEFT) },
      )
    }),
  )

  it.live("fails on sessions it cannot take, never narrowing or widening", () =>
    Effect.gen(function* () {
      yield* start(
        yield* database,
        [kinds],
        (host) =>
          Effect.gen(function* () {
            const many = (count: number) => ["ses_a", ...Array.from({ length: count - 1 }, (_, at) => `ses_none${at}`)]
            const ask = (narrowing: SessionSearchNarrowing) => host.search({ query: "egret", ...narrowing })
            const extra = (sessions: ReadonlyArray<string>) => [{ sessions, classes: ["output"] }]
            expect((yield* ask({ classes: [], extra: extra(many(1000)) })).items).toHaveLength(1)
            const wrong: ReadonlyArray<unknown> = [
              { classes: [], extra: extra(many(1001)) },
              { classes: [], extra: [...extra(many(999)), { under: ["ses_a", "ses_b"], classes: [] }] },
              { extra: extra(["ses_a"]) },
              { classes: [], extra: [{ classes: ["output"] }] },
              { classes: [], extra: [{ sessions: "ses_a", classes: ["output"] }] },
              { under: null },
            ]
            for (const narrowing of wrong)
              for (const query of ["egret", undefined])
                expect(
                  yield* host.search({ ...(narrowing as SessionSearchNarrowing), query }).pipe(
                    Effect.flip,
                    Effect.map((error) => error._tag),
                  ),
                ).toBe("SessionSearch.InvalidNarrowingError")
          }),
        { seed: family(() => LEFT) },
      )
    }),
  )
})

describe("what an answer says of the rules", () => {
  it.live("names each deciding plugin's version and whether the index is still to be built by it", () =>
    Effect.gen(function* () {
      const file = yield* database
      yield* start(
        file,
        [],
        (host) =>
          Effect.gen(function* () {
            const decided = (query?: string) => host.search({ query }).pipe(Effect.map((found) => found.decided))
            expect([yield* decided(), yield* decided("walrus"), yield* decided("-")]).toEqual([
              undefined,
              undefined,
              undefined,
            ])
            yield* register(host.gate, secrets)
            expect(yield* decided("walrus")).toEqual({ rules: {}, pending: true })
            yield* settled(host)
            const done = { rules: { secrets: "1" }, pending: false }
            expect([yield* decided(), yield* decided("walrus"), yield* decided("-")]).toEqual([done, done, done])
            yield* register(host.gate, { ...secrets, version: "2" })
            expect(yield* decided("walrus")).toEqual({ rules: { secrets: "1" }, pending: true })
            yield* settled(host)
            expect(yield* decided("walrus")).toEqual({ rules: { secrets: "2" }, pending: false })
          }),
        { secret: RARE },
      )
    }),
  )
})

describe("a build with a hook", () => {
  it.live("asks for many texts in one call, and for a live write in one", () =>
    Effect.gen(function* () {
      const calls: Array<number> = []
      yield* start(
        yield* database,
        [],
        (host) =>
          Effect.gen(function* () {
            yield* addSession(host.db, "many", "Many")
            for (let at = 0; at < 1000; at++) yield* addMessage(host.db, "many", `many${at}`, user(`walrus ${at}`), at)
            yield* host.gate.register({
              plugin: "count",
              callback: ({ parts }) => Effect.sync(() => void calls.push(parts.length)),
            })
            yield* host.build.start
            yield* Fiber.join(host.ran)
            expect(calls.reduce((sum, count) => sum + count, 0)).toBe(1015)
            expect(calls.length).toBeLessThanOrEqual(43)
            calls.length = 0
            yield* addMessage(host.db, "many", "late", user("late walrus"), 1001)
            yield* host.search({ query: "late" })
            expect(calls).toEqual([1])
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
              options: { version: "0" },
              callback: () =>
                Effect.gen(function* () {
                  if (changed) return
                  changed = true
                  yield* host.gate.register({
                    plugin: "secrets",
                    options: { version: "1" },
                    callback: (event) =>
                      Effect.gen(function* () {
                        held ??= yield* host.db.all(sql`SELECT id FROM session_search_document`)
                        event.parts.forEach(withholdSecrets)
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
