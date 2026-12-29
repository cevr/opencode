import type { FileSystem } from "@opencode/core/filesystem"
import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { CodeModeRepl } from "@opencode/core/codemode/repl"
import { CodeModeSnapshotFile } from "@opencode/core/codemode/snapshot-file"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { Model } from "@opencode/core/model"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionDoorbell } from "@opencode/core/session/doorbell"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionAwaited } from "@opencode/core/session/execution/awaited"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Context, DateTime, Deferred, Effect, Exit, Fiber, Layer, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import { makeLocationServiceMap } from "./fixture/location-service-map"
import { testEffect } from "./lib/effect"

// Fork (plugin holds): `experimental.subagent.report` answered "held": the report waits for the parent's next turn.
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionStore.node,
      SessionInbox.node,
      Job.node,
      KV.node,
      CodeModeRepl.node,
      CodeModeSnapshotFile.node,
      Session.node,
      PluginHooks.node,
    ]),
  ),
)

type SessionID = SessionSchema.ID
type Report = PluginHooks.Domains["session"]["experimental.subagent.report"]

const parent = SessionSchema.ID.make("ses_held_parent")
const child = SessionSchema.ID.make("ses_held_child")
const encodeMessage = Schema.encodeSync(SessionMessage.Info)

/** A server's life over the test's database: the real execution and restart sweep, with a runner that only promotes. */
const boot = Effect.fnUntraced(function* (input: {
  readonly turns: string[][]
  readonly during?: Effect.Effect<void>
}) {
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const database = yield* Database.Service
  const bus = yield* Bus.Service
  const store = yield* SessionStore.Service
  const jobs = yield* Job.Service
  const sessions = yield* Session.Service
  const inbox = yield* SessionInbox.Service
  const hooks = yield* PluginHooks.Service
  const sessionLayer = Layer.effect(
    Session.Service,
    Effect.gen(function* () {
      const execution = yield* SessionExecution.Service
      return Session.Service.of({
        ...sessions,
        synthetic: (request) =>
          sessions
            .synthetic({ ...request, resume: false })
            .pipe(Effect.tap(() => (request.resume === false ? Effect.void : execution.wake(request.sessionID)))),
      })
    }),
  )
  const runner = Layer.succeed(
    SessionRunner.Service,
    SessionRunner.Service.of({
      drain: ({ sessionID }) =>
        Effect.gen(function* () {
          const before = (yield* SessionInbox.list(database.db, sessionID)).map((item) => item.id)
          const promoted = yield* inbox.promote(sessionID, "input", undefined, true)
          if (sessionID === parent && promoted) {
            const left = new Set((yield* SessionInbox.list(database.db, parent)).map((item) => item.id))
            const read = yield* store.messages({ sessionID: parent, order: "asc" })
            input.turns.push(
              read.flatMap((message) =>
                before.includes(message.id) && !left.has(message.id) && "text" in message ? [message.text] : [],
              ),
            )
            if (input.during) yield* input.during
          }
          if (sessionID === child && promoted) yield* answer(database)
          return SessionRunner.DrainResult.Complete()
        }).pipe(Effect.orDie),
    }),
  )
  const locations = Layer.effect(
    LocationServiceMap.Service,
    makeLocationServiceMap(
      () =>
        // Settlement needs only the runner, the flag and the plugins' hooks from the Location graph.
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
        Layer.mergeAll(
          runner,
          Flag.testLayer([], { overrides: "" }),
          Layer.succeed(PluginHooks.Service, hooks),
        ) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
    ),
  )
  const context = yield* Layer.buildWithScope(
    SessionRestart.layer().pipe(
      Layer.provideMerge(sessionLayer),
      Layer.provideMerge(Layer.fresh(SessionExecution.layer)),
      Layer.provide(Layer.succeed(Database.Service, database)),
      Layer.provide(Layer.succeed(Bus.Service, bus)),
      Layer.provide(Layer.succeed(SessionStore.Service, store)),
      Layer.provide(Layer.succeed(Job.Service, jobs)),
      Layer.provide(Layer.succeed(SessionInbox.Service, inbox)),
      Layer.provide(
        AppNodeBuilder.build(Instance.node, [LocationServiceMap.node.replace(locations)]).pipe(Layer.fresh),
      ),
    ),
    scope,
  )
  const execution = Context.get(context, SessionExecution.Service)
  const send = (sessionID: SessionID, text: string) =>
    inbox
      .admit({
        id: SessionMessage.ID.create(),
        sessionID,
        item: { type: "user", payload: { text }, delivery: "queue" },
        wake: true,
      })
      .pipe(Effect.andThen(execution.wake(sessionID)))
  return {
    execution,
    send,
    restart: Context.get(context, SessionRestart.Service).resumeSuspendedSessions,
    /** Gives the child a task and waits for its report's delivery and any turn it started. */
    task: (text: string) =>
      send(child, text).pipe(Effect.andThen(execution.awaitIdle(child)), Effect.andThen(execution.awaitIdle(parent))),
    prompt: (text: string) => send(parent, text).pipe(Effect.andThen(execution.awaitIdle(parent))),
    stop: Scope.close(scope, Exit.void),
  }
})

