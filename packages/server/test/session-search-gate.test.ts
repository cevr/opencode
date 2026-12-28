import { Database as Sqlite } from "bun:sqlite"
import { expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Schema } from "effect"
import { HttpServer } from "effect/http"
import { Session } from "@opencode/schema/session"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"

// The stored text has the secret in capitals; the index holds small letters.
const SECRET = "ZQ7XKWVPLM3D"
const TWIN = "ZQ2AAAABBBB4"

/** Withholds what a secret file's reader printed, and gives a caller the host's own search over HTTP. */
const plugin = `
const secret = /ZQ[A-Z0-9]{10}/g
const loose = { type: "object" }
export default {
  id: "scratch-withhold",
  setup: async (ctx) => {
    await ctx.session.hook("experimental.search.index", (event) => {
      const part = event.part
      if ("text" in part) part.text = part.text.replace(secret, "[hidden]")
      else {
        if (part.input.includes("app.secret")) part.output = ""
        part.input = part.input.replace(secret, "[hidden]")
      }
    }, { version: "1" })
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
  }),
})

const time = { created: 1, completed: 2 }
const messages = (secret: string) => [
  { id: "msg_1", type: "user", text: `Is the walrus ${secret} key set?`, time: { created: 1 } },
  {
    id: "msg_2",
    type: "assistant",
    agent: "build",
    model: { providerID: "none", id: "none" },
    content: [
      {
        type: "tool",
        id: "call",
        name: "bash",
        state: {
          status: "completed",
          input: { command: "cat app.secret" },
          content: [{ type: "text", text: `WALRUS=${secret} narwhal` }],
        },
        time: { created: 1, ran: 1, completed: 2 },
      },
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
  SECRET,
  TWIN,
]
const SCOPES = [
  {},
  { limit: 1 },
  { sort: "recent" },
  { scope: "project" },
  { subagents: false },
  { sessionID: "ses_kept1" },
]

/** Starts the server on a store of its own holding `secret`; gives every answer and what the index stored. */
const answers = (root: string, secret: string) =>
  Effect.gen(function* () {
    const config = path.join(root, "config")
    const file = path.join(root, "store.db")
    const directory = path.join(root, "project")
    const script = path.join(config, "plugins", "withhold.js")
    yield* Effect.promise(async () => {
      await fs.mkdir(path.dirname(script), { recursive: true })
      await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(script, plugin)
      await fs.writeFile(path.join(directory, "app.secret"), `WALRUS=${secret} narwhal\n`)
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
      Effect.repeat({ until: (body) => body.includes('"scratch-withhold"') }),
    )

    const template = Schema.decodeUnknownSync(SessionResponse)(
      yield* request("/api/session", { location: { directory } }),
    ).data
    for (const [index, id] of ["ses_kept1", "ses_kept2"].entries())
      yield* request("/api/experimental/session/import", {
        info: { ...template, id, title: `Walrus key ${secret}`, time: { created: 5 + index, updated: 5 + index } },
        messages: messages(secret).map((message) => ({ ...message, id: `${message.id}${id}` })),
      })
    // A user's own shell turn runs for real; its session is named apart so that the clock is not in the answers.
    yield* request(`/api/session/${template.id}/shell`, { command: "cat app.secret; echo ran" })
    yield* search({ query: "cat", sessionID: template.id }).pipe(
      Effect.repeat({ until: (page) => page.partial !== true && page.items.length > 0 }),
    )
    const shell = JSON.stringify(yield* search({ query: "narwhal", sessionID: template.id }))
    yield* Effect.promise(() => fetch(new URL(`/api/session/${template.id}`, base), { method: "DELETE", headers }))

    const pages: unknown[] = []
    for (const query of QUERIES)
      for (const scope of SCOPES)
        for (let offset: number | null | undefined = 0; offset != null; ) {
          const page: Effect.Success<ReturnType<typeof search>> = yield* search({ ...scope, query, offset }).pipe(
            Effect.repeat({ until: (page) => page.partial !== true }),
          )
          pages.push({ query, scope, offset, page })
          offset = page.next
        }
    return { pages: JSON.stringify(pages).replaceAll(root, "<root>"), shell, indexed: stored(file) }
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

it.live(
  "answers a store and its twin with other withheld text alike, on a real server",
  () =>
    Effect.gen(function* () {
      const [left, right] = yield* Effect.all([
        Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-search-gate-"))),
        Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-search-gate-"))),
      ])
      const kept = yield* answers(left.path, SECRET)
      const twin = yield* answers(right.path, TWIN)
      expect(kept.pages).toBe(twin.pages)
      expect(kept.pages).toContain("Yes, the walrus key is set")
      expect(kept.pages.replaceAll(/"query":"[^,]*,/g, "")).not.toContain(SECRET)
      expect(kept.shell).toBe(JSON.stringify({ items: [] }))
      expect(kept.indexed.length).toBeGreaterThan(10)
      expect(kept.indexed.filter((value) => value.toLowerCase().includes(SECRET.toLowerCase()))).toEqual([])
      expect(kept.indexed.filter((value) => value.includes("narwhal"))).toEqual([])
    }).pipe(Effect.scoped),
  30_000,
)
