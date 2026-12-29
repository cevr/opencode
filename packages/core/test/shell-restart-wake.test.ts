// Fork feature (shell-restart-wake), through the whole app: background shell commands across a restart that did not
// hand them over (a reboot, a crash, a service stop). The next server tells each owning session the command was
// cancelled, and wakes it, once, as the command's own end notice would have. A command that survived by handoff wakes
// its session at its real end; one the agent killed before the restart wakes nobody.
import { describe, expect } from "bun:test"
import path from "path"
import { Clock, Context, Effect, Exit, Fiber, identity, Latch, Layer, Schedule, Schema, Scope, Stream } from "effect"
import type { ChildProcess } from "effect/process"
import { TestClock } from "effect/testing"
import { eq, sql } from "drizzle-orm"
import { AI } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "../../ai/test/lib/testing"
import { languageModel } from "../../ai/test/lib/model"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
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
import { Shell } from "@opencode/core/shell"
import { ID as ShellID } from "@opencode/schema/shell"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { KV } from "@opencode/core/kv"
import { SessionExecution } from "@opencode/core/session/execution"
import { Tool } from "@opencode/core/tool"
import { Environment } from "@opencode/core/environment/index"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { fakeDaemon } from "./fixture/persistent-pty-daemon"
import { recordingEnvironmentLayer } from "./fixture/environment"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { started } from "./fixture/started-command"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"

const it = testEffect(tempGlobalLayer)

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

// The pieces both servers share: the process daemon, the data directory, the database and the scripted model.
const world = Effect.gen(function* () {
  const daemon = yield* fakeDaemon()
  const root = (yield* tmpdirScoped()).path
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
  const database = yield* Layer.build(Database.layer())
  const llm = yield* Layer.build(TestLLM.layer({ fallback: TestLLM.text("Done", "done") }))
  const project = (yield* tmpdirScoped()).path
  const spawns: ChildProcess.Command[] = []
  const server = (scope: Scope.Scope) =>
    Layer.buildWithScope(
      AppNodeBuilder.build(
        LayerNode.group([
          PersistentPty.node,
          Shell.daemonNode,
          Session.node,
          LocationServiceMap.node,
          SessionExecution.node,
          SessionRestart.node,
          KV.node,
          Job.node,
        ]),
        [
          Global.node.replace(global),
          Database.node.replace(Layer.succeedContext(database)),
          LayerNodePlatform.aiClient.replace(Layer.succeedContext(Context.pick(AI.Service)(llm))),
          PersistentPty.node.replace(PersistentPty.configured(daemon.options)),
          Environment.node.replace(recordingEnvironmentLayer(spawns)),
          Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
          Watcher.node.replace(Watcher.configured({ enabled: false })),
          offlineModels,
          model,
        ],
      ),
      scope,
    )
  const open = (one: Effect.Success<ReturnType<typeof server>>, permissions?: Permission.Ruleset) =>
    Effect.gen(function* () {
      const session = yield* Context.get(one, Session.Service).create({
        location: { directory: AbsolutePath.make(project) },
        agent: Agent.ID.make("build"),
        model: Model.Ref.make({ id: Model.ID.make("restart"), providerID: Provider.ID.make("test") }),
        ...(permissions ? { permissions } : {}),
      })
      yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(
        Effect.provide(Context.get(one, LocationServiceMap.Service).get(session.location)),
      )
      return session
    })
  return { daemon, llm: Context.get(llm, TestLLM.Test), server, open, db: Context.get(database, Database.Service).db }
})

// The last message of a model request, as text.
const last = (request: { readonly messages: ReadonlyArray<unknown> }) => JSON.stringify(request.messages.at(-1) ?? "")
const job = (text: string) => /run (job-\d+)/.exec(text)?.[1]

const until = (check: () => boolean, timeout = 20_000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeout
    while (!check()) {
      if (Date.now() > deadline) return yield* Effect.die(new Error("timed out"))
      yield* Effect.sleep(5)
    }
  })

// A session starts one background command per `run job-N` prompt; the next server's model answers each notice
// request after `hold` ms, counting how many are in flight at once.
const script =
  (state: { inFlight: number; peak: number; notices: string[]; started: number[] }, hold: number) =>
  (request: { readonly tools: ReadonlyArray<{ name: string }>; readonly messages: ReadonlyArray<unknown> }) => {
    const text = last(request)
    const tag = job(text)
    if (tag && request.tools.some((tool) => tool.name === "shell"))
      return TestLLM.toolCall(`call-${tag}`, "shell", { command: `sleep 600 # ${tag}`, background: true })
    if (!text.includes("background-result")) return TestLLM.text("Started", "started")
    state.notices.push(text)
    return Stream.unwrap(
      Effect.gen(function* () {
        state.started.push(Date.now())
        state.inFlight++
        state.peak = Math.max(state.peak, state.inFlight)
        yield* Effect.sleep(hold)
        return Stream.fromIterable(TestLLM.text("Noted", "noted"))
      }),
    ).pipe(Stream.ensuring(Effect.sync(() => void state.inFlight--)))
  }

describe("RestartWake through the whole app", () => {
  it.live("wakes 20 sessions whose background commands a reboot killed, each once, through the usual doorbell", () =>
    Effect.gen(function* () {
      const { daemon, llm, server, open } = yield* world
      const state = { inFlight: 0, peak: 0, notices: [] as string[], started: [] as number[] }
      yield* llm.serve(script(state, 200))

      const first = yield* Scope.make()
      const one = yield* server(first)
      const sessions = Context.get(one, Session.Service)
      const owners = yield* Effect.forEach(
        Array.from({ length: 20 }, (_, index) => index),
        () => open(one),
      )
      yield* Effect.forEach(owners, (session, index) =>
        sessions.prompt({ sessionID: session.id, text: `run job-${index}` }),
      )
      yield* until(() => daemon.processes.length === 20)
      yield* Effect.forEach(owners, (session) => sessions.wait(session.id), { discard: true })

      // No handoff: the shutdown stops the commands, and a reboot's fresh daemon knows none of them.
      yield* Scope.close(first, Exit.void)
      expect(daemon.processes.every((command) => command.lifecycle.status === "exited")).toBe(true)
      daemon.processes.splice(0)
      expect(state.notices).toEqual([])

      const second = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
      const two = yield* server(second)
      const restarted = Context.get(two, Session.Service)
      const sweep = Date.now()
      yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
      yield* until(() => state.notices.length >= 20)
      yield* Effect.forEach(owners, (session) => restarted.wait(session.id), { discard: true })
      const lastWake = Math.max(...state.started) - sweep
      console.log(
        `restart-wake measurement: woken ${state.notices.length}/20, peak concurrent turns ${state.peak}, time to last wake ${lastWake} ms`,
      )

      // Each session got its own cancelled notice in one woken turn, once.
      expect(state.notices).toHaveLength(20)
      for (const [index, session] of owners.entries()) {
        const notices = (yield* restarted.context(session.id)).filter(
          (message) => message.type === "synthetic" && message.metadata?.source === "shell",
        )
        expect(notices).toHaveLength(1)
        const notice = notices[0]
        if (notice?.type !== "synthetic") return yield* Effect.die("no notice")
        expect(notice.metadata).toMatchObject({ state: "cancelled" })
        expect(notice.text).toContain(`job-${index}">`)
        expect(notice.text).toContain("Command cancelled because the server restarted")
        expect(notice.text).toContain("Nothing was rerun")
      }
      // A second restart wakes nobody.
      yield* Scope.close(second, Exit.void)
      const third = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(third, Exit.void))
      const three = yield* server(third)
      yield* Context.get(three, SessionRestart.Service).resumeSuspendedSessions
      yield* Effect.sleep(300)
      expect(state.notices).toHaveLength(20)
    }),
  )

  it.live("wakes nobody for a background command the agent killed before the restart", () =>
    Effect.gen(function* () {
      const { daemon, llm, server, open } = yield* world
      const state = { inFlight: 0, peak: 0, notices: [] as string[], started: [] as number[] }
      const answer = script(state, 0)
      let requests = 0
      yield* llm.serve((request) => {
        requests++
        const text = last(request)
        // The call's result names the shell: kill it by its handle.
        const id = /moved to the background|"backgrounded"/.test(text) ? undefined : /(sh_\w+)/.exec(text)?.[1]
        if (id && !text.includes("background-result") && !text.includes('"killed"') && !text.includes("· killed"))
          return TestLLM.toolCall("call-kill", "shell", { action: "kill", id })
        return answer(request)
      })

      const first = yield* Scope.make()
      const one = yield* server(first)
      const sessions = Context.get(one, Session.Service)
      const session = yield* open(one)
      yield* sessions.prompt({ sessionID: session.id, text: "run job-0" })
      yield* until(() => daemon.processes.length === 1)
      yield* until(() => daemon.processes[0]?.lifecycle.status === "exited")
      yield* sessions.wait(session.id)
      yield* Scope.close(first, Exit.void)
      daemon.processes.splice(0)
      const before = requests

      const second = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
      const two = yield* server(second)
      yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
      yield* Effect.sleep(300)
      yield* Context.get(two, Session.Service).wait(session.id)
      expect(requests).toBe(before)
      expect(state.notices).toEqual([])
    }),
  )

  // Fork (subagent end closes shell jobs): the detached flag is kept on the command, so the server that takes it over
  // keeps it on the job's row.
  it.live("keeps a detached command's flag across a handoff restart", () =>
    Effect.gen(function* () {
      const { daemon, llm, server, open } = yield* world
      yield* llm.serve((request) =>
        job(last(request)) && request.tools.some((tool) => tool.name === "shell")
          ? TestLLM.toolCall("call-detached", "shell", { command: "sleep 600", background: true, detached: true })
          : TestLLM.text("Started", "started"),
      )
      const first = yield* Scope.make()
      const one = yield* server(first)
      const session = yield* open(one)
      yield* Context.get(one, Session.Service).prompt({ sessionID: session.id, text: "run job-0" })
      yield* until(() => daemon.processes.length === 1)
      yield* Context.get(one, Session.Service).wait(session.id)
      expect(yield* Context.get(one, PersistentPty.Service).handoff()).not.toBeNull()
      yield* Scope.close(first, Exit.void)

      const second = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
      const two = yield* server(second)
      yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
      expect(yield* Context.get(two, Job.Service).pendingBackground).toMatchObject([
        { status: "running", recovery: { kind: "shell", sessionID: session.id, detached: true } },
      ])
      daemon.exit(daemon.processes[0]!.id, 0)
    }),
  )

  // Fork (subagent end closes shell jobs): a child whose last turn its parent was already given (its report mark is
  // past its last turn) owns no running shell but a detached one. A row a server left running for it is closed at boot,
  // and a detached one's is recovered. Nothing waits on either: the session is told of its end at its next turn, once.
  for (const detached of [false, true])
    it.live(
      `${detached ? "recovers" : "closes"} a ${detached ? "detached" : "plain"} shell row of a child that already reported`,
      () =>
        Effect.gen(function* () {
          const { daemon, llm, server, open } = yield* world
          const notices: string[] = []
          yield* llm.serve((request) => {
            const text = last(request)
            if (text.includes("background-result") && text.includes('kind=\\"shell\\"')) notices.push(text)
            return job(text) && request.tools.some((tool) => tool.name === "shell")
              ? TestLLM.toolCall("call-shell", "shell", {
                  command: "sleep 600",
                  background: true,
                  ...(detached ? { detached } : {}),
                })
              : TestLLM.text("Started", "started")
          })
          const first = yield* Scope.make()
          const one = yield* server(first)
          const sessions = Context.get(one, Session.Service)
          const parent = yield* open(one)
          const child = yield* sessions.create({ parentID: parent.id })
          yield* sessions.prompt({ sessionID: child.id, text: "run job-0" })
          yield* until(() => daemon.processes.length === 1)
          yield* sessions.wait(child.id)
          // Its parent was given its last turn as its result (a report a server before this change sent while the shell
          // ran), so its task is not open.
          yield* Context.get(one, KV.Service).set(SessionExecution.TOLD + child.id, Number.MAX_SAFE_INTEGER)
          yield* Context.get(one, KV.Service).set(SessionExecution.GIVEN + child.id, {
            seq: Number.MAX_SAFE_INTEGER,
            held: true,
          })
          yield* Scope.close(first, Exit.void)
          daemon.processes.splice(0)

          const second = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
          const two = yield* server(second)
          yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
          yield* Effect.sleep(300)
          yield* Context.get(two, Session.Service).wait(child.id)
          expect(notices).toEqual([])
          expect(yield* Context.get(two, Job.Service).pendingBackground).toEqual([])
          const told = () =>
            Context.get(two, Session.Service)
              .context(child.id)
              .pipe(
                Effect.map((messages) =>
                  messages.filter(
                    (message) => message.type === "synthetic" && message.text.includes("server restarted"),
                  ),
                ),
              )
          expect(yield* told()).toEqual([])
          for (const text of ["go on", "and on"]) {
            yield* Context.get(two, Session.Service).prompt({ sessionID: child.id, text })
            yield* Context.get(two, Session.Service).wait(child.id)
            expect(yield* told()).toHaveLength(1)
          }
        }),
    )

  // The same endings where work is open: a root's command of its newest task.
  for (const [how, state] of [
    ["ended by itself", "completed"],
    ["failed by itself", "error"],
    ["was lost by the process daemon", "cancelled"],
  ] as const)
    it.live(`wakes a root once for a command of its newest task that ${how} during the restart`, () =>
      Effect.gen(function* () {
        const { daemon, llm, server, open } = yield* world
        const seen = { inFlight: 0, peak: 0, notices: [] as string[], started: [] as number[] }
        yield* llm.serve(script(seen, 0))
        const first = yield* Scope.make()
        const one = yield* server(first)
        const session = yield* open(one)
        yield* Context.get(one, Session.Service).prompt({ sessionID: session.id, text: "run job-0" })
        yield* until(() => daemon.processes.length === 1)
        yield* Context.get(one, Session.Service).wait(session.id)
        expect(yield* Context.get(one, PersistentPty.Service).handoff()).not.toBeNull()
        yield* Scope.close(first, Exit.void)
        const command = daemon.processes[0]!
        if (state === "cancelled") Object.assign(command, { lifecycle: { status: "failed", message: "lost" } })
        else daemon.exit(command.id, state === "error" ? 3 : 0)
        for (const _ of [0, 1]) {
          const scope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
          const two = yield* server(scope)
          yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
          yield* until(() => seen.notices.length > 0)
          yield* Effect.sleep(300)
          yield* Context.get(two, Session.Service).wait(session.id)
          expect(seen.notices).toHaveLength(1)
          expect(seen.notices[0]).toContain(`state=\\"${state}\\"`)
          yield* Scope.close(scope, Exit.void)
        }
      }),
    )

  it.live("leaves a command that survived by handoff to wake its session at its real end", () =>
    Effect.gen(function* () {
      const { daemon, llm, server, open } = yield* world
      const state = { inFlight: 0, peak: 0, notices: [] as string[], started: [] as number[] }
      yield* llm.serve(script(state, 0))

      const first = yield* Scope.make()
      const one = yield* server(first)
      const sessions = Context.get(one, Session.Service)
      const session = yield* open(one)
      yield* sessions.prompt({ sessionID: session.id, text: "run job-0" })
      yield* until(() => daemon.processes.length === 1)
      yield* sessions.wait(session.id)
      expect(yield* Context.get(one, PersistentPty.Service).handoff()).not.toBeNull()
      yield* Scope.close(first, Exit.void)
      const command = daemon.processes[0]!
      expect(command.lifecycle.status).toBe("running")

      const second = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
      const two = yield* server(second)
      yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
      yield* Effect.sleep(300)
      expect(state.notices).toEqual([])
      daemon.exit(command.id, 0)
      yield* until(() => state.notices.length === 1)
      expect(state.notices[0]).toContain('state=\\"completed\\"')
      yield* Context.get(two, Session.Service).wait(session.id)
      expect(state.notices).toHaveLength(1)
    }),
  )
})

