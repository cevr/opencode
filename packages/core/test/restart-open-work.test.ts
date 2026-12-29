// The law of a server restart (session-restart-open-work/RestartOpenWork.tla), on the whole app: a restart starts a turn
// only in a session whose work is still open. Each test runs a server on a scratch data folder with a scripted
// provider, stops it, starts the next one on the same folder and database file, and counts every request the provider
// gets from each session after the restart.
//
// The states a restart finds a session in: (a) mid-turn, (b) idle, waiting on a running subagent, (c) idle, its
// background command handed over alive, (d) idle, waiting on a command the restart killed, (e) idle with an alarm set,
// (f) idle with nothing open, (g) idle with a hand-back written but not read, (h) idle, a killed command that nothing
// waits on: an earlier task's, or a detached one (its call says the command is not waited for).
import { describe, expect } from "bun:test"
import { copyFile, rm } from "node:fs/promises"
import path from "path"
import { eq, sql } from "drizzle-orm"
import { Context, Effect, Exit, Layer, Scope, Stream } from "effect"
import { AI } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "../../ai/test/lib/testing"
import { languageModel } from "../../ai/test/lib/model"
import { Agent } from "@opencode/core/agent"
import { Automation } from "@opencode/core/automation"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Environment } from "@opencode/core/environment/index"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { JobTable } from "@opencode/core/job/sql"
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
import { SessionTable } from "@opencode/core/session/sql"
import { Shell } from "@opencode/core/shell"
import { ID as ShellID } from "@opencode/schema/shell"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { recordingEnvironmentLayer } from "./fixture/environment"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { fakeDaemon } from "./fixture/persistent-pty-daemon"
import { started } from "./fixture/started-command"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"

const it = testEffect(tempGlobalLayer)

/** How long a session that must stay idle is watched, once the sweep is over and the mid-turn session has gone on. */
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

/** One request the provider got: the session it came from, by the tag in its first prompt, and its messages. */
type Asked = { readonly from: string; readonly last: string; readonly all: string }