/** The child's answer to its latest task: "Answer to <task>". */
const answer = Effect.fnUntraced(function* (database: Database.Service["Service"]) {
  const task = (yield* database.db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, child))
    .all()
    .pipe(Effect.orDie)).findLast((row) => row.type === "user")
  const text = task && "text" in task.data ? String(task.data.text) : ""
  const seq = (yield* Bus.latestSequence(database.db, child)) + 1
  const id = SessionMessage.ID.create()
  const {
    id: _,
    type,
    ...data
  } = encodeMessage(
    SessionMessage.Assistant.make({
      id,
      type: "assistant",
      agent: Agent.ID.make("build"),
      model: { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") },
      content: [SessionMessage.AssistantText.make({ type: "text", text: `Answer to ${text}` })],
      time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
    }),
  )
  yield* database.db
    .insert(SessionMessageTable)
    .values({ id, session_id: child, type, seq, time_created: 0, data })
    .run()
    .pipe(Effect.orDie)
})

const seed = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  const row = (id: SessionID) => ({
    id,
    project_id: Project.ID.global,
    slug: id,
    directory: "/project",
    title: id,
    version: "test",
  })
  yield* db
    .insert(SessionTable)
    .values([row(parent), { ...row(child), parent_id: parent, agent: Agent.ID.make("explore"), title: "Audit" }])
    .run()
    .pipe(Effect.orDie)
})

const onReport = (callback: (event: Report) => Effect.Effect<void>) =>
  PluginHooks.Service.use((hooks) => hooks.register("session", "experimental.subagent.report", callback))
const hold = (event: Report) => Effect.sync(() => void (event.answer = "held"))
const waiting = Effect.gen(function* () {
  const { db } = yield* Database.Service
  return {
    texts: (yield* SessionInbox.list(db, parent)).map((item) => (item.type === "synthetic" ? item.payload.text : "")),
    rings: yield* SessionDoorbell.peek(db, parent),
  }
})