// Fork feature (shell-lost-at-restart), laws over generated histories: a child starts one shell (in the background, or
// in the foreground from a kernel-like cell whose call is not a shell part of its own), its turn ends or is still
// running at the restart, and the shell ends before the restart, is killed by it (no handoff) or survives it (handoff).
// Law 1: a shell the restart killed is told to its owner exactly once as ended with the restart, and a surviving or
// already-ended one never is; a surviving one is told by its own end. Law 2: the child's one report reaches its parent
// only once the child has been told how every shell it had at the restart ended: it is never sent past a shell that
// can no longer tell the child, nor held on one that no longer exists.
describe("shell-lost-at-restart laws over generated histories", () => {
  type Kind = "background" | "cell"
  type Order = "idle" | "mid-turn"
  type Fate = "ended" | "killed" | "survived"
  const COMMAND = "sleep 600 # job-0"
  // A cell's call runs the shell tool inside it, with the cell call's own context, as the kernel's `tools.shell` does.
  const cell = (located: ReturnType<LocationServiceMap.Interface["get"]>, scope: Scope.Scope) =>
    Tool.Service.use((registry) =>
      registry.transform((editor) =>
        editor.add({
          name: "cell",
          description: "Runs a shell command from a cell.",
          input: Schema.Struct({ command: Schema.String }),
          options: { codemode: false },
          execute: (input, context) =>
            registry.list().pipe(
              Effect.flatMap((all) => {
                const shell = all.find((tool) => tool.id === "shell")
                if (!shell) return Effect.die(new Error("no shell tool"))
                return shell.execute({ command: input.command }, context)
              }),
              Effect.as({ content: "cell done" }),
            ),
        }),
      ),
    ).pipe(Effect.provide(located), Scope.provide(scope))
  const histories = (["background", "cell"] as const).flatMap((kind) =>
    (kind === "cell" ? (["mid-turn"] as const) : (["idle", "mid-turn"] as const)).flatMap((order) =>
      (["ended", "killed", "survived"] as const).map((fate) => ({ kind, order, fate })),
    ),
  ) satisfies ReadonlyArray<{ kind: Kind; order: Order; fate: Fate }>

  const synthetic = (sessions: Session.Interface, sessionID: Session.ID) =>
    sessions
      .context(sessionID)
      .pipe(Effect.map((messages) => messages.flatMap((message) => (message.type === "synthetic" ? [message] : []))))
  const shellNotices = (sessions: Session.Interface, childID: Session.ID) =>
    synthetic(sessions, childID).pipe(
      Effect.map((messages) => messages.filter((message) => message.text.includes(`command="${COMMAND}"`))),
    )

  for (const history of histories)
    it.live(`a ${history.kind} shell, the child ${history.order} at the restart, the shell ${history.fate}`, () =>
      Effect.gen(function* () {
        const { daemon, llm, server, open } = yield* world
        let release = () => {}
        const hold =
          history.kind === "background" && history.order === "mid-turn"
            ? new Promise<void>((resolve) => (release = resolve))
            : undefined
        const seen = { child: [] as string[], held: false }
        yield* llm.serve((request) => {
          const all = JSON.stringify(request.messages)
          const text = last(request)
          if (!all.includes("You are a subagent")) {
            if (text.includes("spawn the child"))
              return TestLLM.toolCall("call-spawn", "subagent", {
                agent: "general",
                description: "restart child",
                prompt: "run job-0",
              })
            return TestLLM.text("parent ack", "parent-ack")
          }
          seen.child.push(text)
          if (text.includes("run job-0"))
            return history.kind === "cell"
              ? TestLLM.toolCall("call-cell", "cell", { command: COMMAND })
              : TestLLM.toolCall("call-job-0", "shell", { command: COMMAND, background: true })
          if (text.includes("background-result")) return TestLLM.text("rechecked job-0", "rechecked")
          if (hold && !seen.held) {
            seen.held = true
            return Stream.unwrap(
              Effect.promise(() => hold).pipe(
                Effect.as(Stream.fromIterable(TestLLM.text("waiting on job-0", "waiting"))),
              ),
            )
          }
          return TestLLM.text("waiting on job-0", "waiting")
        })

        const first = yield* Scope.make()
        const one = yield* server(first)
        const sessions = Context.get(one, Session.Service)
        const parent = yield* open(one)
        yield* cell(Context.get(one, LocationServiceMap.Service).get(parent.location), first)
        yield* sessions.prompt({ sessionID: parent.id, text: "spawn the child" })
        yield* until(() => daemon.processes.length === 1)
        const command = daemon.processes[0]!
        const childID = (yield* sessions.descendants(parent.id))[0]!.id
        if (history.order === "idle") {
          yield* until(() => seen.child.length >= 2)
          yield* sessions.wait(childID)
        } else if (hold) yield* until(() => seen.held)
        if (history.fate === "ended") {
          daemon.exit(command.id, 0)
          release()
          yield* until(
            () =>
              seen.child.some((text) => text.includes("background-result")) ||
              (history.kind === "cell" && seen.child.length >= 2),
          )
          yield* sessions.wait(childID)
        }
        yield* sessions.wait(parent.id).pipe(Effect.timeout(50), Effect.ignore)
        if (history.fate === "survived") expect(yield* Context.get(one, PersistentPty.Service).handoff()).not.toBeNull()
        yield* Scope.close(first, Exit.void)
        release()
        if (history.fate === "killed") {
          expect(command.lifecycle.status).toBe("exited")
          daemon.processes.splice(0)
        }
        if (history.fate === "survived") expect(command.lifecycle.status).toBe("running")

        const second = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
        const two = yield* server(second)
        const restarted = Context.get(two, Session.Service)
        yield* cell(Context.get(two, LocationServiceMap.Service).get(parent.location), second)
        yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
        if (history.fate === "survived") {
          yield* Effect.sleep(300)
          daemon.exit(command.id, 0)
        }
        const told = history.fate !== "ended" || history.kind === "background"
        if (told) yield* until(() => seen.child.some((text) => text.includes("background-result")))
        yield* restarted.wait(childID)
        const reports = yield* synthetic(restarted, parent.id).pipe(
          Effect.map((messages) => messages.filter((message) => message.metadata?.source === "subagent")),
          Effect.repeat({ until: (found) => found.length >= 1, times: 400, schedule: Schedule.spaced(25) }),
        )
        yield* restarted.wait(parent.id)
        const notices = yield* shellNotices(restarted, childID)
        const lost = notices.filter((message) => message.text.includes('state="cancelled"')).length
        const ended = notices.length - lost
        // Law 1.
        expect({ lost, ended }).toEqual({
          lost: history.fate === "killed" ? 1 : 0,
          ended: history.fate === "survived" || (history.fate === "ended" && history.kind === "background") ? 1 : 0,
        })
        // Law 2.
        expect(reports).toHaveLength(1)
        expect(
          (yield* synthetic(restarted, parent.id)).filter((message) => message.metadata?.source === "subagent"),
        ).toHaveLength(1)
        if (told) expect(reports[0]!.text).toContain("rechecked")
      }),
    )
  // Law 3 ({archive before the restart, unarchive after}): a session archived before the restart receives no message
  // and takes no turn across any number of restarts, whatever its shell did; its parent is still told once that it
  // ended; and once unarchived, its own next prompt finds no stale notice of those restarts.
  // What reached the session: every message but the end records of its own busy periods (a turn the restart cut
  // settles as a stop's would, and records that end as any stopped turn does).
  const received = (sessions: Session.Interface, sessionID: Session.ID) =>
    sessions
      .context(sessionID)
      .pipe(Effect.map((messages) => messages.filter((message) => message.type !== "idle").length))
  const archived = histories
    .filter((history) => history.fate !== "ended")
    .flatMap((history) => ([1, 2] as const).map((restarts) => ({ ...history, restarts })))
  for (const history of archived)
    it.live(
      `archived: a ${history.kind} shell, the child ${history.order}, the shell ${history.fate}, ${history.restarts} restart(s)`,
      () =>
        Effect.gen(function* () {
          const { daemon, llm, server, open } = yield* world
          let release = () => {}
          const hold =
            history.kind === "background" && history.order === "mid-turn"
              ? new Promise<void>((resolve) => (release = resolve))
              : undefined
          const seen = { child: [] as string[], held: false }
          yield* llm.serve((request) => {
            const all = JSON.stringify(request.messages)
            const text = last(request)
            if (!all.includes("You are a subagent")) {
              if (text.includes("spawn the child"))
                return TestLLM.toolCall("call-spawn", "subagent", {
                  agent: "general",
                  description: "restart child",
                  prompt: "run job-0",
                })
              return TestLLM.text("parent ack", "parent-ack")
            }
            seen.child.push(all)
            if (text.includes("run job-0"))
              return history.kind === "cell"
                ? TestLLM.toolCall("call-cell", "cell", { command: COMMAND })
                : TestLLM.toolCall("call-job-0", "shell", { command: COMMAND, background: true })
            if (hold && !seen.held) {
              seen.held = true
              return Stream.unwrap(
                Effect.promise(() => hold).pipe(
                  Effect.as(Stream.fromIterable(TestLLM.text("waiting on job-0", "waiting"))),
                ),
              )
            }
            return TestLLM.text("waiting on job-0", "waiting")
          })

          const first = yield* Scope.make()
          const one = yield* server(first)
          const sessions = Context.get(one, Session.Service)
          const parent = yield* open(one)
          yield* cell(Context.get(one, LocationServiceMap.Service).get(parent.location), first)
          yield* sessions.prompt({ sessionID: parent.id, text: "spawn the child" })
          yield* until(() => daemon.processes.length === 1)
          const command = daemon.processes[0]!
          const childID = (yield* sessions.descendants(parent.id))[0]!.id
          if (history.order === "idle") {
            yield* until(() => seen.child.length >= 2)
            yield* sessions.wait(childID)
          } else if (hold) yield* until(() => seen.held)
          yield* sessions.archive(childID)
          if (history.fate === "survived")
            expect(yield* Context.get(one, PersistentPty.Service).handoff()).not.toBeNull()
          yield* Scope.close(first, Exit.void)
          release()
          if (history.fate === "killed") daemon.processes.splice(0)

          let restarted = sessions
          // Read once the first server has written all it will (its cut step), before any restart sweep runs.
          let before = { messages: 0, turns: 0 }
          for (const round of Array.from({ length: history.restarts }, (_, index) => index)) {
            const scope = yield* Scope.make()
            const two = yield* server(scope)
            restarted = Context.get(two, Session.Service)
            yield* cell(Context.get(two, LocationServiceMap.Service).get(parent.location), scope)
            if (round === 0) before = { messages: yield* received(restarted, childID), turns: seen.child.length }
            yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
            if (history.fate === "survived" && round === 0) daemon.exit(command.id, 0)
            // The parent is told once that the child ended, and nothing else runs.
            yield* synthetic(restarted, parent.id).pipe(
              Effect.map((messages) => messages.filter((message) => message.metadata?.source === "subagent")),
              Effect.repeat({ until: (found) => found.length >= 1, times: 400, schedule: Schedule.spaced(25) }),
            )
            yield* Effect.sleep(300)
            yield* restarted.wait(childID)
            yield* restarted.wait(parent.id)
            // Law 3: nothing reached the archived child and it ran no turn.
            expect({ messages: yield* received(restarted, childID), turns: seen.child.length }).toEqual(before)
            expect(
              (yield* synthetic(restarted, parent.id)).filter((message) => message.metadata?.source === "subagent"),
            ).toHaveLength(1)
            if (round < history.restarts - 1) yield* Scope.close(scope, Exit.void)
            else yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
          }
          // Unarchived, its own next prompt carries no notice of those restarts.
          yield* restarted.unarchive(childID)
          yield* restarted.prompt({ sessionID: childID, text: "hello again" })
          yield* restarted.wait(childID)
          const asked = seen.child.slice(before.turns)
          expect(asked).toHaveLength(1)
          expect(asked[0]).not.toContain("server restarted")
          expect(asked[0]).not.toContain("background-result")
        }),
    )
})