/** What the first prompt of session `name` says, so its requests are told apart. */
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
  const asked: Asked[] = []
  let restarts = 0
  let calls = 0
  /** Sessions whose answers take a while, as a real provider's do. */
  const slow = new Set<string>()
  yield* Context.get(llm, TestLLM.Test).serve((request) => {
    const all = JSON.stringify(request.messages)
    const last = JSON.stringify(request.messages.at(-1) ?? "")
    const from = /\[session:(\w+)\]/.exec(all)?.[1] ?? "unknown"
    asked.push({ from, last, all })
    const child = /spawn a child to (.+?)"/.exec(last)
    if (child)
      return TestLLM.toolCall("call-" + calls++, "subagent", {
        agent: "general",
        description: "restart child",
        prompt: as("child", child[1]!),
      })
    // A held turn is still running when the first server stops.
    if (last.includes("hold the turn") && restarts === 0) return Stream.never
    const command = /start (job-\d+)( detached)?/.exec(last)
    if (command)
      return TestLLM.toolCall("call-" + calls++, "shell", {
        command: "sleep 600 # " + command[1],
        background: true,
        ...(command[2] ? { detached: true } : {}),
      })
    const answer = TestLLM.text("ok", "ok")
    return slow.has(from)
      ? Stream.unwrap(Effect.sleep("1 second").pipe(Effect.as(Stream.fromIterable(answer))))
      : answer
  })

  const start = Effect.gen(function* () {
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
          Automation.node,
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

  const open = Effect.gen(function* () {
    const session = yield* server.sessions.create({
      // Named, so the provider is asked for no title.
      title: "restart",
      location: { directory: AbsolutePath.make(project) },
      agent: Agent.ID.make("build"),
      model: Model.Ref.make({ id: Model.ID.make("restart"), providerID: Provider.ID.make("test") }),
    })
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(
      Effect.provide(Context.get(server.context, LocationServiceMap.Service).get(session.location)),
    )
    return session.id
  })
  const say = (sessionID: Session.ID, text: string) => server.sessions.prompt({ sessionID, text })
  /** A prompt and the turns it starts, to the session's idle. */
  const turn = (sessionID: Session.ID, text: string) =>
    say(sessionID, text).pipe(Effect.andThen(Effect.suspend(() => server.sessions.wait(sessionID))))
  const from = (name: string, since: number) => asked.slice(since).filter((request) => request.from === name)

  /** A session mid-turn at the restart (a). Its continued turn shows the sweep is over and turns can start. */
  const midTurn = (name: string) =>
    Effect.gen(function* () {
      const id = yield* open
      yield* say(id, as(name, "hold the turn"))
      yield* until(name + " is mid-turn", () => from(name, 0).length > 0)
      return id
    })

  /**
   * Stops the server and starts the next one, as an install does, then runs its restart sweep. `handoff` keeps the
   * background commands running; without it they die with the server. Returns the requests so far, to count from.
   */
  const restart = (options?: { readonly handoff?: boolean; readonly between?: Effect.Effect<void> }) =>
    Effect.gen(function* () {
      if (options?.handoff) expect(yield* Context.get(server.context, PersistentPty.Service).handoff()).not.toBeNull()
      yield* Scope.close(server.scope, Exit.void)
      if (!options?.handoff) {
        for (const id of daemon.trap) daemon.exit(id, null, "SIGKILL")
        expect(daemon.processes.every((command) => command.lifecycle.status === "exited")).toBe(true)
        daemon.processes.splice(0)
      }
      if (options?.between) yield* options.between
      restarts++
      const since = asked.length
      server = yield* start
      yield* Context.get(server.context, SessionRestart.Service).resumeSuspendedSessions
      return since
    })

  /**
   * The server and the process daemon are killed outright, then the next server starts and sweeps: the database is as it
   * was at that moment, with nothing of a teardown in it.
   */
  const crash = Effect.gen(function* () {
    const saved = path.join(root, "crashed.db")
    yield* Context.get(server.context, Database.Service)
      .db.run(sql`VACUUM INTO ${saved}`)
      .pipe(Effect.orDie)
    yield* Scope.close(server.scope, Exit.void)
    yield* Effect.promise(() => Promise.all(["", "-wal", "-shm"].map((end) => rm(file + end, { force: true }))))
    yield* Effect.promise(() => copyFile(saved, file))
    yield* Effect.promise(() => rm(saved))
    daemon.processes.splice(0)
    restarts++
    const since = asked.length
    server = yield* start
    yield* Context.get(server.context, SessionRestart.Service).resumeSuspendedSessions
    return since
  })

  /** From the next start on, a plugin writes `text` to the session as soon as its project's plugins load. */
  const letter = (sessionID: Session.ID, text: string) =>
    Effect.promise(() =>
      Bun.write(
        path.join(project, ".opencode/plugins/letter.ts"),
        `export default {
          id: "letter",
          setup(ctx) {
            void ctx.session.synthetic(${JSON.stringify({ sessionID, text })})
          },
        }`,
      ),
    )
  const noLetter = Effect.promise(() => rm(path.join(project, ".opencode/plugins/letter.ts")))

  /** Begins to kill the session's command, which takes its time to end. */
  const killing = (sessionID: Session.ID) =>
    Effect.gen(function* () {
      const command = daemon.processes[0]!
      daemon.trap.add(command.id)
      const session = yield* server.sessions.get(sessionID)
      yield* Shell.Service.use((shell) => shell.kill(ShellID.make(String(command.pipe!.metadata.id)))).pipe(
        Effect.provide(Context.get(server.context, LocationServiceMap.Service).get(session.location)),
        Effect.forkIn(server.scope),
      )
      yield* until("the kill is sent", () => command.pipe!.metadata.stopReason !== undefined)
    })

  /** The session is in a turn that does not end before the restart. */
  const hold = (sessionID: Session.ID) =>
    Effect.gen(function* () {
      const since = asked.length
      yield* server.sessions.synthetic({ sessionID, text: "hold the turn" })
      yield* until("the turn is held", () => asked.length > since)
    })

  /** Requests per session since `since`, once `busy` (if any) went on and nothing more came for a while. */
  const counts = (since: number, names: ReadonlyArray<string>, busy?: string) =>
    Effect.gen(function* () {
      if (busy) yield* until(busy + " goes on after the restart", () => from(busy, since).length > 0)
      yield* Effect.sleep(QUIET)
      return Object.fromEntries(names.map((name) => [name, from(name, since).length]))
    })

  /** The end notices of `tag`'s command in the session's history. */
  const notices = (sessionID: Session.ID, tag: string) =>
    Effect.suspend(() => server.sessions.context(sessionID)).pipe(
      Effect.map((messages) =>
        messages.flatMap((message) =>
          message.type === "synthetic" && message.text.includes("# " + tag + '"') ? [message.text] : [],
        ),
      ),
    )
  /** The reports of its children in the session's history. */
  const reports = (sessionID: Session.ID) =>
    Effect.suspend(() => server.sessions.context(sessionID)).pipe(
      Effect.map((messages) =>
        messages.flatMap((message) =>
          message.type === "synthetic" && message.metadata?.source === "subagent" ? [message.text] : [],
        ),
      ),
    )
  /** An idle session whose child runs `task`; the child's first request came. */
  const parentOf = (task: string) =>
    Effect.gen(function* () {
      const parent = yield* open
      yield* turn(parent, as("parent", "spawn a child to " + task))
      yield* until("the child asks", () => from("child", 0).length > 0)
      const child = (yield* server.sessions.descendants(parent))[0]!.id
      return { parent, child }
    })
  /** The database, opened with no server running. */
  const stored = <A, Error>(use: (db: Database.Interface["db"]) => Effect.Effect<A, Error>) =>
    Database.Service.use(({ db }) => use(db)).pipe(
      Effect.provide(Database.layer({ path: file }).pipe(Layer.provide(global))),
      Effect.orDie,
    )
  const alarm = (sessionID: Session.ID, at: number, prompt: string) =>
    Effect.suspend(() =>
      Context.get(server.context, Automation.Service).create({
        sessionID,
        name: "alarm",
        trigger: { type: "at", at: new Date(at).toISOString() },
        action: { type: "prompt", prompt },
      }),
    )
  /** Fires alarms as the server process does, for as long as this server runs. */
  const runAlarms = Effect.suspend(() =>
    Context.get(server.context, Automation.Service).run.pipe(
      Effect.provide(server.context),
      Effect.forkIn(server.scope),
    ),
  )
  const wait = (sessionID: Session.ID) => Effect.suspend(() => server.sessions.wait(sessionID))

  return {
    daemon,
    open,
    turn,
    midTurn,
    restart,
    crash,
    letter,
    noLetter,
    killing,
    hold,
    slow,
    counts,
    from,
    notices,
    reports,
    parentOf,
    stored,
    alarm,
    runAlarms,
    wait,
  }
})

