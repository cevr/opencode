// The law of one owner (session-one-owner/OneOwner.tla): a session is drained only by the server the store names as its
// owner, and passes on only when that server gave it up or is gone. Two servers run on one scratch store, each with its
// own scripted provider, so a request tells which server sent it. The command-line run is packages/cli/test's.
import { describe, expect } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import path from "path"
import { asc, eq } from "drizzle-orm"
import { Context, Effect, Exit, Layer, Scope, Stream } from "effect"
import { AI, type Message } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "../../ai/test/lib/testing"
import { languageModel } from "../../ai/test/lib/model"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Environment } from "@opencode/core/environment/index"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Plugin } from "@opencode/core/plugin"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { Shell } from "@opencode/core/shell"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { recordingEnvironmentLayer } from "./fixture/environment"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { fakeDaemon } from "./fixture/persistent-pty-daemon"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"

const it = testEffect(tempGlobalLayer)

/** How long a server that must stay idle is watched, once it has drained a session of its own. */
const QUIET = 500

const model = SessionRunnerModel.node.replace(
  Layer.succeed(SessionRunnerModel.Service, {
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    resolve: () =>
      Effect.succeed(
        SessionRunnerModel.resolved(
          languageModel({
            id: "owner",
            provider: "test",
            api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
          }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
          },
        ),
      ),
  }),
)

const until = (what: string, check: () => boolean, timeout = 20_000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeout
    while (!check()) {
      if (Date.now() > deadline) return yield* Effect.die(new Error("never happened: " + what))
      yield* Effect.sleep(5)
    }
  })

/** What is wrong with a request's tool calls and results: each local call is answered once, directly after its message. */
const unpaired = (messages: ReadonlyArray<Message>) => {
  const wrong: string[] = []
  let waiting = new Set<string>()
  for (const message of messages) {
    if (message.role !== "tool") {
      for (const id of waiting) wrong.push("no result: " + id)
      waiting = new Set()
    }
    for (const part of message.content) {
      if (part.type === "tool-call" && part.providerExecuted !== true) waiting.add(part.id)
      if (part.type === "tool-result" && part.providerExecuted !== true && !waiting.delete(part.id))
        wrong.push("result without its call: " + part.id)
    }
  }
  for (const id of waiting) wrong.push("no result: " + id)
  return wrong
}