// Fork (restart-cancelled shell wakes owner), laws over generated histories of the routes a live host lost wakes on: a
// child starts one plain background shell, by the model's own call or from a kernel-like cell (`tools.shell` with
// background: true, the cell call's context), with or without a report its parent already heard from an earlier turn,
// while its parent is idle or mid-turn at the restart, and ends its turn waiting on the shell (its report withheld).
// The restart is a kill (the command dies with the server), a takeover whose daemon lost the command, or a takeover
// across which the command ended. Law: the child is told exactly once how the shell ended (a killed or lost one as
// cancelled by the restart), is woken by it, and its parent gets its one report of that turn once; a second restart
// tells nobody again.
describe("restart-cancelled shell routes over generated histories", () => {
  const COMMAND = "sleep 600 # job-0"
  const cell = (located: ReturnType<LocationServiceMap.Interface["get"]>, scope: Scope.Scope) =>
    Tool.Service.use((registry) =>
      registry.transform((editor) =>
        editor.add({
          name: "cell",
          description: "Runs a shell command from a cell.",
          input: Schema.Struct({
            command: Schema.String,
            mode: Schema.Literals(["background", "continued", "foreground", "late"]),
          }),
          options: { codemode: false },
          execute: (input, context) =>
            registry.list().pipe(
              Effect.flatMap((all) => {
                const shell = all.find((tool) => tool.id === "shell")
                if (!shell) return Effect.die(new Error("no shell tool"))
                // The kernel's `tools.shell` with background: true, or a foreground one its cell left running on as the
                // cell's continuation (the cell answered while the call still ran).
                if (input.mode === "background")
                  return Effect.asVoid(shell.execute({ command: input.command, background: true }, context))
                if (input.mode === "foreground")
                  return Effect.asVoid(shell.execute({ command: input.command }, context))
                // As the kernel's inner calls do, progress stays with the cell's own row.
                const quiet = { ...context, progress: () => Effect.void }
                // `late`: the continuation starts a background command once the turn is over.
                const rest =
                  input.mode === "late"
                    ? Effect.sleep(1_500).pipe(
                        Effect.andThen(shell.execute({ command: input.command, background: true }, quiet)),
                      )
                    : shell.execute({ command: input.command }, quiet)
                return Effect.asVoid(Effect.forkIn(rest, scope))
              }),
              Effect.as({ content: "cell done" }),
            ),
        }),
      ),
    ).pipe(Effect.provide(located), Scope.provide(scope))
  const synthetic = (sessions: Session.Interface, sessionID: Session.ID) =>
    sessions
      .context(sessionID)
      .pipe(Effect.map((messages) => messages.flatMap((message) => (message.type === "synthetic" ? [message] : []))))
  const reports = (sessions: Session.Interface, parentID: Session.ID) =>
    synthetic(sessions, parentID).pipe(
      Effect.map((messages) => messages.filter((message) => message.metadata?.source === "subagent")),
    )
  const histories = (["model", "cell", "continued"] as const).flatMap((via) =>
    (["idle", "mid-turn"] as const).flatMap((parent) =>
      ([false, true] as const).flatMap((reported) =>
        (["kill", "takeover-lost", "takeover-ended"] as const).map((restart) => ({ via, parent, reported, restart })),
      ),
    ),
  )
  for (const history of histories)
    it.live(
      `a ${history.via} shell, ${history.reported ? "a reported child" : "a new child"}, the parent ${history.parent}, a ${history.restart} restart`,
      () =>
        Effect.gen(function* () {
          const { daemon, llm, server, open } = yield* world
          let release = () => {}
          const hold = new Promise<void>((resolve) => (release = resolve))
          const seen = { child: [] as string[], parentHeld: false }
          yield* llm.serve((request) => {
            const all = JSON.stringify(request.messages)
            const text = last(request)
            if (!all.includes("You are a subagent")) {
              if (text.includes("spawn the child"))
                return TestLLM.toolCall("call-spawn", "subagent", {
                  agent: "general",
                  description: "restart child",
                  prompt: history.reported ? "say hi" : "run job-0",
                })
              if (text.includes("think long") && !seen.parentHeld) {
                seen.parentHeld = true
                return Stream.unwrap(
                  Effect.promise(() => hold).pipe(Effect.as(Stream.fromIterable(TestLLM.text("thought", "thought")))),
                )
              }
              return TestLLM.text("parent ack", "parent-ack")
            }
            seen.child.push(text)
            if (text.includes("run job-0"))
              return history.via === "model"
                ? TestLLM.toolCall("call-job-0", "shell", { command: COMMAND, background: true })
                : TestLLM.toolCall("call-cell", "cell", {
                    command: COMMAND,
                    mode: history.via === "cell" ? "background" : "continued",
                  })
            if (text.includes("background-result") || text.includes("server restarted"))
              return TestLLM.text("rechecked job-0", "rechecked")
            if (text.includes("say hi")) return TestLLM.text("hi", "hi")
            return TestLLM.text("waiting on job-0", "waiting")
          })

          const first = yield* Scope.make()
          const one = yield* server(first)
          const sessions = Context.get(one, Session.Service)
          const parent = yield* open(one)
          yield* cell(Context.get(one, LocationServiceMap.Service).get(parent.location), first)
          yield* sessions.prompt({ sessionID: parent.id, text: "spawn the child" })
          yield* until(() => seen.child.length >= 1)
          const childID = (yield* sessions.descendants(parent.id))[0]!.id
          if (history.reported) {
            // Its first turn was reported; the parent gives it more work.
            yield* reports(sessions, parent.id).pipe(
              Effect.repeat({ until: (found) => found.length >= 1, times: 400, schedule: Schedule.spaced(25) }),
            )
            yield* sessions.wait(parent.id)
            yield* sessions.prompt({ sessionID: childID, text: "run job-0" })
          }
          yield* until(() => daemon.processes.length === 1)
          const command = daemon.processes[0]!
          yield* until(
            () =>
              seen.child.some((text) => text.includes("cell done") || text.includes("call-job-0")) ||
              seen.child.length >= (history.reported ? 3 : 2),
          )
          yield* sessions.wait(childID)
          yield* sessions.wait(parent.id)
          const before = (yield* reports(sessions, parent.id)).length
          // A continued call's turn reports at once (its call ended); a background shell's report is withheld.
          expect(before).toBe((history.reported ? 1 : 0) + (history.via === "continued" ? 1 : 0))
          if (history.parent === "mid-turn") {
            yield* sessions.prompt({ sessionID: parent.id, text: "think long" })
            yield* until(() => seen.parentHeld)
          }
          if (history.restart !== "kill")
            expect(yield* Context.get(one, PersistentPty.Service).handoff()).not.toBeNull()
          yield* Scope.close(first, Exit.void)
          release()
          if (history.restart === "takeover-ended") daemon.exit(command.id, 0)
          else daemon.processes.splice(0)

          let restarted = sessions
          for (const round of [0, 1]) {
            const scope = yield* Scope.make()
            const two = yield* server(scope)
            restarted = Context.get(two, Session.Service)
            yield* cell(Context.get(two, LocationServiceMap.Service).get(parent.location), scope)
            yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
            // A continued call's turn already reported, so nothing waits on its command, however it ended: no turn at
            // either restart, and the notice at the child's next one.
            const waits = history.via === "continued"
            if (waits) {
              yield* Effect.sleep(1_000)
              yield* restarted.wait(childID)
              expect(seen.child.filter((text) => text.includes("background-result"))).toEqual([])
              expect(yield* reports(restarted, parent.id)).toHaveLength(before)
              if (round === 0) {
                yield* Scope.close(scope, Exit.void)
                continue
              }
              yield* restarted.synthetic({ sessionID: childID, text: "a watch fired" })
              yield* restarted.wait(childID)
            }
            if (!waits && round === 0) yield* until(() => seen.child.some((text) => text.includes("background-result")))
            // A withheld report is released once.
            const owed = history.via === "continued" ? 0 : 1
            yield* reports(restarted, parent.id).pipe(
              Effect.repeat({
                until: (found) => found.length >= before + owed,
                times: 400,
                schedule: Schedule.spaced(25),
              }),
            )
            yield* Effect.sleep(300)
            yield* restarted.wait(childID)
            yield* restarted.wait(parent.id)
            const notices = (yield* synthetic(restarted, childID)).filter((message) =>
              message.text.includes(`command="${COMMAND}"`),
            )
            expect(notices).toHaveLength(1)
            if (history.restart === "takeover-ended") expect(notices[0]!.text).toContain('state="completed"')
            else {
              expect(notices[0]!.text).toContain('state="cancelled"')
              expect(notices[0]!.text).toContain("server restarted")
            }
            const told = yield* reports(restarted, parent.id)
            expect(told).toHaveLength(before + owed)
            if (owed) expect(told.at(-1)!.text).toContain("rechecked")
            if (!waits) expect(seen.child.filter((text) => text.includes("background-result"))).toHaveLength(1)
            expect(yield* Context.get(two, Job.Service).pendingBackground).toEqual([])
            if (round === 0) yield* Scope.close(scope, Exit.void)
            else yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
          }
        }),
      60_000,
    )

  // Law: once its parent has a child's report, nobody waits on what that child runs. A restart that finds such a
  // command killed, lost by the process daemon or ended by itself starts no turn in the child nor its parent, however
  // often; the child is told its real end at its next turn, once. One the child itself stopped is told to nobody.
  const HOURS = 30 * 3_600_000
  type Reported = {
    readonly name: string
    readonly task: string
    readonly end: "killed" | "running" | "ended" | "failed" | "lost" | "stopped"
    readonly cut?: boolean
    readonly older?: boolean
    /** The child's own kill call stops it, and the server stops before the command, which ignores SIGTERM, is dead. */
    readonly killCall?: boolean
    /** The old server settled the command's job row and stopped before it told its end. */
    readonly settled?: boolean
  }
  /** How a reported child comes to own a running command. */
  const owning = [
    { name: "a notice's turn started the command", task: "say hi" },
    { name: "a cell's foreground call outlived its turn", task: "use a continued cell" },
    { name: "a cell's continuation started the command after its turn", task: "use a late cell" },
    { name: "a later turn was interrupted while the command ran", task: "run job-0", cut: true },
  ]
  const endings = [
    { end: "lost", how: "lost by the process daemon" },
    { end: "ended", how: "ended by itself during the restart" },
    { end: "failed", how: "failed by itself during the restart" },
    { end: "stopped", how: "stopped by its session" },
  ] as const
  const reportedChildren: ReadonlyArray<Reported> = [
    ...owning.flatMap((own) => endings.map(({ end, how }) => ({ ...own, name: `${own.name}, ${how}`, end }))),
    {
      name: "its own kill call was cut by the restart, whose turn goes on",
      task: "say hi",
      end: "stopped",
      killCall: true,
    },
    {
      name: "the command ended just before the restart, its end not told",
      task: "say hi",
      end: "ended",
      settled: true,
    },
    {
      name: "the child stopped the command just before the restart, its row not closed",
      task: "say hi",
      end: "stopped",
      settled: true,
    },
    { name: "a notice's turn started the command", task: "say hi", end: "killed" },
    { name: "a cell's foreground call outlived its turn", task: "use a continued cell", end: "killed" },
    { name: "a cell's continuation started the command after its turn", task: "use a late cell", end: "killed" },
    { name: "a later turn was interrupted while the command ran", task: "run job-0", end: "killed", cut: true },
    // Its report was taken while the command ran: the mark is set, its subagent job row gone.
    { name: "an older server's row", task: "run job-0", end: "killed", older: true },
    { name: "an older server's row, handed over running", task: "run job-0", end: "running", older: true },
    { name: "an older server's row, ended during the restart", task: "run job-0", end: "ended", older: true },
    { name: "an older server's row, lost by the process daemon", task: "run job-0", end: "lost", older: true },
    { name: "an older server's row, stopped by its session", task: "run job-0", end: "stopped", older: true },
  ]
  for (const each of reportedChildren)
    for (const aged of each.end === "killed" ? [false, true] : [false])
      it.live(
        `a reported child, ${each.name}${aged ? ", 30 hours ago" : ""}: no ${each.killCall ? "other " : ""}turn, ${each.end === "stopped" ? "told nothing" : "told once at the next turn"}`,
        () =>
          Effect.gen(function* () {
            const { daemon, llm, server, open, db } = yield* world
            const asked: { readonly child: boolean; readonly last: string; readonly all: string }[] = []
            yield* llm.serve((request) => {
              const all = JSON.stringify(request.messages)
              const text = last(request)
              const child = all.includes("You are a subagent")
              asked.push({ child, last: text, all })
              if (!child)
                return text.includes("spawn the child")
                  ? TestLLM.toolCall("call-spawn", "subagent", {
                      agent: "general",
                      description: "restart child",
                      prompt: each.task,
                    })
                  : TestLLM.text("parent ack", "parent-ack")
              if (text.includes("hold the turn")) return Stream.never
              if (text.includes("kill the command"))
                return TestLLM.toolCall("call-kill", "shell", { action: "kill", id: /sh_\w+/.exec(all)![0] })
              const mode = /use a (late|continued) cell/.exec(text)?.[1]
              if (mode) return TestLLM.toolCall("call-cell", "cell", { command: COMMAND, mode })
              return text.includes("run job-0")
                ? TestLLM.toolCall("call-job-0", "shell", { command: COMMAND, background: true })
                : TestLLM.text("ok", "ok")
            })
            const first = yield* Scope.make()
            const one = yield* server(first)
            const sessions = Context.get(one, Session.Service)
            const parent = yield* open(one)
            yield* cell(Context.get(one, LocationServiceMap.Service).get(parent.location), first)
            yield* sessions.prompt({ sessionID: parent.id, text: "spawn the child" })
            yield* until(() => asked.some((request) => request.child))
            const childID = (yield* sessions.descendants(parent.id))[0]!.id
            const heard = reports(sessions, parent.id).pipe(
              Effect.repeat({ until: (found) => found.length === 1, times: 400, schedule: Schedule.spaced(25) }),
            )
            if (each.task === "say hi") {
              yield* heard
              yield* sessions.synthetic({ sessionID: childID, text: "a watch fired: run job-0" })
            }
            yield* until(() => daemon.processes.length === 1)
            yield* sessions.wait(childID)
            if (each.cut) {
              yield* sessions.synthetic({ sessionID: childID, text: "hold the turn" })
              yield* until(() => asked.some((request) => request.last.includes("hold the turn")))
              yield* sessions.interrupt(childID)
              yield* sessions.wait(childID)
            }
            if (each.older) {
              yield* Context.get(one, KV.Service).set(SessionExecution.TOLD + childID, Number.MAX_SAFE_INTEGER)
              // The report that server gave at the child's end, listing the command as running.
              yield* sessions.synthetic({
                sessionID: parent.id,
                text: `<background-result kind="subagent" sessionID="${childID}" state="running" description="restart child">\nok\n</background-result>`,
                metadata: { source: "subagent", childID, state: "completed" },
              })
            } else expect(yield* heard).toHaveLength(1)
            yield* sessions.wait(parent.id)
            yield* Effect.sleep(300)
            const command = daemon.processes[0]!
            expect(command.lifecycle.status).toBe("running")
            if (each.killCall) {
              daemon.trap.add(command.id)
              yield* sessions.synthetic({ sessionID: childID, text: "kill the command" })
              yield* until(() => command.pipe!.metadata.stopReason !== undefined)
            }
            if (each.end !== "killed") expect(yield* Context.get(one, PersistentPty.Service).handoff()).not.toBeNull()
            yield* Scope.close(first, Exit.void)
            if (each.end === "killed") daemon.processes.splice(0)
            if (each.end === "ended") daemon.exit(command.id, 0)
            if (each.end === "failed") daemon.exit(command.id, 3)
            if (each.settled)
              yield* db.update(JobTable).set({ status: "completed" }).where(eq(JobTable.kind, "shell")).run()
            if (each.end === "lost") Object.assign(command, { lifecycle: { status: "failed", message: "lost" } })
            if (each.end === "stopped" && !each.killCall) {
              command.pipe!.metadata = { ...command.pipe!.metadata, stopReason: "killed" }
              daemon.exit(command.id, 143)
            }
            if (each.killCall && command.lifecycle.status === "running") daemon.exit(command.id, 143)
            if (each.older) yield* db.delete(JobTable).where(eq(JobTable.child_session_id, childID)).run()
            if (aged) {
              yield* db.run(sql`update session_message set time_created = time_created - ${HOURS}`)
              // An answer's end is dated in its message.
              yield* db.run(
                sql`update session_message set data = json_set(data, '$.time.completed', json_extract(data, '$.time.completed') - ${HOURS}) where type = 'assistant' and json_extract(data, '$.time.completed') is not null`,
              )
              yield* db.run(sql`update job set time_created = time_created - ${HOURS}`)
              yield* db.run(
                sql`update kv set value = json_set(value, '$.startedAt', json_extract(value, '$.startedAt') - ${HOURS}) where key like 'shell.inflight:%'`,
              )
            }

            const before = asked.length
            for (const round of [0, 1]) {
              const scope = yield* Scope.make()
              yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
              const two = yield* server(scope)
              const restarted = Context.get(two, Session.Service)
              yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
              yield* Effect.sleep(1_000)
              yield* restarted.wait(childID)
              yield* restarted.wait(parent.id)
              // A cut kill call leaves its turn open: that turn goes on, once, and hears nothing of the command.
              const turns = asked.slice(before)
              expect(
                turns.filter((turn) => !turn.last.includes("The server restarted while you were working")),
              ).toEqual([])
              expect(turns).toHaveLength(each.killCall ? 1 : 0)
              expect(yield* Context.get(two, Job.Service).pendingBackground).toEqual([])
              expect(daemon.processes.filter((process) => process.lifecycle.status === "running")).toEqual([])
              if (round === 0) {
                yield* Scope.close(scope, Exit.void)
                daemon.processes.splice(0)
                continue
              }
              const times = each.end === "stopped" ? 0 : 1
              for (const text of ["what next", "and then"]) {
                yield* restarted.prompt({ sessionID: childID, text })
                yield* restarted.wait(childID)
                const next = asked.filter((request) => request.child).at(-1)!
                expect(next.all.split("<background-result").length - 1).toBe(times)
                const notices = (yield* synthetic(restarted, childID)).filter((message) =>
                  message.text.includes(`command="${COMMAND}"`),
                )
                expect(notices).toHaveLength(times)
                if (times)
                  expect(notices[0]!.text).toContain(
                    `state="${each.end === "ended" ? "completed" : each.end === "failed" ? "error" : "cancelled"}"`,
                  )
              }
            }
          }),
        60_000,
      )

  // Law: nobody waits on what a root ran for an earlier task. A restart that finds such a command over, however it
  // ended, starts no turn; the root is told its real end at its next turn, once, and nothing of one it stopped itself.
  // An automation's run, which hangs under a session that awaits no report of it, is held to the same. Of its newest
  // task, one that ended by itself still starts one turn.
  type RootCase = {
    readonly name: string
    readonly task: string
    readonly end: (typeof endings)[number]["end"] | "killed"
    readonly how: string
    /** The next task is interrupted, not answered. */
    readonly cut?: boolean
    readonly automation?: boolean
    /** Nothing was asked since. */
    readonly newest?: boolean
    /** The old server settled the command's job row and stopped before it told its end. */
    readonly settled?: boolean
  }
  const rootCases: ReadonlyArray<RootCase> = [
    ...[
      { name: "an earlier task's background command", task: "run job-0" },
      { name: "an earlier task's cell call that outlived its turn", task: "use a continued cell" },
      { name: "a command an earlier task's cell started after its turn", task: "use a late cell" },
      { name: "an earlier task's command, the next task interrupted", task: "run job-0", cut: true },
      { name: "an automation run's command of an earlier task", task: "run job-0", automation: true },
    ].flatMap((own) =>
      [...endings, { end: "killed", how: "killed by the restart" } as const].map((ending) => ({ ...own, ...ending })),
    ),
    {
      name: "an earlier task's command",
      task: "run job-0",
      end: "ended",
      how: "ended just before the restart, its end not told",
      settled: true,
    },
    {
      name: "the newest task's cell call that outlived its turn",
      task: "use a continued cell",
      end: "ended",
      how: "ended by itself during the restart",
      newest: true,
    },
    {
      name: "the newest task's cell call that outlived its turn",
      task: "use a continued cell",
      end: "failed",
      how: "failed by itself during the restart",
      newest: true,
    },
    {
      name: "an automation run's command of its newest task",
      task: "run job-0",
      end: "ended",
      how: "ended by itself during the restart",
      newest: true,
      automation: true,
    },
  ]
  for (const each of rootCases)
    it.live(
      `a root, ${each.name}, ${each.how}: ${each.newest ? "one turn, told once" : each.end === "stopped" ? "no turn, told nothing" : "no turn, told once at the next turn"}`,
      () =>
        Effect.gen(function* () {
          const { daemon, llm, server, open, db } = yield* world
          const asked: { readonly last: string; readonly all: string }[] = []
          yield* llm.serve((request) => {
            const text = last(request)
            asked.push({ last: text, all: JSON.stringify(request.messages) })
            if (text.includes("hold the turn")) return Stream.never
            const mode = /use a (late|continued) cell/.exec(text)?.[1]
            if (mode && request.tools.some((tool) => tool.name === "cell"))
              return TestLLM.toolCall("call-cell", "cell", { command: COMMAND, mode })
            return text.includes("run job-0") && request.tools.some((tool) => tool.name === "shell")
              ? TestLLM.toolCall("call-job-0", "shell", { command: COMMAND, background: true })
              : TestLLM.text("ok", "ok")
          })
          const first = yield* Scope.make()
          const one = yield* server(first)
          const sessions = Context.get(one, Session.Service)
          const opened = yield* open(one)
          yield* cell(Context.get(one, LocationServiceMap.Service).get(opened.location), first)
          const { id: sessionID } = each.automation
            ? yield* sessions.create({ id: Session.ID.make("ses_aut_restart_1"), parentID: opened.id })
            : opened
          yield* sessions.prompt({ sessionID, text: each.task })
          yield* until(() => daemon.processes.length === 1)
          yield* sessions.wait(sessionID)
          yield* Effect.sleep(300)
          if (each.cut) {
            yield* sessions.prompt({ sessionID, text: "hold the turn" })
            yield* until(() => asked.some((request) => request.last.includes("hold the turn")))
            yield* sessions.interrupt(sessionID)
          } else if (!each.newest) yield* sessions.prompt({ sessionID, text: "another task" })
          yield* sessions.wait(sessionID)
          const command = daemon.processes[0]!
          expect(command.lifecycle.status).toBe("running")
          if (each.end !== "killed") expect(yield* Context.get(one, PersistentPty.Service).handoff()).not.toBeNull()
          yield* Scope.close(first, Exit.void)
          if (each.end === "killed") daemon.processes.splice(0)
          if (each.end === "ended") daemon.exit(command.id, 0)
          if (each.end === "failed") daemon.exit(command.id, 3)
          if (each.settled)
            yield* db.update(JobTable).set({ status: "completed" }).where(eq(JobTable.kind, "shell")).run()
          if (each.end === "lost") Object.assign(command, { lifecycle: { status: "failed", message: "lost" } })
          if (each.end === "stopped") {
            command.pipe!.metadata = { ...command.pipe!.metadata, stopReason: "killed" }
            daemon.exit(command.id, 143)
          }

          const before = asked.length
          const state = each.end === "ended" ? "completed" : each.end === "failed" ? "error" : "cancelled"
          for (const round of [0, 1]) {
            const scope = yield* Scope.make()
            yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
            const two = yield* server(scope)
            const restarted = Context.get(two, Session.Service)
            yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
            yield* Effect.sleep(1_000)
            yield* restarted.wait(sessionID)
            const turns = asked.slice(before)
            expect(turns).toHaveLength(each.newest ? 1 : 0)
            for (const turn of turns) expect(turn.last).toContain(`state=\\"${state}\\"`)
            expect(yield* Context.get(two, Job.Service).pendingBackground).toEqual([])
            if (round === 0) {
              yield* Scope.close(scope, Exit.void)
              daemon.processes.splice(0)
              continue
            }
            const times = each.end === "stopped" ? 0 : 1
            for (const text of ["what next", "and then"]) {
              yield* restarted.prompt({ sessionID, text })
              yield* restarted.wait(sessionID)
              expect(asked.at(-1)!.all.split("<background-result").length - 1).toBe(times)
              const notices = (yield* synthetic(restarted, sessionID)).filter((message) =>
                message.text.includes(`command="${COMMAND}"`),
              )
              expect(notices).toHaveLength(times)
              if (times) expect(notices[0]!.text).toContain(`state="${state}"`)
              if (each.end === "failed") expect(notices[0]!.text).toContain("exited 3")
            }
          }
        }),
      60_000,
    )

  // Law: an end the restart accounts for starts a turn only where work waits on it, however late it comes. The command
  // was still running when the sweep took it over, and ends before the server is ready (while the sweep runs, or after
  // it), or it dies of a stop from before the restart (a kill call the restart cut, a timeout that fell due with no
  // server there). A root idle on a later task is told once, at its next turn. After ready, a command that ends by
  // itself tells its session as any command's end does.
  type StartupCase = {
    readonly name: string
    readonly at: "sweep" | "starting" | "ready" | "found" | "unsaid"
    readonly how: "ended" | "failed" | "lost" | "killed" | "timeout"
    readonly task?: string
    readonly newest?: boolean
    readonly turns: 0 | 1
  }
  const tasks = [
    { name: "an earlier task's background command", task: "run job-0" },
    { name: "an earlier task's cell call that outlived its turn", task: "use a continued cell" },
    { name: "a command an earlier task's cell started after its turn", task: "use a late cell" },
  ]
  const startupCases: ReadonlyArray<StartupCase> = [
    ...tasks.flatMap((own) => [
      { ...own, at: "sweep", how: "ended", turns: 0 } as const,
      { ...own, at: "starting", how: "ended", turns: 0 } as const,
      { ...own, at: "found", how: "killed", turns: 0 } as const,
      { ...own, at: "ready", how: "killed", turns: 0 } as const,
    ]),
    { name: "an earlier task's command", at: "starting", how: "failed", turns: 0 },
    { name: "an earlier task's command", at: "starting", how: "lost", turns: 0 },
    { name: "an earlier task's command", at: "starting", how: "killed", turns: 0 },
    { name: "an earlier task's command", at: "ready", how: "timeout", turns: 0 },
    { name: "an earlier task's command", at: "ready", how: "ended", turns: 1 },
    { name: "an earlier task's command", at: "unsaid", how: "ended", turns: 1 },
    { name: "the newest task's command", at: "sweep", how: "ended", newest: true, turns: 1 },
    { name: "the newest task's command", at: "starting", how: "ended", newest: true, turns: 1 },
    { name: "the newest task's command", at: "ready", how: "killed", newest: true, turns: 1 },
  ]
  const moments = {
    sweep: "while the sweep runs",
    starting: "after the sweep and before the server is ready",
    ready: "after the server is ready",
    found: "as the next server takes it over",
    unsaid: "a minute after the sweep of a server that never said it is ready",
  }
  const manners = {
    ended: "ends by itself",
    failed: "fails by itself",
    lost: "is lost by the process daemon",
    killed: "dies of a kill call the restart cut",
    timeout: "dies of a timeout that fell due during the restart",
  }
  for (const each of startupCases)
    it.live(
      `a root, ${each.name} ${manners[each.how]} ${moments[each.at]}: ${each.turns ? "one turn, told once" : "no turn, told once at the next turn"}`,
      () =>
        Effect.gen(function* () {
          const { daemon, llm, server, open } = yield* world
          const asked: string[] = []
          yield* llm.serve((request) => {
            const text = last(request)
            asked.push(JSON.stringify(request.messages))
            const mode = /use a (late|continued) cell/.exec(text)?.[1]
            if (mode && request.tools.some((tool) => tool.name === "cell"))
              return TestLLM.toolCall("call-cell", "cell", { command: COMMAND, mode })
            return text.includes("run job-0") && request.tools.some((tool) => tool.name === "shell")
              ? TestLLM.toolCall("call-job-0", "shell", { command: COMMAND, background: true })
              : TestLLM.text("ok", "ok")
          })
          const first = yield* Scope.make()
          const one = yield* server(first)
          const sessions = Context.get(one, Session.Service)
          const { id: sessionID, location } = yield* open(one)
          const located = Context.get(one, LocationServiceMap.Service).get(location)
          yield* cell(located, first)
          yield* sessions.prompt({ sessionID, text: each.task ?? "run job-0" })
          yield* until(() => daemon.processes.length === 1)
          yield* sessions.wait(sessionID)
          yield* Effect.sleep(300)
          if (!each.newest) yield* sessions.prompt({ sessionID, text: "another task" })
          yield* sessions.wait(sessionID)
          const command = daemon.processes[0]!
          if (each.at !== "found") daemon.slow.add(command.id)
          if (each.how === "killed") {
            daemon.trap.add(command.id)
            const id = ShellID.make(String(command.pipe!.metadata.id))
            yield* Shell.Service.use((shell) => shell.kill(id)).pipe(Effect.provide(located), Effect.forkIn(first))
            yield* until(() => command.pipe!.metadata.stopReason !== undefined)
          }
          expect(yield* Context.get(one, PersistentPty.Service).handoff()).not.toBeNull()
          yield* Scope.close(first, Exit.void)
          if (each.how === "timeout")
            command.pipe!.metadata = { ...command.pipe!.metadata, timeoutDeadline: Date.now() }
          expect(command.lifecycle.status).toBe("running")
          yield* until(() => daemon.waiters(command.id) === 0)

          const end = Effect.sync(() => {
            if (each.how === "lost") return daemon.drop(command.id)
            const signal = each.how === "killed" ? "SIGKILL" : each.how === "timeout" ? "SIGTERM" : undefined
            daemon.exit(command.id, signal ? null : each.how === "failed" ? 3 : 0, signal)
          })
          const before = asked.length
          const second = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
          const two = yield* server(second)
          const restarted = Context.get(two, Session.Service)
          const ready = yield* Latch.make()
          const clock = yield* TestClock.make()
          const sweep = yield* Context.get(two, SessionRestart.Service)
            .resumeWhileStarting(ready.await)
            .pipe(each.at === "unsaid" ? Effect.provideService(Clock.Clock, clock) : identity, Effect.forkIn(second))
          // Taken over while it still ran.
          if (each.at !== "found") yield* until(() => daemon.waiters(command.id) > 0)
          if (each.at === "sweep") yield* end
          yield* Fiber.join(sweep)
          yield* Effect.sleep(300)
          if (each.at === "starting") yield* end
          yield* Effect.sleep(300)
          if (each.at === "unsaid") yield* clock.adjust("1 minute")
          else yield* ready.open
          if (each.at === "ready" || each.at === "unsaid") {
            yield* Effect.sleep(50)
            yield* end
          }
          yield* Effect.sleep(700)
          yield* restarted.wait(sessionID)
          expect(asked.slice(before)).toHaveLength(each.turns)
          for (const text of ["what next", "and then"]) {
            yield* restarted.prompt({ sessionID, text })
            yield* restarted.wait(sessionID)
            expect(asked.at(-1)!.split("<background-result").length - 1).toBe(1)
          }
          const notices = (yield* synthetic(restarted, sessionID)).filter((message) =>
            message.text.includes(`command="${COMMAND}"`),
          )
          expect(notices).toHaveLength(1)
          // Its real end, never the restart's guess.
          expect(notices[0]!.text).not.toContain("because the server restarted")
          expect(yield* Context.get(two, Job.Service).pendingBackground).toEqual([])
          // The next restart starts no turn for it.
          const told = asked.length
          yield* Scope.close(second, Exit.void)
          const third = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(third, Exit.void))
          const three = yield* server(third)
          yield* Context.get(three, SessionRestart.Service).resumeSuspendedSessions
          yield* Effect.sleep(500)
          expect(asked).toHaveLength(told)
        }),
      60_000,
    )

  // A reported child is not idle while a cell runs inside its turn: the model waits for the cell's answer. The restart
  // cut that turn, so it goes on, once, though nothing waits on what it says. Once the turn is over the same cell
  // running on starts none (above).
  it.live(
    "a reported child cut while a cell ran inside its turn goes on with that turn, once",
    () =>
      Effect.gen(function* () {
        const { daemon, llm, server, open } = yield* world
        const asked: { readonly child: boolean; readonly all: string }[] = []
        yield* llm.serve((request) => {
          const text = last(request)
          const all = JSON.stringify(request.messages)
          const child = all.includes("You are a subagent")
          asked.push({ child, all })
          if (!child && text.includes("spawn the child"))
            return TestLLM.toolCall("call-spawn", "subagent", {
              agent: "general",
              description: "restart child",
              prompt: "say hi",
            })
          return text.includes("run job-0")
            ? TestLLM.toolCall("call-cell", "cell", { command: COMMAND, mode: "foreground" })
            : TestLLM.text("ok", "ok")
        })
        const first = yield* Scope.make()
        const one = yield* server(first)
        const sessions = Context.get(one, Session.Service)
        const parent = yield* open(one)
        yield* cell(Context.get(one, LocationServiceMap.Service).get(parent.location), first)
        yield* sessions.prompt({ sessionID: parent.id, text: "spawn the child" })
        yield* until(() => asked.some((request) => request.child))
        const childID = (yield* sessions.descendants(parent.id))[0]!.id
        const heard = yield* reports(sessions, parent.id).pipe(
          Effect.repeat({ until: (found) => found.length === 1, times: 400, schedule: Schedule.spaced(25) }),
        )
        expect(heard).toHaveLength(1)
        yield* sessions.wait(parent.id)
        yield* sessions.synthetic({ sessionID: childID, text: "a watch fired: run job-0" })
        yield* until(() => daemon.processes.length === 1)
        yield* Effect.sleep(300)
        yield* Scope.close(first, Exit.void)
        daemon.processes.splice(0)

        const before = asked.length
        for (const _ of [0, 1]) {
          const scope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
          const two = yield* server(scope)
          const restarted = Context.get(two, Session.Service)
          yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
          yield* Effect.sleep(1_000)
          yield* restarted.wait(childID)
          yield* restarted.wait(parent.id)
          const turns = asked.slice(before)
          expect(turns.map((turn) => turn.child)).toEqual([true])
          expect(turns[0]!.all).toContain("The server restarted while you were working")
          expect(yield* reports(restarted, parent.id)).toHaveLength(1)
          yield* Scope.close(scope, Exit.void)
        }
      }),
    60_000,
  )

  // And never a false one: a continued call whose session was stopped, or archived, before the restart, and a
  // foreground cell call the user's interrupt cut (its mark stays, its turn ended interrupted), are told nothing and
  // woken by nothing, across two restarts.
  for (const end of ["stopped", "archived", "interrupted"] as const)
    it.live(
      `a ${end === "interrupted" ? "foreground cell call its turn's interrupt cut" : `continued shell of a session ${end} before the restart`}: no notice, no wake`,
      () =>
        Effect.gen(function* () {
          const { daemon, llm, server, open } = yield* world
          const seen = { child: [] as string[] }
          yield* llm.serve((request) => {
            const all = JSON.stringify(request.messages)
            const text = last(request)
            if (!all.includes("You are a subagent")) {
              if (text.includes("spawn the child"))
                return TestLLM.toolCall("call-spawn", "subagent", {
                  agent: "general",
                  description: "restart child",
                  prompt: "run job-0",
                })
              return TestLLM.text("parent ack", "parent-ack")
            }
            seen.child.push(text)
            if (text.includes("run job-0"))
              return TestLLM.toolCall("call-cell", "cell", {
                command: COMMAND,
                mode: end === "interrupted" ? "foreground" : "continued",
              })
            return TestLLM.text("waiting on job-0", "waiting")
          })
          const first = yield* Scope.make()
          const one = yield* server(first)
          const sessions = Context.get(one, Session.Service)
          const parent = yield* open(one)
          yield* cell(Context.get(one, LocationServiceMap.Service).get(parent.location), first)
          yield* sessions.prompt({ sessionID: parent.id, text: "spawn the child" })
          yield* until(() => daemon.processes.length === 1)
          const childID = (yield* sessions.descendants(parent.id))[0]!.id
          if (end === "interrupted") yield* sessions.interrupt(childID)
          else yield* until(() => seen.child.length >= 2)
          yield* sessions.wait(childID)
          if (end === "stopped") yield* sessions.stop(childID)
          if (end === "archived") yield* sessions.archive(childID)
          yield* sessions.wait(parent.id)
          const turns = seen.child.length
          yield* Scope.close(first, Exit.void)
          daemon.processes.splice(0)
          for (const round of [0, 1]) {
            const scope = yield* Scope.make()
            const two = yield* server(scope)
            const restarted = Context.get(two, Session.Service)
            yield* cell(Context.get(two, LocationServiceMap.Service).get(parent.location), scope)
            yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
            yield* Effect.sleep(500)
            yield* restarted.wait(childID)
            const notices = (yield* synthetic(restarted, childID)).filter((message) =>
              message.text.includes(`command="${COMMAND}"`),
            )
            expect(notices).toEqual([])
            expect(seen.child).toHaveLength(turns)
            if (round === 0) yield* Scope.close(scope, Exit.void)
            else yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
          }
        }),
    )
})

