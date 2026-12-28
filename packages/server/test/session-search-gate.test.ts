import { Database as Sqlite } from "bun:sqlite"
import { expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Schema } from "effect"
import { HttpServer } from "effect/http"
import { Session } from "@opencode/schema/session"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import type { SessionSearchNarrowing } from "@opencode/plugin/search-index"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"

type Words = Record<"said" | "input" | "output" | "withheld", string>
const LEFT: Words = {
  said: "walrus pelican",
  input: "walrus heron",
  output: "walrus egret walrus key",
  withheld: "ZQ7XKWVPLM3D",
}
// Other words, counts and lengths, all of which a ranking would show.
const RIGHT: Words = {
  said: "key tern",
  input: "gannet walrus key walrus skua",
  output: "petrel",
  withheld: "ZQ2AAAABBBB4",
}
const CLASSES = ["said", "input", "output"] as const

/** Withholds secrets, sorts the rest in three classes, and gives a caller the host's own search tool over HTTP. */
const plugin = `
const mask = (text) => text.replace(/ZQ[A-Z0-9]{10}/g, "[hidden]")
const piece = (name, text) => [{ class: name, text: mask(text) }]
const loose = { type: "object" }
export default {
  id: "scratch-classes",
  setup: async (ctx) => {
    await ctx.session.hook("experimental.search.index", ({ parts }) => {
      for (const part of parts) {
        if ("text" in part) part.index.text = piece("said", part.text)
        else {
          if (part.type === "tool") part.index.name = piece("said", part.name)
          part.index.input = piece("input", part.input)
          part.index.output = part.input.includes("app.secret") ? "" : piece("output", part.output)
        }
      }
    }, { version: "1", classes: ["said", "input", "output"] })
    let search
    await ctx.tool.transform((editor) => {
      search = editor.get("opencode_session_search")
    })
    await ctx.rpc.register(
      { id: "scratch-search", methods: { search: { input: loose, output: loose } }, events: {} },
      { search: async (input) => (await search.execute(input, {})).output },
    )
  },
}
`

const SessionResponse = Schema.Struct({ data: Schema.toEncoded(Session.Info) })
const RpcResponse = Schema.Struct({
  output: Schema.Struct({
    partial: Schema.optional(Schema.Boolean),
    next: Schema.optional(Schema.NullOr(Schema.Number)),
    items: Schema.Array(Schema.Unknown),
    decided: Schema.optional(Schema.Unknown),
    among: Schema.optional(Schema.Number),
  }),
})

const time = { created: 1, completed: 2 }
const tool = (command: string, output: string) => ({
  type: "tool",
  id: "call",
  name: "bash",
  state: { status: "completed", input: { command }, content: [{ type: "text", text: output }] },
  time: { created: 1, ran: 1, completed: 2 },
})
const messages = (words: Words) => [
  { id: "msg_1", type: "user", text: `Is the walrus ${words.said} ${words.withheld} key set?`, time: { created: 1 } },
  {
    id: "msg_2",
    type: "assistant",
    agent: "build",
    model: { providerID: "none", id: "none" },
    content: [
      tool("cat app.secret", `WALRUS=${words.withheld} narwhal`),
      tool(`ls ${words.input}`, words.output),
      { type: "text", text: "Yes, the walrus key is set" },
    ],
    time,
  },
]

const QUERIES = [
  "walrus",
  "walr*",
  '"walrus key"',
  '"walrus" key',
  "walrus NOT key",
  "walrus OR key",
  "narwhal",
  "bash",
  "cat",
  "zq7*",
  "zq2*",
  ...Object.values(LEFT).flatMap((text) => text.split(" ")),
  ...Object.values(RIGHT).flatMap((text) => text.split(" ")),
]
const SCOPES = [
  {},
  { limit: 1 },
  { sort: "recent" },
  { scope: "project" },
  { subagents: false },
  { sessionID: "ses_kept1" },
  { sessionID: "ses_kept2" },
]
/** The first two are a session and its subagent's, the last is on its own. */
const SESSIONS = ["ses_kept1", "ses_kept1sub", "ses_kept2"]
type Text = (session: string) => Words