describe("a subagent's report a plugin holds", () => {
  it.effect("starts no turn, is read once at the parent's next one, and a later report still wakes", () =>
    Effect.gen(function* () {
      yield* seed
      const asked: Report[] = []
      const registration = yield* onReport((event) =>
        Effect.sync(() => void asked.push(event)).pipe(Effect.andThen(hold(event))),
      )
      const turns: string[][] = []
      const server = yield* boot({ turns })
      yield* server.task("one")

      expect(turns).toEqual([])
      const held = yield* waiting
      expect(held.rings).toBe(false)
      expect(held.texts).toEqual([expect.stringContaining("Answer to one")])
      expect(asked).toMatchObject([
        {
          sessionID: parent,
          childID: child,
          report: { agent: "explore", description: "Audit", status: "completed", text: "Answer to one" },
        },
      ])

      yield* server.prompt("Go on")
      expect(turns).toEqual([[expect.stringContaining("Answer to one"), "Go on"]])
      yield* server.prompt("And on")
      expect(turns.slice(1)).toEqual([["And on"]])

      yield* registration.dispose
      yield* server.task("two")
      expect(turns.slice(2)).toEqual([[expect.stringContaining("Answer to two")]])
      expect((yield* waiting).texts).toEqual([])
    }),
  )

  it.effect("a later report the plugin does not hold wakes the parent, and both are read", () =>
    Effect.gen(function* () {
      yield* seed
      yield* onReport((event) => (event.report.text.includes("one") ? hold(event) : Effect.void))
      const turns: string[][] = []
      const server = yield* boot({ turns })
      yield* server.task("one")
      expect(turns).toEqual([])
      yield* server.task("two")
      expect(turns).toEqual([[expect.stringContaining("Answer to one"), expect.stringContaining("Answer to two")]])
    }),
  )

  it.effect("a question of the child wakes the parent and takes the held report with it", () =>
    Effect.gen(function* () {
      yield* seed
      yield* onReport(hold)
      const turns: string[][] = []
      const server = yield* boot({ turns })
      yield* server.task("one")
      const inbox = yield* SessionInbox.Service
      yield* inbox.admit({
        id: SessionMessage.ID.create(),
        sessionID: parent,
        item: {
          type: "synthetic",
          payload: SessionInbox.SyntheticPayload.make({
            text: "Which one?",
            metadata: { source: "question", childID: child },
          }),
          delivery: "steer",
        },
        wake: true,
      })
      yield* server.execution.wake(parent)
      yield* server.execution.awaitIdle(parent)
      expect(turns).toEqual([[expect.stringContaining("Answer to one"), "Which one?"]])
    }),
  )

  it.effect("a waiting child's held words settle nothing: its answer once the work ends is the one result", () =>
    Effect.gen(function* () {
      yield* seed
      const asked: Report[] = []
      yield* onReport((event) => Effect.sync(() => void asked.push(event)).pipe(Effect.andThen(hold(event))))
      const { db } = yield* Database.Service
      const kv = yield* KV.Service
      const jobs = yield* Job.Service
      const inbox = yield* SessionInbox.Service
      const ended = yield* Deferred.make<string>()
      yield* jobs.start({
        id: "sh_server",
        type: "shell",
        recovery: { kind: "shell", sessionID: child, shellID: "sh_server", command: "serve", detached: true },
        background: true,
        run: Deferred.await(ended),
      })
      const sources = SessionInbox.list(db, parent).pipe(
        Effect.map((items) => items.map((item) => (item.type === "synthetic" ? item.payload.metadata?.source : ""))),
      )
      const owner = SessionAwaited.standing(kv, db, child, parent).pipe(Effect.map((standing) => standing.owner))
      const turns: string[][] = []
      const server = yield* boot({ turns })
      yield* server.task("one")

      expect(turns).toEqual([])
      expect((yield* waiting).rings).toBe(false)
      expect(asked.map((event) => event.report.text)).toEqual(["Answer to one"])
      expect(yield* sources).toEqual(["subagent-progress"])
      expect(yield* owner).toBe("owing")

      yield* Deferred.succeed(ended, "done")
      yield* jobs.wait({ id: "sh_server" })
      yield* inbox.admit({
        id: SessionMessage.ID.create(),
        sessionID: child,
        item: { type: "synthetic", payload: SessionInbox.SyntheticPayload.make({ text: "ended" }), delivery: "steer" },
        wake: true,
      })
      yield* server.execution.wake(child)
      yield* server.execution.awaitIdle(child)
      expect(turns).toEqual([])
      expect(yield* sources).toEqual(["subagent-progress", "subagent"])
      expect(yield* owner).toBe("reported")
    }),
  )

  it.effect("survives a restart held, and is read once after it", () =>
    Effect.gen(function* () {
      yield* seed
      yield* onReport(hold)
      const before: string[][] = []
      const first = yield* boot({ turns: before })
      yield* first.task("one")
      yield* first.stop

      const turns: string[][] = []
      const server = yield* boot({ turns })
      yield* server.restart
      yield* server.execution.awaitIdle(parent)
      expect([...before, ...turns]).toEqual([])
      expect(yield* waiting).toEqual({ texts: [expect.stringContaining("Answer to one")], rings: false })
      yield* server.prompt("Go on")
      yield* server.prompt("And on")
      expect(turns).toEqual([[expect.stringContaining("Answer to one"), "Go on"], ["And on"]])
    }),
  )

  it.effect("a restart that replays a report already admitted held rings nothing for it", () =>
    Effect.gen(function* () {
      yield* seed
      yield* onReport(hold)
      const first = yield* boot({ turns: [] })
      yield* first.task("one")
      yield* first.stop
      // The server died between the report's admission and its acknowledgement: its outbox row is still there.
      const { db } = yield* Database.Service
      const [item] = yield* SessionInbox.list(db, parent)
      yield* db
        .insert(JobTable)
        .values({
          notification_id: item!.id,
          id: child,
          session_id: parent,
          child_session_id: child,
          kind: "subagent",
          title: "Audit",
          status: "completed",
          output: "Answer to one",
          error: null,
          recovery: {
            kind: "subagent",
            parentSessionID: parent,
            childSessionID: child,
            agent: "explore",
            description: "Audit",
          },
          time_created: 1,
          time_updated: 1,
        })
        .run()
        .pipe(Effect.orDie)

      const turns: string[][] = []
      const server = yield* boot({ turns })
      yield* server.restart
      yield* server.execution.awaitIdle(parent)
      expect(turns).toEqual([])
      expect((yield* waiting).texts).toHaveLength(1)
      expect(yield* db.select().from(JobTable).all().pipe(Effect.orDie)).toEqual([])
      yield* server.prompt("Go on")
      expect(turns).toEqual([[expect.stringContaining("Answer to one"), "Go on"]])
    }),
  )

  for (const [name, callback] of [
    ["answers nothing", () => Effect.void],
    ["answers anything else", (event: Report) => Effect.sync(() => void Object.assign(event, { answer: "later" }))],
    ["dies after answering", (event: Report) => hold(event).pipe(Effect.andThen(Effect.die(new Error("broken"))))],
    [
      "throws",
      (): Effect.Effect<void> => {
        throw new Error("broken")
      },
    ],
  ] as const) {
    it.effect(`wakes as today when the hook ${name}`, () =>
      Effect.gen(function* () {
        yield* seed
        yield* onReport(callback)
        const turns: string[][] = []
        const server = yield* boot({ turns })
        yield* server.task("one")
        expect(turns).toEqual([[expect.stringContaining("Answer to one")]])
      }),
    )
  }

  it.effect("wakes as today when the hook does not answer in time, even one that cannot be interrupted", () =>
    Effect.gen(function* () {
      yield* seed
      const entered = yield* Deferred.make<void>()
      const never = yield* Deferred.make<void>()
      yield* onReport((event) =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(never)),
          Effect.andThen(hold(event)),
          Effect.uninterruptible,
        ),
      )
      const turns: string[][] = []
      const server = yield* boot({ turns })
      const run = yield* server.task("one").pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      expect(turns).toEqual([])
      yield* TestClock.adjust("5 seconds")
      yield* Fiber.join(run)
      expect(turns).toEqual([[expect.stringContaining("Answer to one")]])
      yield* Deferred.succeed(never, undefined)
    }),
  )

  // Where the admission lands against the parent's turn: during it, and with input already waiting for the next one.
  for (const queued of [false, true]) {
    it.effect(
      `admitted during the parent's turn${queued ? " with a prompt queued behind it" : ""}, it adds no turn`,
      () =>
        Effect.gen(function* () {
          yield* seed
          yield* onReport(hold)
          const started = yield* Deferred.make<void>()
          const finish = yield* Deferred.make<void>()
          const turns: string[][] = []
          const server = yield* boot({
            turns,
            during: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
          })
          const run = yield* server.prompt("Work").pipe(Effect.forkChild)
          yield* Deferred.await(started)
          if (queued) yield* server.send(parent, "Next")
          yield* server.send(child, "one")
          yield* server.execution.awaitIdle(child)
          expect((yield* waiting).texts.at(-1)).toContain("Answer to one")
          yield* Deferred.succeed(finish, undefined)
          yield* Fiber.join(run)
          yield* server.execution.awaitIdle(parent)
          if (!queued) {
            expect(turns).toEqual([["Work"]])
            yield* server.prompt("Next")
          }
          expect(turns).toHaveLength(2)
          expect(turns[0]).toEqual(["Work"])
          expect(turns[1]).toHaveLength(2)
          expect(turns[1]).toContain("Next")
          expect(turns[1]).toContainEqual(expect.stringContaining("Answer to one"))
          expect((yield* waiting).texts).toEqual([])
        }),
    )
  }
})