// A foreground cell call that outlived its turn and is no killed command of this restart. Cancelled while its server ran
// (its command with it), it leaves no mark, so the next boot tells nobody: `root` is the shape live hosts woke hours
// later. A mark whose command its session stopped is passed over. A mark an older server wrote may be a cancelled
// call's: its session is told at its next turn, and not woken. A root's own cut call is told the same way.
describe("a foreground cell call no work waits on at the restart", () => {
  const COMMAND = "sleep 600 # job-0"
  const cases = [
    { name: "a root's call, cancelled before the restart", child: false, cancel: true, mark: "own", told: 0 },
    { name: "a subagent's call, cancelled before the restart", child: true, cancel: true, mark: "own", told: 0 },
    {
      name: "a mark whose command its session stopped, handed over",
      child: true,
      cancel: true,
      mark: "stopped",
      told: 0,
    },
    { name: "a subagent's mark from an older server", child: true, cancel: false, mark: "older", told: 1 },
    { name: "a root's call cut by the restart", child: false, cancel: false, mark: "own", told: 1 },
    // Its job row, written by the server that took it over, is as old as the command.
    { name: "an earlier task's call, taken over and then killed", child: false, cancel: false, mark: "taken", told: 1 },
  ] as const
  for (const each of cases)
    it.live(`${each.name}: no turn, ${each.told ? "told once at the next turn" : "told nothing"}`, () =>
      Effect.gen(function* () {
        const { daemon, llm, server, open } = yield* world
        const calls: Fiber.Fiber<unknown, unknown>[] = []
        const cell = (located: ReturnType<LocationServiceMap.Interface["get"]>, scope: Scope.Scope) =>
          Tool.Service.use((registry) =>
            registry.transform((editor) =>
              editor.add({
                name: "cell",
                description: "Starts a shell call that outlives the cell.",
                input: Schema.Struct({ command: Schema.String }),
                options: { codemode: false },
                execute: (input, context) =>
                  registry.list().pipe(
                    Effect.flatMap((all) => {
                      const shell = all.find((tool) => tool.id === "shell")
                      if (!shell) return Effect.die(new Error("no shell tool"))
                      return Effect.forkIn(shell.execute(input, { ...context, progress: () => Effect.void }), scope)
                    }),
                    Effect.map((fiber) => {
                      calls.push(fiber)
                      return { content: "cell done" }
                    }),
                  ),
              }),
            ),
          ).pipe(Effect.provide(located), Scope.provide(scope))
        const asked: string[] = []
        yield* llm.serve((request) => {
          asked.push(JSON.stringify(request.messages))
          return last(request).includes("run job-0")
            ? TestLLM.toolCall("call-cell", "cell", { command: COMMAND })
            : TestLLM.text("ok", "ok")
        })

        const first = yield* Scope.make()
        const one = yield* server(first)
        const sessions = Context.get(one, Session.Service)
        const parent = yield* open(one)
        yield* cell(Context.get(one, LocationServiceMap.Service).get(parent.location), first)
        const session = each.child ? yield* sessions.create({ parentID: parent.id }) : parent
        yield* sessions.prompt({ sessionID: session.id, text: "run job-0" })
        yield* until(() => daemon.processes.length === 1)
        yield* sessions.wait(session.id)
        yield* sessions.wait(parent.id)
        const kv = Context.get(one, KV.Service)
        // The mark is written just after the command starts.
        const marks = yield* KV.scanAll(kv, "shell.inflight:").pipe(
          Effect.repeat({ until: (found) => found.length === 1, times: 200, schedule: Schedule.spaced(25) }),
        )
        expect(marks).toHaveLength(1)
        if (each.cancel) {
          yield* Fiber.interrupt(calls[0]!)
          yield* until(() => daemon.processes.every((command) => command.lifecycle.status === "exited"))
          yield* KV.scanAll(kv, "shell.inflight:").pipe(
            Effect.repeat({ until: (left) => left.length === 0, times: 200, schedule: Schedule.spaced(25) }),
          )
          expect(yield* KV.scanAll(kv, "shell.inflight:")).toEqual([])
        }
        const { cancelClears: _, ...older } = marks[0]!.value as Record<string, string | number | boolean>
        if (each.mark === "older") yield* kv.set(marks[0]!.key, older)
        if (each.mark === "stopped") yield* kv.set(marks[0]!.key, marks[0]!.value as typeof older)
        if (each.mark === "taken") {
          yield* sessions.prompt({ sessionID: session.id, text: "another task" })
          yield* sessions.wait(session.id)
        }
        const handedOver = each.mark === "stopped" || each.mark === "taken"
        if (handedOver) expect(yield* Context.get(one, PersistentPty.Service).handoff()).not.toBeNull()
        yield* Scope.close(first, Exit.void)
        if (!handedOver) daemon.processes.splice(0)

        const before = asked.length
        const told = (restarted: Session.Interface) =>
          restarted
            .context(session.id)
            .pipe(
              Effect.map((messages) =>
                messages.filter(
                  (message) => message.type === "synthetic" && message.text.includes(`command="${COMMAND}"`),
                ),
              ),
            )
        for (const round of [0, 1]) {
          const scope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
          const two = yield* server(scope)
          const restarted = Context.get(two, Session.Service)
          yield* Context.get(two, SessionRestart.Service).resumeSuspendedSessions
          yield* Effect.sleep(1_000)
          yield* restarted.wait(session.id)
          expect(asked).toHaveLength(before)
          if (round === 0) {
            yield* Scope.close(scope, Exit.void)
            daemon.processes.splice(0)
            continue
          }
          yield* restarted.prompt({ sessionID: session.id, text: "go on" })
          yield* restarted.wait(session.id)
          expect(yield* told(restarted)).toHaveLength(each.told)
          // One request answers the prompt (a new session's title is asked for apart), with the notice in it.
          expect(
            asked.slice(before).filter((all) => all.includes("go on") && all.includes("server restarted")),
          ).toHaveLength(each.told)
          yield* restarted.prompt({ sessionID: session.id, text: "and on" })
          yield* restarted.wait(session.id)
          expect(yield* told(restarted)).toHaveLength(each.told)
        }
      }),
    )
})