/** Starts the server on a store of its own; gives every answer for each narrowing, and what the index stored. */
const answers = (root: string, text: Text, sets: ReadonlyArray<SessionSearchNarrowing>) =>
  Effect.gen(function* () {
    const config = path.join(root, "config")
    const file = path.join(root, "store.db")
    const directory = path.join(root, "project")
    const script = path.join(config, "plugins", "withhold.js")
    yield* Effect.promise(async () => {
      await fs.mkdir(path.dirname(script), { recursive: true })
      await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(script, plugin)
      await fs.writeFile(path.join(directory, "app.secret"), `WALRUS=${text("").withheld} narwhal\n`)
      await fs.writeFile(path.join(config, "opencode.json"), JSON.stringify({ experimental: { sqlite_fts: true } }))
    })
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      app: { version: "test" },
      database: { path: file },
      config: { directory: config, project: false },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const base = HttpServer.formatAddress(server.address)
    const headers = {
      authorization: `Basic ${btoa("opencode:secret")}`,
      "content-type": "application/json",
      "x-opencode-directory": encodeURIComponent(directory),
    }
    const request = (pathname: string, body: unknown) =>
      Effect.promise(async (): Promise<unknown> => {
        const response = await fetch(new URL(pathname, base), {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        })
        const text = await response.text()
        if (!response.ok) throw new Error(`${pathname}: ${response.status} ${text}`)
        return text === "" ? undefined : JSON.parse(text)
      })
    const search = (input: unknown) =>
      request("/api/rpc/scratch-search/search", { input }).pipe(
        Effect.map((body) => Schema.decodeUnknownSync(RpcResponse)(body).output),
      )

    const plugins = new URL("/api/plugin", base)
    plugins.searchParams.set("location[directory]", directory)
    yield* Effect.promise(() => fetch(plugins, { headers }).then((response) => response.text())).pipe(
      Effect.repeat({ until: (body) => body.includes('"scratch-classes"') }),
    )

    const template = Schema.decodeUnknownSync(SessionResponse)(
      yield* request("/api/session", { location: { directory } }),
    ).data
    for (const [index, id] of SESSIONS.entries())
      yield* request("/api/experimental/session/import", {
        info: {
          ...template,
          id,
          ...(id === "ses_kept1sub" ? { parentID: "ses_kept1" } : {}),
          title: `Walrus ${text(id).said} ${text(id).withheld}`,
          time: { created: 5 + index, updated: 5 + index },
        },
        messages: messages(text(id)).map((message) => ({ ...message, id: `${message.id}${id}` })),
      })
    // A user's own shell turn runs for real; its session is named apart so that the clock is not in the answers.
    yield* request(`/api/session/${template.id}/shell`, { command: "cat app.secret; echo ran" })
    yield* search({ query: "cat", sessionID: template.id }).pipe(
      Effect.repeat({ until: (page) => page.partial !== true && page.items.length > 0 }),
    )
    const shell = JSON.stringify(yield* search({ query: "narwhal", sessionID: template.id }))
    yield* Effect.promise(() => fetch(new URL(`/api/session/${template.id}`, base), { method: "DELETE", headers }))

    const pages: string[] = []
    for (const narrowing of sets) {
      const of: unknown[] = []
      for (const query of [undefined, ...new Set(QUERIES)])
        for (const scope of SCOPES)
          for (let offset: number | null | undefined = 0, among: number | undefined; offset != null; ) {
            const page: Effect.Success<ReturnType<typeof search>> = yield* search({
              ...scope,
              ...narrowing,
              query,
              offset,
              among,
            }).pipe(Effect.repeat({ until: (page) => page.partial !== true }))
            of.push({ query, scope, offset, page })
            offset = page.next
            among = page.among
          }
      pages.push(JSON.stringify(of).replaceAll(root, "<root>").replaceAll(template.id, "<shell>"))
    }
    return { pages, shell, indexed: stored(file) }
  }).pipe(Effect.scoped)

/** Every row of the index's tables and their shadow tables, blobs as text. */
const stored = (file: string) => {
  const db = new Sqlite(file, { readonly: true })
  try {
    return db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'session_search*'",
      )
      .all()
      .flatMap(({ name }) => db.query(`SELECT * FROM "${name}"`).values())
      .flat()
      .map((value) => (value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : String(value)))
  } finally {
    db.close()
  }
}