const world = Effect.gen(function* () {
  const daemon = yield* fakeDaemon()
  const root = (yield* tmpdirScoped()).path
  const project = (yield* tmpdirScoped()).path
  // `slow` answers once its file exists.
  yield* Effect.promise(() => mkdir(path.join(project, ".opencode/plugins"), { recursive: true }))
  yield* Effect.promise(() =>
    Bun.write(
      path.join(project, ".opencode/plugins/slow.ts"),
      `import { existsSync } from "node:fs"
      export default {
        id: "slow",
        async setup(ctx) {
          await ctx.tool.transform((editor) =>
            editor.add({
              name: "slow",
              description: "Answers once its gate opens",
              input: { type: "object", properties: { gate: { type: "string" } }, required: ["gate"] },
              codemode: false,
              execute: async ({ gate }, context) => {
                await Bun.write(${JSON.stringify(root)} + "/" + gate + ".running", "")
                while (!existsSync(${JSON.stringify(root)} + "/" + gate) && !context.signal.aborted) await Bun.sleep(5)
                return { content: "slow " + gate }
              },
            }),
          )
        },
      }`,
    ),
  )
  const data = path.join(root, "data")
  const global = Global.layerWith({
    data,
    cache: path.join(root, "cache"),
    config: path.join(root, "config"),
    state: path.join(root, "state"),
    tmp: path.join(root, "tmp"),
    bin: path.join(root, "cache", "bin"),
    log: path.join(data, "log"),
    repos: path.join(data, "repos"),
  })
  const file = path.join(root, "owner.db")

  /** A server on the one store, with its own provider, so each request names the server that sent it. */
  const start = Effect.gen(function* () {
    const llm = yield* Layer.build(TestLLM.layer({ fallback: TestLLM.text("ok", "ok") }))
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(
        LayerNode.group([
          Database.node,
          PersistentPty.node,
          Shell.daemonNode,
          Session.node,
          LocationServiceMap.node,
          SessionRestart.node,
        ]),
        [
          Global.node.replace(global),
          Database.node.replace(Database.configured({ path: file })),
          LayerNodePlatform.aiClient.replace(Layer.succeedContext(Context.pick(AI.Service)(llm))),
          PersistentPty.node.replace(PersistentPty.configured(daemon.options)),
          Environment.node.replace(recordingEnvironmentLayer([])),
          Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
          Watcher.node.replace(Watcher.configured({ enabled: false })),
          offlineModels,
          model,
        ],
      ),
      scope,
    )
    return {
      context,
      scope,
      sessions: Context.get(context, Session.Service),
      llm: Context.get(llm, TestLLM.Test),
      sweep: Context.get(context, SessionRestart.Service).resumeSuspendedSessions,
    }
  })
  type Server = Effect.Success<typeof start>
  const open = (server: Server) =>
    Effect.gen(function* () {
      const session = yield* server.sessions.create({
        // Named, so the provider is asked for no title.
        title: "owner",
        location: { directory: AbsolutePath.make(project) },
        agent: Agent.ID.make("build"),
        model: Model.Ref.make({ id: Model.ID.make("owner"), providerID: Provider.ID.make("test") }),
      })
      yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(
        Effect.provide(Context.get(server.context, LocationServiceMap.Service).get(session.location)),
      )
      return session.id
    })
  /** The session's rows, as they are in the store. */
  const stored = (server: Server, sessionID: Session.ID) => {
    const db = Context.get(server.context, Database.Service).db
    return Effect.all({
      messages: db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .orderBy(asc(SessionMessageTable.seq))
        .all(),
      parts: db
        .select()
        .from(SessionPartTable)
        .where(eq(SessionPartTable.session_id, sessionID))
        .orderBy(asc(SessionPartTable.message_id), asc(SessionPartTable.ordinal))
        .all(),
    }).pipe(Effect.orDie)
  }
  /** Each tool call of the session, by ID, and its state. */
  const tools = (server: Server, sessionID: Session.ID) =>
    stored(server, sessionID).pipe(
      Effect.map((rows) =>
        rows.parts.flatMap((part) => ("state" in part.data ? [part.call_id + " " + part.data.state.status] : [])),
      ),
    )
  const release = (gate: string) => Effect.promise(() => Bun.write(path.join(root, gate), ""))
  return { root, project, start, open, stored, tools, release }
})
type Server = Effect.Success<Effect.Success<typeof world>["start"]>

/** The requests `server` sent for the session whose prompt says `text`. */
const about = (server: Server, text: string) =>
  server.llm
    .requests()
    .pipe(Effect.map((all) => all.filter((request) => JSON.stringify(request.messages).includes(text))))

describe("two servers on one store", () => {
  it.live("a second server drains nothing of a session a live server is in the middle of", () =>
    Effect.gen(function* () {
      const store = yield* world
      const owner = yield* store.start
      const second = yield* store.start
      yield* owner.llm.push(TestLLM.toolCall("call-1", "slow", { gate: "first" }), TestLLM.text("done", "done"))
      const id = yield* store.open(owner)
      yield* owner.sessions.prompt({ sessionID: id, text: "the first prompt" })
      yield* until("the owner's tool runs", () => existsSync(path.join(store.root, "first.running")))

      // Refused, or stored for the owner: either keeps the law.
      yield* second.sessions.prompt({ sessionID: id, text: "the second prompt" }).pipe(Effect.exit)
      // The second server drains sessions of its own, so its silence in this one is no lack of time.
      const other = yield* store.open(second)
      yield* second.sessions.prompt({ sessionID: other, text: "its own prompt" })
      yield* second.sessions.wait(other)
      yield* Effect.sleep(QUIET)
      expect((yield* about(second, "the first prompt")).length).toBe(0)
      expect(yield* store.tools(owner, id)).toEqual(["call-1 running"])

      yield* store.release("first")
      yield* owner.sessions.wait(id)
      expect(yield* store.tools(owner, id)).toEqual(["call-1 completed"])
    }),
  )

  it.live("a session whose server is gone is taken by one of the two servers that look for it", () =>
    Effect.gen(function* () {
      const store = yield* world
      const owner = yield* store.start
      yield* owner.llm.always(Stream.never)
      const id = yield* store.open(owner)
      yield* owner.sessions.prompt({ sessionID: id, text: "the first prompt" })
      yield* owner.llm.wait(1)
      yield* Scope.close(owner.scope, Exit.void)

      const next = [yield* store.start, yield* store.start]
      for (const server of next) yield* server.llm.always(Stream.never)
      yield* Effect.forEach(next, (server) => Effect.forkScoped(server.sweep), { concurrency: "unbounded" })
      const taken = Effect.map(
        Effect.forEach(next, (server) => about(server, "the first prompt")),
        (all) => all.flat().length,
      )
      while ((yield* taken) === 0) yield* Effect.sleep(5)
      yield* Effect.sleep(QUIET)
      expect(yield* taken).toBe(1)
    }),
  )
})