// Law: the notice of a command a restart cut names the job tool, once, as the last thing said of how it ended, exactly
// when a request of its session offers that tool, wherever the request puts it. The daemon's own line for a command it
// lost names it to nobody: a daemon killed outright leaves the command running, so a second run would be a double.
describe("the notice of a cut command names the job tool", () => {
  const JOB = "To run it again so that it survives a restart, start it with the job tool."
  const COMMAND = "sleep 600 # job-0"
  const LEGACY = "Nothing was rerun: check what it left behind, and run it again if it is still needed."
  const LOST = "Command was killed: the process daemon stopped"
  const OUTLIVES = "Runs a command that outlives the server."
  const deny = [{ action: "job", resource: "*", effect: "deny" as const }]
  type Case = {
    readonly name: string
    readonly tool?: "codemode" | "direct" | "runtime"
    readonly denied?: "agent" | "session"
    readonly foreground?: boolean
    readonly restart?: "none" | "handoff"
    readonly offered: boolean
  }
  const cases: ReadonlyArray<Case> = [
    { name: "with the tool", tool: "codemode", offered: true },
    { name: "with the tool, of a foreground call", tool: "codemode", foreground: true, offered: true },
    { name: "with the tool offered on its own", tool: "direct", offered: true },
    { name: "with the tool behind a runtime tool", tool: "runtime", offered: true },
    { name: "without the tool", offered: false },
    { name: "without the tool, of a foreground call", foreground: true, offered: false },
    { name: "whose agent is denied it", tool: "codemode", denied: "agent", offered: false },
    { name: "itself denied it", tool: "codemode", denied: "session", offered: false },
    { name: "itself denied it behind a runtime tool", tool: "runtime", denied: "session", offered: false },
    { name: "with the tool, lost with the daemon", tool: "codemode", restart: "none", offered: true },
    {
      name: "with the tool, taken over, then lost with the daemon",
      tool: "codemode",
      restart: "handoff",
      offered: true,
    },
  ]
  for (const each of cases)
    it.live(`a session ${each.name}`, () =>
      Effect.gen(function* () {
        const { daemon, llm, server, open } = yield* world
        yield* llm.serve((request) =>
          last(request).includes("run job-0")
            ? TestLLM.toolCall("call-shell", "shell", { command: COMMAND, background: !each.foreground })
            : TestLLM.text("ok", "ok"),
        )
        const first = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(first, Exit.void))
        const one = yield* server(first)
        const session = yield* open(one, each.denied === "session" ? deny : undefined)
        const setup = (context: typeof one, scope: Scope.Scope) =>
          Effect.gen(function* () {
            const registry = yield* Tool.Service
            const agents = yield* Agent.Service
            if (each.tool)
              yield* registry.transform((editor) => {
                editor.add({
                  name: "job",
                  description: OUTLIVES,
                  input: Schema.Struct({ command: Schema.String }),
                  ...(each.tool === "direct" ? { options: { codemode: false } } : {}),
                  execute: () => Effect.succeed({ content: "ok" }),
                })
                if (each.tool === "runtime")
                  editor.add({
                    name: "harness",
                    description: "Runs the session's tools.",
                    input: Schema.Struct({}),
                    options: {
                      codemode: false,
                      runtime: {
                        direct: ["shell"],
                        describe: (tools) => tools.map((tool) => tool.description).join("\n"),
                      },
                    },
                    execute: () => Effect.succeed({ content: "ok" }),
                  })
              })
            if (each.denied === "agent")
              yield* agents.transform((editor) =>
                editor.update(Agent.ID.make("build"), (agent) => {
                  agent.permissions.push(...deny)
                }),
              )
          }).pipe(
            Effect.provide(Context.get(context, LocationServiceMap.Service).get(session.location)),
            Scope.provide(scope),
          )
        yield* setup(one, first)
        yield* Context.get(one, Session.Service).prompt({ sessionID: session.id, text: "run job-0" })
        yield* until(() => daemon.processes.length === 1 && daemon.waiters(daemon.processes[0]!.id) > 0)
        if (!each.foreground) yield* Context.get(one, Session.Service).wait(session.id)
        const command = daemon.processes[0]!

        let current = one
        if (each.restart !== "none") {
          if (each.restart === "handoff")
            expect(yield* Context.get(one, PersistentPty.Service).handoff()).not.toBeNull()
          yield* Scope.close(first, Exit.void)
          if (each.restart === undefined) daemon.processes.splice(0)
          yield* until(() => daemon.waiters(command.id) === 0)
          const second = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(second, Exit.void))
          current = yield* server(second)
          yield* setup(current, second)
          yield* Context.get(current, SessionRestart.Service).resumeSuspendedSessions
        }
        if (each.restart !== undefined) {
          yield* until(() => daemon.waiters(command.id) > 0)
          daemon.drop(command.id)
        }

        const sessions = Context.get(current, Session.Service)
        const notices = yield* sessions.context(session.id).pipe(
          Effect.map((messages) =>
            messages.flatMap((message) =>
              message.type === "synthetic" && message.text.includes(`command="${COMMAND}"`) ? [message.text] : [],
            ),
          ),
          Effect.repeat({ until: (found) => found.length > 0, times: 400, schedule: Schedule.spaced(25) }),
        )
        yield* sessions.prompt({ sessionID: session.id, text: "what can you call?" })
        yield* sessions.wait(session.id)
        const request = (yield* llm.requests()).at(-1)!
        expect(last(request)).toContain("what can you call?")
        expect(JSON.stringify([request.tools, request.system, request.messages]).includes(OUTLIVES)).toBe(each.offered)

        const cut = each.restart === undefined
        expect(notices).toHaveLength(1)
        expect(notices[0]).toContain(cut ? LEGACY : LOST)
        expect(notices[0]!.split(JOB)).toHaveLength(cut && each.offered ? 2 : 1)
        const said = !cut ? "(no new output)" : each.offered ? JOB : LEGACY
        const lines = notices[0]!.split("\n").filter((line) => !line.startsWith("Its output up to"))
        expect(lines.at(-2)).toEndWith(said)
      }),
    )
})