const run = (text: Text, sets: Parameters<typeof answers>[2]) =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-search-gate-")))
    return yield* answers(root.path, text, sets)
  }).pipe(Effect.scoped)

it.live(
  "answers a store and its twin alike when they differ only in text the caller may not find, on a real server",
  () =>
    Effect.gen(function* () {
      const sets = [undefined, CLASSES, ["said"], ["said", "input"], ["output"]]
      const kept = yield* run(
        () => LEFT,
        sets.map((classes) => ({ classes })),
      )
      for (const [index, classes = CLASSES] of sets.entries()) {
        const may = new Set<string>(classes)
        const words: Words = {
          said: may.has("said") ? LEFT.said : RIGHT.said,
          input: may.has("input") ? LEFT.input : RIGHT.input,
          output: may.has("output") ? LEFT.output : RIGHT.output,
          withheld: RIGHT.withheld,
        }
        const answer = kept.pages[index]!
        expect((yield* run(() => words, [{ classes: sets[index] }])).pages).toEqual([answer])
        const found = answer.replaceAll(/"query":"[^,]*,/g, "")
        expect([found.includes("pelican"), found.includes("heron"), found.includes("egret")]).toEqual(
          CLASSES.map((name) => may.has(name)),
        )
        expect(found).not.toContain(LEFT.withheld)
        expect(found).toContain('"decided":{"rules":{"scratch-classes":"1"},"pending":false}')
      }
      expect(JSON.parse(kept.shell)).toMatchObject({ items: [] })
      expect(kept.indexed.length).toBeGreaterThan(10)
      for (const text of [LEFT.withheld.toLowerCase(), "narwhal"])
        expect(kept.indexed.filter((value) => value.toLowerCase().includes(text))).toEqual([])
    }),
  60_000,
)

it.live(
  "answers alike when the twin differs only in sessions a class does not count in, or outside the subtree searched",
  () =>
    Effect.gen(function* () {
      const inside = (session: string) => session.startsWith("ses_kept1")
      const extra = [{ under: ["ses_kept1"], classes: ["input", "output"] }]
      const own = { classes: ["said"], extra }
      const mixed: Text = (session) => ({
        said: LEFT.said,
        input: inside(session) ? LEFT.input : RIGHT.input,
        // None at all, so that there are fewer rows too.
        output: inside(session) ? LEFT.output : "",
        withheld: RIGHT.withheld,
      })
      const outside: Text = (session) => (inside(session) ? { ...LEFT, withheld: RIGHT.withheld } : RIGHT)
      const listed = { classes: ["said"], extra: [{ sessions: SESSIONS.filter(inside), classes: ["input", "output"] }] }
      const within = [{ under: "ses_kept1" }, { ...own, under: "ses_kept1" }]
      const kept = yield* run(() => LEFT, [own, listed, ...within])
      expect((yield* run(mixed, [own])).pages).toEqual([kept.pages[0]!])
      expect(kept.pages[1]).toBe(kept.pages[0]!)
      expect((yield* run(outside, within)).pages).toEqual(kept.pages.slice(2))

      const Found = Schema.fromJsonString(
        Schema.Array(
          Schema.Struct({
            query: Schema.optional(Schema.String),
            scope: Schema.Record(Schema.String, Schema.Unknown),
            page: Schema.Struct({ items: Schema.Array(Schema.Struct({ sessionID: Schema.String })) }),
          }),
        ),
      )
      for (const [index, page] of kept.pages.entries()) {
        const all = Schema.decodeUnknownSync(Found)(page)
        const holding = (query: string) =>
          all
            .filter((item) => item.query === query && Object.keys(item.scope).length === 0)
            .flatMap((item) => item.page.items.map((found) => found.sessionID))
            .sort()
        for (const query of [LEFT.input, LEFT.output]
          .flatMap((text) => text.split(" "))
          .filter((word) => !LEFT.said.includes(word) && word !== "key"))
          expect(holding(query)).toEqual(["ses_kept1", "ses_kept1sub"])
        expect(holding("pelican")).toEqual(index < 2 ? SESSIONS : ["ses_kept1", "ses_kept1sub"])
      }
    }),
  60_000,
)