describe("a server restart starts turns only where work is open", () => {
  // Law 1, state (h).
  it.live("starts no turn in an idle session for a killed command nothing waits on", () =>
    Effect.gen(function* () {
      const { open, turn, midTurn, restart, counts } = yield* world
      const earlier = yield* open
      yield* turn(earlier, as("earlier", "start job-1"))
      yield* turn(earlier, "another task")
      const detached = yield* open
      yield* turn(detached, as("detached", "start job-2 detached"))
      yield* midTurn("busy")

      const since = yield* restart()
      expect(yield* counts(since, ["earlier", "detached", "busy"], "busy")).toEqual({
        earlier: 0,
        detached: 0,
        busy: 1,
      })
    }),
  )

  // Law 1, state (f), and law 4, state (a).
  it.live("starts no turn in an idle session with nothing open, and goes on with a cut turn once", () =>
    Effect.gen(function* () {
      const { open, turn, midTurn, restart, counts, from } = yield* world
      const idle = yield* open
      yield* turn(idle, as("idle", "hello"))
      yield* midTurn("busy")

      const since = yield* restart()
      expect(yield* counts(since, ["idle", "busy"], "busy")).toEqual({ idle: 0, busy: 1 })
      expect(from("busy", since)[0]!.all).toContain("The server restarted while you were working")
      const again = yield* restart()
      expect(yield* counts(again, ["idle", "busy"])).toEqual({ idle: 0, busy: 0 })
    }),
  )

  // Law 3, state (h): not lost, only not a turn's cause.
  it.live("tells a killed command nothing waits on at its session's next prompt, once", () =>
    Effect.gen(function* () {
      const { open, turn, midTurn, restart, counts, from, notices } = yield* world
      const earlier = yield* open
      yield* turn(earlier, as("earlier", "start job-1"))
      yield* turn(earlier, "another task")
      yield* midTurn("busy")

      const since = yield* restart()
      const atRestart = (yield* counts(since, ["earlier"], "busy")).earlier
      yield* turn(earlier, "a third task")
      const next = from("earlier", since).slice(atRestart)
      const again = yield* restart()
      const atSecondRestart = (yield* counts(again, ["earlier"])).earlier
      yield* turn(earlier, "a fourth task")

      expect({ atRestart, nextTurn: next.length, atSecondRestart }).toEqual({
        atRestart: 0,
        nextTurn: 1,
        atSecondRestart: 0,
      })
      expect(next[0]!.all).toContain("Command cancelled because the server restarted")
      expect(next[0]!.all).toContain("a third task")
      expect(yield* notices(earlier, "job-1")).toHaveLength(1)
    }),
  )

  // Law 3, state (h) with (e): whoever starts the next turn, it tells the command.
  it.live("tells a killed command nothing waits on in the turn an alarm starts, with no turn before it", () =>
    Effect.gen(function* () {
      const { open, turn, restart, counts, from, notices, alarm, runAlarms, wait } = yield* world
      const earlier = yield* open
      yield* turn(earlier, as("earlier", "start job-1"))
      yield* turn(earlier, "another task")
      const due = Date.now() + 5_000
      yield* alarm(earlier, due, "the alarm rang")

      const since = yield* restart()
      yield* runAlarms
      const atRestart = (yield* counts(since, ["earlier"])).earlier
      expect(Date.now()).toBeLessThan(due)
      while (from("earlier", since).length === atRestart && Date.now() < due + 10_000) yield* Effect.sleep(20)
      yield* wait(earlier)
      const next = from("earlier", since).slice(atRestart)

      expect({ atRestart, alarmTurn: next.length }).toEqual({ atRestart: 0, alarmTurn: 1 })
      expect(next[0]!.all).toContain("the alarm rang")
      expect(next[0]!.all).toContain("Command cancelled because the server restarted")
      expect(yield* notices(earlier, "job-1")).toHaveLength(1)
    }),
  )

  // Law 2, state (c), for a command of the newest task and one of an earlier task.
  it.live("watches a command that lives past two restarts, and its end alone starts one turn", () =>
    Effect.gen(function* () {
      const { daemon, open, turn, restart, counts, from, notices, wait } = yield* world
      const newest = yield* open
      yield* turn(newest, as("newest", "start job-1"))
      const earlier = yield* open
      yield* turn(earlier, as("earlier", "start job-2"))
      yield* turn(earlier, "another task")

      const since = yield* restart({ handoff: true })
      expect(yield* counts(since, ["newest", "earlier"])).toEqual({ newest: 0, earlier: 0 })
      const again = yield* restart({ handoff: true })
      expect(yield* counts(again, ["newest", "earlier"])).toEqual({ newest: 0, earlier: 0 })
      expect(daemon.processes.map((command) => command.lifecycle.status)).toEqual(["running", "running"])

      for (const command of daemon.processes) daemon.exit(command.id, 0)
      yield* until("both ends reach the provider", () =>
        ["newest", "earlier"].every((name) => from(name, again).length > 0),
      )
      expect(yield* counts(again, ["newest", "earlier"])).toEqual({ newest: 1, earlier: 1 })
      for (const [session, tag] of [
        [newest, "job-1"],
        [earlier, "job-2"],
      ] as const) {
        yield* wait(session)
        const told = yield* notices(session, tag)
        expect(told).toHaveLength(1)
        expect(told[0]).toContain('state="completed"')
      }
    }),
  )

  // Law 3, state (d): the parent waits on the child, whose report the host withholds for the command.
  it.live("starts one turn in a child waiting on a killed command, and its report one in its parent", () =>
    Effect.gen(function* () {
      const { daemon, parentOf, restart, counts, from, notices, reports, wait } = yield* world
      const { parent, child } = yield* parentOf("start job-1")
      yield* until("the command runs", () => daemon.processes.length === 1)
      yield* wait(child)
      yield* wait(parent)
      expect(yield* reports(parent)).toEqual([])

      const since = yield* restart()
      yield* until("the parent hears its child", () => from("parent", since).length > 0)
      expect(yield* counts(since, ["child", "parent"])).toEqual({ child: 1, parent: 1 })
      expect(from("child", since)[0]!.last).toContain("Command cancelled because the server restarted")
      expect(yield* notices(child, "job-1")).toHaveLength(1)
      expect(yield* reports(parent)).toHaveLength(1)

      const again = yield* restart()
      expect(yield* counts(again, ["child", "parent"])).toEqual({ child: 0, parent: 0 })
    }),
  )

  // Law 3, state (d), then law 1 for the child that reported. The sweep loads the project's plugins to word the notice of
  // the cut command, and one of them writes to the child then, before the sweep has come to the child: that is part of
  // the child's one turn, whose report settles the job the restart found.
  for (const how of ["service restart", "crash"] as const)
    for (const cell of ["waited on its command", "was killing its command", "was in its turn"] as const)
      it.live(`starts a child that reported after a ${how} no more at the next: it ${cell}`, () =>
        Effect.gen(function* () {
          const w = yield* world
          const { parent, child } = yield* w.parentOf("start job-1")
          yield* until("the command runs", () => w.daemon.processes.length === 1)
          yield* w.wait(child)
          yield* w.wait(parent)
          if (cell === "was killing its command") yield* w.killing(child)
          if (cell === "was in its turn") yield* w.hold(child)
          yield* w.letter(child, "the cell was lost")
          w.slow.add("child")

          const since = yield* how === "crash" ? w.crash : w.restart()
          yield* until("the parent hears its child", () => w.from("parent", since).length > 0)
          const first = yield* w.counts(since, ["child", "parent"])
          const turn = w.from("child", since)[0]!.all
          yield* w.noLetter
          const later: Record<string, number>[] = []
          for (const _ of [0, 1]) {
            const again = yield* w.restart()
            yield* Effect.sleep(1_000)
            later.push(yield* w.counts(again, ["child", "parent"]))
          }
          expect({ first, later }).toEqual({
            first: { child: 1, parent: 1 },
            later: [
              { child: 0, parent: 0 },
              { child: 0, parent: 0 },
            ],
          })
          expect(yield* w.reports(parent)).toHaveLength(1)
          expect(turn.includes("The server restarted while you were working")).toBe(true)
          expect(turn.includes("the cell was lost")).toBe(true)
          expect(turn.includes("Command cancelled because the server restarted")).toBe(true)
        }),
      )

  // Laws 1, 3 and 5 for a subagent that is both told of its command and recovered: the command outlived its server and
  // daemon, and the letter of the plugin that waited on it comes while the sweep has done neither yet.
  for (const how of ["service restart", "crash"] as const)
    it.live(`gives an owing subagent whose command outlives a ${how} one turn with notice and letter, then none`, () =>
      Effect.gen(function* () {
        const w = yield* world
        const command = yield* started("exec sleep 60")
        w.daemon.born.pid = command.pid
        const { parent, child } = yield* w.parentOf("start job-1")
        yield* until("the command runs", () => w.daemon.processes.length === 1)
        yield* w.wait(child)
        yield* w.wait(parent)
        expect(yield* w.reports(parent)).toEqual([])
        yield* w.letter(child, "the cell was lost")
        w.slow.add("child")

        const since = yield* how === "crash" ? w.crash : w.restart()
        yield* until("the parent hears its child", () => w.from("parent", since).length > 0)
        const first = yield* w.counts(since, ["child", "parent"])
        const turn = w.from("child", since)[0]!.all
        yield* w.noLetter
        const again = yield* w.restart()
        yield* Effect.sleep(1_000)
        expect({ first, second: yield* w.counts(again, ["child", "parent"]) }).toEqual({
          first: { child: 1, parent: 1 },
          second: { child: 0, parent: 0 },
        })
        expect(turn.includes("the cell was lost")).toBe(true)
        expect(turn.includes(`still running under pid ${command.pid} `)).toBe(true)
        expect(yield* w.reports(parent)).toHaveLength(1)
        expect(yield* w.notices(child, "job-1")).toHaveLength(1)
      }),
    )

  // Laws 1 and 3 for a subagent that is only recovered: it has no command, and the plugins load for another session's.
  it.live("starts a cut subagent once when a plugin writes to it before the sweep reaches it, then none", () =>
    Effect.gen(function* () {
      const w = yield* world
      const other = yield* w.open
      yield* w.turn(other, as("other", "start job-1"))
      const { parent, child } = yield* w.parentOf("hold the turn")
      yield* w.letter(child, "the cell was lost")
      w.slow.add("child")

      const since = yield* w.restart()
      yield* until("the parent hears its child", () => w.from("parent", since).length > 0)
      const first = yield* w.counts(since, ["child", "parent"])
      const turn = w.from("child", since)[0]!.all
      yield* w.noLetter
      const again = yield* w.restart()
      expect({ first, second: yield* w.counts(again, ["child", "parent"]) }).toEqual({
        first: { child: 1, parent: 1 },
        second: { child: 0, parent: 0 },
      })
      expect(turn.includes("the cell was lost")).toBe(true)
      expect(turn.includes("The server restarted while you were working")).toBe(true)
      expect(yield* w.reports(parent)).toHaveLength(1)
    }),
  )

  // Law 4, state (b).
  it.live("goes on with a cut subagent, whose report starts one turn in its idle parent", () =>
    Effect.gen(function* () {
      const { parentOf, restart, counts, from, reports } = yield* world
      const { parent } = yield* parentOf("hold the turn")

      const since = yield* restart()
      yield* until("the parent hears its child", () => from("parent", since).length > 0)
      expect(yield* counts(since, ["child", "parent"])).toEqual({ child: 1, parent: 1 })
      expect(yield* reports(parent)).toHaveLength(1)
    }),
  )

  // Law 4, state (e).
  it.live("starts no turn for a pending alarm at the restart, and one when it is due", () =>
    Effect.gen(function* () {
      const { open, turn, restart, counts, from, alarm, runAlarms, wait } = yield* world
      const session = yield* open
      yield* turn(session, as("alarmed", "hello"))
      const due = Date.now() + 5_000
      yield* alarm(session, due, "the alarm rang")

      const since = yield* restart()
      yield* runAlarms
      expect(yield* counts(since, ["alarmed"])).toEqual({ alarmed: 0 })
      expect(Date.now()).toBeLessThan(due)
      yield* until("the alarm reaches the provider", () => from("alarmed", since).length > 0)
      yield* wait(session)
      expect(yield* counts(since, ["alarmed"])).toEqual({ alarmed: 1 })
      expect(from("alarmed", since)[0]!.last).toContain("the alarm rang")
    }),
  )

  // Law 4, state (g): the server stopped between the write that settled the child and the report's delivery. That write
  // is made here, with no server running: the row holds the result and the child's claim is released.
  it.live("delivers a hand-back written but not read before the restart to its idle parent once", () =>
    Effect.gen(function* () {
      const { parentOf, restart, counts, from, reports, stored } = yield* world
      const { parent, child } = yield* parentOf("hold the turn")

      const since = yield* restart({
        between: stored((db) =>
          Effect.gen(function* () {
            yield* db
              .update(JobTable)
              .set({ status: "completed", output: "the hand-back" })
              .where(eq(JobTable.child_session_id, child))
              .run()
            yield* db
              .update(SessionTable)
              .set({ time_suspended: null, doorbell: false })
              .where(eq(SessionTable.id, child))
              .run()
          }),
        ),
      })
      yield* until("the parent hears its child", () => from("parent", since).length > 0)
      expect(yield* counts(since, ["child", "parent"])).toEqual({ child: 0, parent: 1 })
      expect(from("parent", since)[0]!.last).toContain("the hand-back")
      const again = yield* restart()
      expect(yield* counts(again, ["child", "parent"])).toEqual({ child: 0, parent: 0 })
      expect(yield* reports(parent)).toHaveLength(1)
    }),
  )
})
