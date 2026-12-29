// What a plugin reads of a session (`ctx.session.awaited`) is what the restart sweep decides by, on the whole app: a
// server on a scratch data folder with a scripted provider and a plugin file of its project is stopped, the next one
// starts on the same folder, and the plugin asks about each session before the sweep. What the sweep then does, a turn
// started or none, must follow from the plugin's answer.
import { describe, expect } from "bun:test"
import { mkdir } from "fs/promises"
import path from "path"
import { and, eq, max } from "drizzle-orm"
import { Context, Effect, Exit, Layer, Scope, Stream } from "effect"
import { AI } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "../../ai/test/lib/testing"
import { languageModel } from "../../ai/test/lib/model"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Environment } from "@opencode/core/environment/index"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { JobTable } from "@opencode/core/job/sql"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { KV } from "@opencode/core/kv"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Plugin } from "@opencode/core/plugin"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { RestartWake } from "@opencode/core/session/execution/restart-wake"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { Shell } from "@opencode/core/shell"
import type { SessionDomain } from "@opencode/plugin/promise/session"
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

/** How long a session that must stay idle is watched, once the sessions that go on have. */
const QUIET = 500

const model = SessionRunnerModel.node.replace(
  Layer.succeed(SessionRunnerModel.Service, {
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    resolve: () =>
      Effect.succeed(
        SessionRunnerModel.resolved(
          languageModel({
            id: "restart",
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

/** The probe plugin of the project leaves its session API here, the newest server's last. */
const probe = globalThis as { awaitedProbe?: SessionDomain }

const as = (name: string, text: string) => "[session:" + name + "] " + text

const world = Effect.gen(function* () {
  const daemon = yield* fakeDaemon()
  const root = (yield* tmpdirScoped()).path
  const project = (yield* tmpdirScoped()).path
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
  const file = path.join(root, "restart.db")
  const llm = yield* Layer.build(TestLLM.layer({ fallback: TestLLM.text("ok", "ok") }))
  yield* Effect.promise(async () => {
    await mkdir(path.join(project, ".opencode", "plugins"), { recursive: true })
    await Bun.write(
      path.join(project, ".opencode", "plugins", "probe.ts"),
      'export default { id: "awaited-probe", setup: async (ctx) => { globalThis.awaitedProbe = ctx.session } }',
    )
  })
  yield* Effect.addFinalizer(() => Effect.sync(() => delete probe.awaitedProbe))
  /** Each request the provider got: the session it came from, by the tag in its first prompt, and its messages. */
  const asked: { readonly from: string; readonly all: string }[] = []
  let restarts = 0
  let calls = 0
  yield* Context.get(llm, TestLLM.Test).serve((request) => {
    const all = JSON.stringify(request.messages)
    const last = JSON.stringify(request.messages.at(-1) ?? "")
    asked.push({ from: /\[session:(\w+)\]/.exec(all)?.[1] ?? "unknown", all })
    const child = /spawn (\w+) to (.+?)"/.exec(last)
    if (child)
      return TestLLM.toolCall("call-" + calls++, "subagent", {
        agent: "general",
        description: child[1]!,
        prompt: as(child[1]!, child[2]!),
      })
    // A held turn is still running when the first server stops.
    if (last.includes("hold the turn") && restarts === 0) return Stream.never
    const command = /start (job-\d+)/.exec(last)
    if (command && !last.includes("<background-result"))
      return TestLLM.toolCall("call-" + calls++, "shell", { command: "sleep 600 # " + command[1], background: true })
    return TestLLM.text("ok", "ok")
  })

  const start = Effect.gen(function* () {
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(
        LayerNode.group([
          PersistentPty.node,
          Shell.daemonNode,
          Session.node,
          LocationServiceMap.node,
          SessionRestart.node,
          KV.node,
          Database.node,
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
    return { context, scope, sessions: Context.get(context, Session.Service) }
  })
  let server = yield* start

  /** The project's plugins are up, the probe with them: its session API. */
  const plugin = Effect.gen(function* () {
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(
      Effect.provide(
        Context.get(server.context, LocationServiceMap.Service).get(
          Location.Ref.make({ directory: AbsolutePath.make(project) }),
        ),
      ),
    )
    const api = probe.awaitedProbe
    if (!api) return yield* Effect.die(new Error("the probe plugin was not loaded"))
    return api
  })

  const open = (options?: { readonly id?: Session.ID; readonly parentID?: Session.ID }) =>
    Effect.gen(function* () {
      const session = yield* server.sessions.create({
        ...(options?.id ? { id: options.id } : {}),
        // Named, so the provider is asked for no title.
        title: "awaited",
        ...(options?.parentID
          ? { parentID: options.parentID }
          : { location: { directory: AbsolutePath.make(project) } }),
        agent: Agent.ID.make("build"),
        model: Model.Ref.make({ id: Model.ID.make("restart"), providerID: Provider.ID.make("test") }),
      })
      yield* plugin
      return session.id
    })
  const say = (sessionID: Session.ID, text: string) => server.sessions.prompt({ sessionID, text })
  /** A prompt, or a notice, and the turn it starts, to the session's idle. */
  const turn = (sessionID: Session.ID, text: string) =>
    say(sessionID, text).pipe(Effect.andThen(Effect.suspend(() => server.sessions.wait(sessionID))))
  const notice = (sessionID: Session.ID, text: string) =>
    server.sessions
      .synthetic({ sessionID, text })
      .pipe(Effect.andThen(Effect.suspend(() => server.sessions.wait(sessionID))))
  const from = (name: string, since: number) => asked.slice(since).filter((request) => request.from === name)

  /** A child `parent` spawned with `task`, its first turn over. */
  const spawn = (parent: Session.ID, name: string, task: string) =>
    Effect.gen(function* () {
      const known = new Set((yield* server.sessions.descendants(parent)).map((session) => session.id))
      yield* turn(parent, "spawn " + name + " to " + task)
      yield* until(name + " asks", () => from(name, 0).length > 0)
      const child = (yield* server.sessions.descendants(parent)).find((session) => !known.has(session.id))!.id
      yield* server.sessions.wait(child)
      return child
    })
  /** The host gave `child`'s report to its parent. */
  const told = (child: Session.ID) =>
    Effect.gen(function* () {
      const deadline = Date.now() + 20_000
      while ((yield* Context.get(server.context, KV.Service).get(SessionExecution.TOLD + child)) === undefined) {
        if (Date.now() > deadline) return yield* Effect.die(new Error("never reported: " + child))
        yield* Effect.sleep(5)
      }
    })
  /** The parent has `child`'s report up to now, as a server that reported while its shell ran left it. */
  const tell = (child: Session.ID) =>
    Effect.gen(function* () {
      const newest = yield* Context.get(server.context, Database.Service)
        .db.select({ seq: max(SessionMessageTable.seq) })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, child))
        .get()
        .pipe(Effect.orDie)
      yield* Context.get(server.context, KV.Service).set(SessionExecution.TOLD + child, newest!.seq!)
    })
  /** The session's running background command, by its job row. */
  const shell = (sessionID: Session.ID) =>
    Effect.gen(function* () {
      const row = yield* Context.get(server.context, Database.Service)
        .db.select({ recovery: JobTable.recovery, startedAt: JobTable.time_created })
        .from(JobTable)
        .where(and(eq(JobTable.session_id, sessionID), eq(JobTable.kind, "shell")))
        .get()
        .pipe(Effect.orDie)
      if (row?.recovery.kind !== "shell") return yield* Effect.die(new Error("no shell of " + sessionID))
      return { shellID: row.recovery.shellID as string, startedAt: row.startedAt }
    })

  /** Stops the server, its commands with it, and starts the next one. Its restart sweep is `sweep`. */
  const restart = Effect.gen(function* () {
    yield* Scope.close(server.scope, Exit.void)
    daemon.processes.splice(0)
    delete probe.awaitedProbe
    restarts++
    server = yield* start
  })
  const sweep = Effect.suspend(() => Context.get(server.context, SessionRestart.Service).resumeSuspendedSessions)

  return { asked, plugin, open, say, turn, notice, from, spawn, told, tell, shell, restart, sweep }
})

type World = Effect.Success<typeof world>

/** One session of the law: what brings it to the restart, and what the plugin must read of it there. */
type History = {
  readonly name: string
  readonly make: (world: World, parent: Session.ID) => Effect.Effect<Session.ID, unknown, Scope.Scope>
  readonly owner: RestartWake.Killed["owner"]
  readonly wakes: boolean
}

/** A child with a running command, which its parent was already told of. */
const reported = (world: World, parent: Session.ID, name: string) =>
  Effect.gen(function* () {
    const child = yield* world.open({ parentID: parent })
    yield* world.turn(child, as(name, "start job-1"))
    yield* world.tell(child)
    return child
  })

const histories: ReadonlyArray<History> = [
  {
    name: "root",
    make: ({ open, turn }) => open().pipe(Effect.tap((id) => turn(id, as("root", "start job-1")))),
    owner: "root",
    wakes: true,
  },
  {
    name: "earlier",
    make: ({ open, turn }) =>
      open().pipe(
        Effect.tap((id) => turn(id, as("earlier", "start job-1"))),
        Effect.tap((id) => turn(id, "another task")),
      ),
    owner: "root",
    wakes: false,
  },
  {
    // Never reported, yet nobody waits on it: a run hangs under a session it gives no report to.
    name: "run",
    make: ({ open, turn }, parentID) =>
      open({ id: Session.ID.make("ses_aut_awaited_1"), parentID }).pipe(
        Effect.tap((id) => turn(id, as("run", "start job-1"))),
        Effect.tap((id) => turn(id, "another task")),
      ),
    owner: "root",
    wakes: false,
  },
  {
    name: "waited",
    make: ({ spawn }, parent) => spawn(parent, "waited", "start job-1"),
    owner: "owing",
    wakes: true,
  },
  {
    name: "never",
    make: ({ open, turn }, parentID) =>
      open({ parentID }).pipe(
        Effect.tap((id) => turn(id, as("never", "start job-1"))),
        Effect.tap((id) => turn(id, "another task")),
      ),
    owner: "owing",
    wakes: true,
  },
  {
    name: "reported",
    make: (world, parent) => reported(world, parent, "reported"),
    owner: "reported",
    wakes: false,
  },
  {
    name: "tasked",
    make: (world, parent) => reported(world, parent, "tasked").pipe(Effect.tap((id) => world.turn(id, "another task"))),
    owner: "owing",
    wakes: true,
  },
  {
    // Its report came from the host itself; a watch's notice then had it start the command.
    name: "noticed",
    make: ({ spawn, told, notice }, parent) =>
      spawn(parent, "noticed", "say hi").pipe(
        Effect.tap(told),
        Effect.tap((id) => notice(id, "a watch fired: start job-1")),
      ),
    owner: "reported",
    wakes: false,
  },
]

describe("ctx.session.awaited", () => {
  it.live(
    "answers a plugin what the restart sweep then does",
    () =>
      Effect.gen(function* () {
        const app = yield* world
        const parent = yield* app.open()
        yield* app.turn(parent, as("parent", "hello"))
        const sessions = new Map<string, { id: Session.ID; shellID: string; startedAt: number }>()
        for (const history of histories) {
          const id = yield* history.make(app, parent)
          sessions.set(history.name, { id, ...(yield* app.shell(id)) })
        }
        const busy = yield* app.open()
        yield* app.say(busy, as("busy", "hold the turn"))
        yield* until("busy is mid-turn", () => app.from("busy", 0).length > 0)

        yield* app.restart
        const api = yield* app.plugin
        const read = (id: Session.ID) => Effect.promise(() => api.awaited({ sessionID: id }))
        const before = new Map<string, Effect.Success<ReturnType<typeof read>>>()
        for (const [name, { id }] of sessions) before.set(name, yield* read(id))
        const cut = yield* read(busy)
        const since = app.asked.length
        expect(Object.fromEntries([...before].map(([name, answer]) => [name, answer.owner]))).toEqual(
          Object.fromEntries(histories.map((history) => [history.name, history.owner])),
        )
        for (const answer of before.values())
          expect(answer).toMatchObject({ claimed: false, notices: [], commands: [] })
        expect(cut).toEqual({ owner: "root", askedAt: expect.any(Number), claimed: true, notices: [], commands: [] })

        yield* app.sweep
        for (const history of histories.filter((history) => history.wakes))
          yield* until(history.name + " is woken", () => app.from(history.name, since).length > 0)
        yield* until("busy goes on", () => app.from("busy", since).length > 0)
        yield* Effect.sleep(QUIET)

        const woken = Object.fromEntries(histories.map(({ name }) => [name, app.from(name, since).length > 0]))
        // The sweep's own rule over the plugin's answers gives the turns the sweep started.
        expect(woken).toEqual(
          Object.fromEntries(
            [...before].map(([name, answer]) => [
              name,
              RestartWake.isAwaited({
                owner: answer.owner,
                askedAt: answer.askedAt,
                background: true,
                detached: false,
                cancelClears: true,
                startedAt: sessions.get(name)!.startedAt,
              }),
            ]),
          ),
        )
        expect(woken).toEqual(Object.fromEntries(histories.map(({ name, wakes }) => [name, wakes])))
        // The claimed one goes on with its cut turn. So does, unclaimed, the child whose subagent job still runs: the
        // sweep resumes it by that row, and the plugin reads it as owing.
        const resumed = ["busy", ...sessions.keys()].filter((name) =>
          app.from(name, since).some((request) => request.all.includes("The server restarted while you were working")),
        )
        expect(resumed).toEqual(["busy", "waited"])
        // Asked after the sweep, an idle session answers the same, and names the command whose notice waits.
        for (const { name } of histories.filter((history) => !history.wakes)) {
          const { id, shellID } = sessions.get(name)!
          // The restart ended it: no later notice tells its end.
          const commands = [{ shellID, state: "cancelled" as const, endFollows: false }]
          expect(yield* read(id)).toEqual({ ...before.get(name)!, notices: [shellID], commands })
        }
      }),
    60_000,
  )

  it.live(
    "names the command whose notice waits in a reported child, until its next turn takes it",
    () =>
      Effect.gen(function* () {
        const app = yield* world
        const parent = yield* app.open()
        yield* app.turn(parent, as("parent", "hello"))
        const child = yield* reported(app, parent, "reported")
        const { shellID } = yield* app.shell(child)
        yield* app.restart
        yield* app.sweep
        const api = yield* app.plugin
        const read = Effect.promise(() => api.awaited({ sessionID: child }))
        expect(yield* read).toMatchObject({
          owner: "reported",
          notices: [shellID],
          commands: [{ shellID, state: "cancelled", endFollows: false }],
        })
        yield* app.turn(child, "what next")
        expect((yield* read).notices).toEqual([])
      }),
    60_000,
  )

  it.live("fails for an unknown session as get does", () =>
    Effect.gen(function* () {
      const app = yield* world
      yield* app.open()
      const api = yield* app.plugin
      const sessionID = Session.ID.make("ses_unknown")
      const failure = (call: () => Promise<unknown>) =>
        Effect.promise(() =>
          call().then(
            () => "answered",
            (error: unknown) => error,
          ),
        )
      const get = yield* failure(() => api.get({ sessionID }))
      expect(get).toMatchObject({ _tag: "SessionNotFoundError", sessionID })
      expect(yield* failure(() => api.awaited({ sessionID }))).toEqual(get)
    }),
  )
})