// Two servers without the law wrote these histories (session-one-owner/*.json: this file's store and provider, two
// servers on one session). `interleaved`: the second server's request went out between the owner's two results, and a
// plugin put a notice at that request's end; it stays there, as one of a session's own messages does, so every later
// request has a result apart from its call. `call-left-running`: the second server ended the owner's message, then the
// owner's call began in it, then the owner died; a drain settles calls of open messages only.
describe("a history two servers interleaved", () => {
  const restored = (name: "interleaved" | "call-left-running") =>
    Effect.gen(function* () {
      const store = yield* world
      yield* Effect.promise(() =>
        Bun.write(
          path.join(store.project, ".opencode/plugins/notice.ts"),
          `import { existsSync, readFileSync } from "node:fs"
          const place = ${JSON.stringify(path.join(store.root, "place"))}
          export default {
            id: "notice",
            async setup(ctx) {
              await ctx.session.hook("context", async (event) => {
                if (!existsSync(place)) return
                const notice = { role: "user", content: [{ type: "text", text: "a notice" }] }
                event.messages.splice(Number(readFileSync(place, "utf8")), 0, notice)
              })
            },
          }`,
        ),
      )
      const server = yield* store.start
      const id = yield* store.open(server)
      const broken: Effect.Success<ReturnType<typeof store.stored>> = yield* Effect.promise(() =>
        Bun.file(path.join(import.meta.dir, "session-one-owner", name + ".json")).json(),
      )
      const db = Context.get(server.context, Database.Service).db
      const own = <Row extends object>(row: Row) => ({ ...row, session_id: id })
      yield* db.insert(SessionMessageTable).values(broken.messages.map(own)).run().pipe(Effect.orDie)
      yield* db.insert(SessionPartTable).values(broken.parts.map(own)).run().pipe(Effect.orDie)
      const before = yield* store.stored(server, id)
      /** The request of one more turn, with a plugin's message at `place` when given. */
      const next = (place?: number) =>
        Effect.gen(function* () {
          if (place !== undefined) yield* Effect.promise(() => Bun.write(path.join(store.root, "place"), String(place)))
          const sent = (yield* server.llm.requests()).length
          yield* server.sessions.prompt({ sessionID: id, text: "the next prompt" })
          yield* server.sessions.wait(id)
          const requests = (yield* server.llm.requests()).slice(sent)
          expect(requests).toHaveLength(1)
          return requests[0]!.messages
        })
      /** Every message is still stored, and every part that had ended is as it was. */
      const kept = Effect.gen(function* () {
        const after = yield* store.stored(server, id)
        const ids = after.messages.map((row) => row.id)
        expect(before.messages.filter((row) => !ids.includes(row.id))).toEqual([])
        const ended = before.parts.filter((row) => !("state" in row.data) || row.data.state.status !== "running")
        expect(after.parts).toEqual(expect.arrayContaining(ended))
        expect(after.parts.length).toBeGreaterThanOrEqual(before.parts.length)
      })
      return { next, kept }
    })

  it.live("sends each result directly after its call, wherever a plugin's message was put", () =>
    Effect.gen(function* () {
      const session = yield* restored("interleaved")
      const length = (yield* session.next()).length
      const wrong: Record<number, string[]> = {}
      for (let place = 0; place <= length; place++) {
        const messages = yield* session.next(place)
        const text = JSON.stringify(messages)
        // Nothing is left out to make the request fit: the notice, and what each of the owner's calls gave.
        for (const said of ["a notice", "slow a1", "slow a2", "slow b1"]) expect(text).toContain(said)
        const found = unpaired(messages)
        if (found.length > 0) wrong[place] = found
      }
      yield* session.kept
      expect(wrong).toEqual({})
    }),
  )

  it.live("answers a call its dead owner left running in an ended message", () =>
    Effect.gen(function* () {
      const session = yield* restored("call-left-running")
      const messages = yield* session.next()
      yield* session.kept
      expect(JSON.stringify(messages)).toContain("call-a1")
      expect(unpaired(messages)).toEqual([])
    }),
  )
})