// Law: a command no daemon knows after a restart is told as cancelled only when its process group is gone. While it is
// alive its session is told that it still runs, by the one notice and the one turn the cancellation would have had, and
// nothing of running it again: a server or a daemon killed outright leaves its commands running.
describe("cancelled is told only when the command is gone", () => {
  const COMMAND = "sleep 600 # job-0"
  const JOB = "start it with the job tool"
  type Case = {
    readonly name: string
    /** What runs in the command's process group; without it the daemon gives no pid. */
    readonly command?: string
    readonly foreground?: boolean
    readonly another?: boolean
    readonly state: "running" | "cancelled" | "unknown"
  }
  const cases: ReadonlyArray<Case> = [
    { name: "alive", command: "exec sleep 60", state: "running" },
    { name: "alive in what its ended shell left in its group", command: "sleep 60 & exit 0", state: "running" },
    { name: "alive, of a foreground call", command: "exec sleep 60", foreground: true, state: "running" },
    { name: "gone", command: "exit 0", state: "cancelled" },
    { name: "gone, its ID another command's by now", command: "exec sleep 60", another: true, state: "cancelled" },
    { name: "with no recorded process", state: "unknown" },
  ]
  for (const each of cases)
    it.live(`a command ${each.name}: ${each.state}`, () =>
      Effect.gen(function* () {
        const { daemon, llm, server, open } = yield* world
        const foreground = each.foreground === true
        const command = each.command ? yield* started(each.command) : undefined
        if (command && !each.command?.startsWith("exec")) yield* Effect.promise(() => command.ended)
        daemon.born.pid = command?.pid ?? null
        if (each.another) daemon.born.started_at = Date.now() - 3_600_000
        const notices: string[] = []
        yield* llm.serve((request) => {
          const text = last(request)
          if (text.includes("run job-0"))
            return TestLLM.toolCall("call-shell", "shell", { command: COMMAND, background: !foreground })
          if (JSON.stringify(request.messages).includes("background-result")) notices.push(text)
          return TestLLM.text("ok", "ok")
        })
        const first = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(first, Exit.void))
        const one = yield* server(first)
        const session = yield* open(one)
        yield* Context.get(one, Session.Service).prompt({ sessionID: session.id, text: "run job-0" })
        yield* until(() => daemon.processes.length === 1 && daemon.waiters(daemon.processes[0]!.id) > 0)
        if (!foreground) yield* Context.get(one, Session.Service).wait(session.id)

        // The daemon goes with every record of the command; the command's own process does not.
        yield* Scope.close(first, Exit.void)
        daemon.processes.splice(0)
        const boot = Effect.gen(function* () {
          const scope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
          const next = yield* server(scope)
          yield* Tool.Service.use((tools) =>
            tools.transform((editor) =>
              editor.add({
                name: "job",
                description: "Runs a command that outlives the server.",
                input: Schema.Struct({ command: Schema.String }),
                execute: () => Effect.succeed({ content: "ok" }),
              }),
            ),
          ).pipe(
            Effect.provide(Context.get(next, LocationServiceMap.Service).get(session.location)),
            Scope.provide(scope),
          )
          yield* Context.get(next, SessionRestart.Service).resumeSuspendedSessions
          return { scope, sessions: Context.get(next, Session.Service) }
        })
        const told = (sessions: Session.Interface) =>
          sessions
            .context(session.id)
            .pipe(
              Effect.map((messages) =>
                messages.flatMap((message) =>
                  message.type === "synthetic" && message.metadata?.source === "shell" ? [message] : [],
                ),
              ),
            )
        const two = yield* boot
        yield* until(() => notices.length > 0)
        yield* two.sessions.wait(session.id)
        const [notice, ...rest] = yield* told(two.sessions)
        expect(rest).toEqual([])
        expect(notice!.metadata).toMatchObject({ state: each.state })
        const text = notice!.text
        expect(text).toContain(` state="${each.state}" `)
        const gone = each.state === "cancelled"
        expect(text.includes("Command cancelled")).toBe(gone)
        expect(text.includes("run it again")).toBe(gone)
        expect(text.includes(JOB)).toBe(gone)
        expect(text.includes("No record of its end will come")).toBe(each.state === "running")
        if (each.state === "running") expect(text).toContain(`still running under pid ${command!.pid} `)
        if (each.state === "unknown") expect(text).toContain("Whether it is still running is not known")

        // One turn told it, and the next restart tells it to nobody again.
        yield* Scope.close(two.scope, Exit.void)
        const three = yield* boot
        yield* Effect.sleep(300)
        expect(yield* told(three.sessions)).toHaveLength(1)
        expect(notices).toHaveLength(1)
      }),
    )
})

// Law: a lost command gives its session one turn, whose first request has the notice and what a plugin that waited on the
// command wrote. The plugin writes as soon as its Location runs, while the sweep still looks for the command's process.
describe("a lost command and the plugin that waited on it start one turn", () => {
  const LETTER = "the cell that waited on the command was lost"
  for (const old of ["stopped", "still there"])
    for (const owner of ["idle", "cut mid-turn"])
      for (const fate of ["alive", "gone"])
        it.live(`the old server ${old}, its session ${owner}, the command ${fate}`, () =>
          Effect.gen(function* () {
            const { daemon, llm, server, open } = yield* world
            const command = yield* started(fate === "alive" ? "exec sleep 60" : "exit 0")
            if (fate === "gone") yield* Effect.promise(() => command.ended)
            daemon.born.pid = command.pid
            let next = false
            const asked: string[] = []
            yield* llm.serve((request) => {
              const text = last(request)
              if (next) {
                const all = JSON.stringify(request.messages)
                if (!all.includes("Reply with only the title")) asked.push(all)
                return TestLLM.text("ok", "ok")
              }
              if (text.includes("run job-0"))
                return TestLLM.toolCall("call-shell", "shell", { command: "sleep 600 # job-0", background: true })
              return owner === "idle" ? TestLLM.text("ok", "ok") : Stream.never
            })
            const first = yield* Scope.make()
            yield* Effect.addFinalizer(() => Scope.close(first, Exit.void))
            const one = yield* server(first)
            const session = yield* open(one)
            yield* Context.get(one, Session.Service).prompt({ sessionID: session.id, text: "run job-0" })
            yield* until(() => daemon.processes.length === 1 && daemon.waiters(daemon.processes[0]!.id) > 0)
            if (owner === "idle") yield* Context.get(one, Session.Service).wait(session.id)
            else yield* Effect.sleep(200)
            if (old === "stopped") yield* Scope.close(first, Exit.void)
            daemon.processes.splice(0)
            next = true

            const scope = yield* Scope.make()
            yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
            const two = yield* server(scope)
            const sessions = Context.get(two, Session.Service)
            const writes = Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(
              Effect.provide(Context.get(two, LocationServiceMap.Service).get(session.location)),
              Scope.provide(scope),
              Effect.andThen(
                sessions.synthetic({ sessionID: session.id, text: LETTER, description: "lost cell", source: "plugin" }),
              ),
            )
            yield* Effect.all([Context.get(two, SessionRestart.Service).resumeSuspendedSessions, writes], {
              concurrency: "unbounded",
              discard: true,
            })
            yield* until(() => asked.length > 0)
            yield* sessions.wait(session.id)
            yield* Effect.sleep(300)
            yield* sessions.wait(session.id)
            expect(asked).toHaveLength(1)
            expect(asked[0]).toContain(LETTER)
            expect(asked[0]).toContain(fate === "alive" ? "still running under pid" : "Command cancelled")
            const [notice, ...rest] = (yield* sessions.context(session.id)).flatMap((message) =>
              message.type === "synthetic" && message.metadata?.source === "shell" ? [message.metadata] : [],
            )
            expect(rest).toEqual([])
            // What the text says, for a plugin to read.
            expect(notice).toMatchObject({ state: fate === "alive" ? "running" : "cancelled", endFollows: false })
          }),
        )

  it.live("the user's own prompt starts its turn without waiting for the sweep", () =>
    Effect.gen(function* () {
      const { daemon, llm, server, open } = yield* world
      let answered = 0
      yield* llm.serve((request) => {
        const text = last(request)
        if (text.includes("run job-0"))
          return TestLLM.toolCall("call-shell", "shell", { command: "sleep 600 # job-0", background: true })
        if (text.includes("my own question")) answered++
        return TestLLM.text("ok", "ok")
      })
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const one = yield* server(scope)
      const session = yield* open(one)
      const sessions = Context.get(one, Session.Service)
      yield* sessions.prompt({ sessionID: session.id, text: "run job-0" })
      yield* until(() => daemon.processes.length === 1 && daemon.waiters(daemon.processes[0]!.id) > 0)
      yield* sessions.wait(session.id)
      // The hold alone, as of a sweep that has not yet told the session. A prompt from before it is the sweep's to start.
      yield* sessions.prompt({ sessionID: session.id, text: "an earlier question", resume: false })
      const letGo = yield* Context.get(one, SessionExecution.Service).holdStarts!(new Set([session.id]))
      yield* sessions.synthetic({ sessionID: session.id, text: LETTER, description: "lost cell", source: "plugin" })
      yield* Effect.sleep(300)
      expect(yield* Context.get(one, SessionExecution.Service).isActive(session.id)).toBe(false)
      expect(JSON.stringify(yield* sessions.context(session.id))).not.toContain(LETTER)
      yield* sessions.prompt({ sessionID: session.id, text: "my own question" })
      yield* until(() => answered > 0)
      yield* sessions.wait(session.id)
      // The bell that rang meanwhile has nothing behind it by now.
      const before = (yield* llm.requests()).length
      yield* letGo
      yield* Effect.sleep(300)
      expect(yield* llm.requests()).toHaveLength(before)
    }),
  )
})

// The sweep's hold is over with the sweep, however that ends.
describe("a sweep cut short", () => {
  const LETTER = "the cell that waited on the command was lost"
  for (const cut of [false, true])
    it.live(`${cut ? "by an interruption" : "by a failure"} leaves no session held`, () =>
      Effect.gen(function* () {
        const { llm, server, open } = yield* world
        let answered = 0
        yield* llm.serve((request) => {
          if (JSON.stringify(request.messages).includes(LETTER)) answered++
          return TestLLM.text("ok", "ok")
        })
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const one = yield* server(scope)
        const session = yield* open(one)
        const sessions = Context.get(one, Session.Service)
        const execution = Context.get(one, SessionExecution.Service)
        const letter = sessions.synthetic({
          sessionID: session.id,
          text: LETTER,
          description: "lost cell",
          source: "plugin",
        })
        yield* execution.holdStarts!([session.id]).pipe(
          Effect.andThen(letter),
          Effect.andThen(cut ? Effect.interrupt : Effect.fail("cut short")),
          Effect.scoped,
          Effect.exit,
        )
        yield* Effect.sleep(300)
        // The server is going: the next one hears the bell. This one is free to, if it lives on.
        if (cut) {
          expect(answered).toBe(0)
          yield* execution.poke(session.id)
        }
        yield* until(() => answered > 0)
        yield* sessions.wait(session.id)
        expect(answered).toBe(1)
      }),
    )
})
