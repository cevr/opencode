import { describe, expect } from "bun:test"
import fc from "fast-check"
import path from "path"
import { eq, sql } from "drizzle-orm"
import { AI, AIError } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "../../ai/test/lib/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { ExternalAgent as ExternalAgents } from "@opencode/core/external-agent"
import type { ExternalAgent } from "@opencode/plugin/effect/agent"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { Shell } from "@opencode/core/shell"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { Tool } from "@opencode/core/tool"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Model } from "@opencode/core/model"
import { Money } from "@opencode/schema/money"
import { Event as JobEvent } from "@opencode/schema/job"
import { Permission } from "@opencode/core/permission"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { ShellSelect } from "@opencode/core/shell/select"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Ref,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"
import { host } from "./plugin/host"
import { languageModel } from "../../ai/test/lib/model"

const e2e = testEffect(Layer.empty)

const pluginSupervisor = makeLocationNode({
  name: "test/subagent-idle-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* registerToolPlugin(SubagentTool.Plugin, {}, (name, callback) => hooks.register("tool", name, callback))
      yield* registerToolPlugin(ShellTool.Plugin)
    }),
  ),
  deps: [
    Agent.node,
    ExternalAgents.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Job.node,
    Location.node,
    Model.node,
    Permission.node,
    PluginHooks.node,
    Session.node,
    Shell.node,
    RipgrepBinary.node,
    ShellSelect.node,
    Bus.node,
    SubagentJob.node,
    Tool.node,
  ],
})

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  SessionRestart.node,
  LocationServiceMap.node,
  SessionStore.node,
  KV.node,
])

const modelLayer = Layer.succeed(
  SessionRunnerModel.Service,
  SessionRunnerModel.Service.of({
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    resolve: (_session, _available, request) =>
      Effect.succeed(
        SessionRunnerModel.resolved(
          languageModel({
            id: request.agent,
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

const llmLayer = TestLLM.layer({ fallback: TestLLM.text("parent ack", "parent-ack") })

/** Dies on the first synthetic admission, as if the process died after the child's terminal commit. */
const crashInbox = (crashed: Deferred.Deferred<void>) =>
  makeGlobalNode({
    service: SessionInbox.Service,
    layer: Layer.effect(
      SessionInbox.Service,
      (SessionInbox.make() as unknown as Effect.Effect<SessionInbox.Interface>).pipe(
        Effect.map((inner) => {
          // Capture the original method before overriding the same object; calling `inner.admit`
          // from the wrapper would recurse into itself.
          const original = inner.admit
          const fired = Ref.makeUnsafe(false)
          const admit = (request: {
            readonly id: SessionMessage.ID
            readonly sessionID: Session.ID
            readonly item: SessionInbox.Item
          }) =>
            Effect.gen(function* () {
              if (request.item.type === "synthetic" && !(yield* Ref.get(fired))) {
                yield* Ref.set(fired, true)
                yield* Deferred.succeed(crashed, undefined)
                return yield* Effect.die(new Error("simulated crash before subagent report delivery"))
              }
              return yield* original(request)
            })
          return Object.assign(inner, { admit })
        }),
      ),
    ),
    deps: [Database.node, Bus.node],
  })

/** Holds the first subagent report admission until released, keeping its child in the settlement window. */
const holdInbox = (reached: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
  makeGlobalNode({
    service: SessionInbox.Service,
    layer: Layer.effect(
      SessionInbox.Service,
      (SessionInbox.make() as unknown as Effect.Effect<SessionInbox.Interface>).pipe(
        Effect.map((inner) => {
          const original = inner.admit
          const held = Ref.makeUnsafe(false)
          const admit = (request: {
            readonly id: SessionMessage.ID
            readonly sessionID: Session.ID
            readonly item: SessionInbox.Item
          }) =>
            Effect.gen(function* () {
              if (request.item.type === "synthetic" && !(yield* Ref.getAndSet(held, true))) {
                yield* Deferred.succeed(reached, undefined)
                yield* Deferred.await(release)
              }
              return yield* original(request)
            })
          return Object.assign(inner, { admit })
        }),
      ),
    ),
    deps: [Database.node, Bus.node],
  })

type InboxNode = ReturnType<typeof crashInbox>

// Keep the SQLite image at acknowledgement, before the caller can ring the parent's doorbell.
const snapshotOnAck = (file: string) =>
  makeGlobalNode({
    service: Job.Service,
    deps: [Database.node],
    layer: Layer.effect(
      Job.Service,
      Effect.gen(function* () {
        const jobs = yield* Job.make
        const database = yield* Database.Service
        return Job.Service.of({
          ...jobs,
          completeBackground: (...args) =>
            jobs
              .completeBackground(...args)
              .pipe(Effect.andThen(database.db.run(sql`VACUUM INTO ${file}`).pipe(Effect.orDie)), Effect.asVoid),
        })
      }),
    ),
  })

type Response = ReturnType<typeof TestLLM.text> | ReturnType<typeof TestLLM.failAfter>

const script = (responses: Record<string, ReadonlyArray<Response>>) => {
  const queues = new Map(Object.entries(responses).map(([agent, queue]) => [agent, [...queue]]))
  return (request: { readonly model: { readonly id: string } }) => {
    const next = queues.get(request.model.id)?.shift()
    if (next) return next
    return TestLLM.text("unexpected request", "unexpected")
  }
}

const boot = (
  scope: Scope.Scope,
  input: {
    readonly database: string
    readonly global: Context.Context<Global.Service>
    readonly llm: Context.Context<AI.Service>
    readonly inbox?: InboxNode
    readonly snapshotOnAck?: string
  },
) =>
  Effect.gen(function* () {
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(nodes, [
        Database.node.replace(Database.configured({ path: input.database })),
        Global.node.replace(Layer.succeedContext(input.global)),
        offlineModels,
        PluginSupervisor.node.replace(pluginSupervisor),
        LayerNodePlatform.aiClient.replace(Layer.succeedContext(input.llm)),
        SessionRunnerModel.node.replace(modelLayer),
        ...(input.inbox ? [SessionInbox.node.replace(input.inbox)] : []),
        ...(input.snapshotOnAck ? [Job.node.replace(snapshotOnAck(input.snapshotOnAck))] : []),
      ]),
      scope,
    )
    return {
      context,
      sessions: Context.get(context, Session.Service),
      execution: Context.get(context, SessionExecution.Service),
      jobs: Context.get(context, Job.Service),
      restart: Context.get(context, SessionRestart.Service),
      database: Context.get(context, Database.Service),
      store: Context.get(context, SessionStore.Service),
      locations: Context.get(context, LocationServiceMap.Service),
    }
  })

type HarnessInput = {
  readonly snapshotOnAck?: string
  readonly config?: Record<string, unknown>
  readonly database?: string
  readonly inbox?: InboxNode
}

const setup = Effect.fnUntraced(function* (input?: HarnessInput) {
  const dir = yield* tmpdirScoped()
  if (input?.config)
    yield* Effect.promise(() => Bun.write(path.join(dir.path, "opencode.json"), JSON.stringify(input.config)))
  const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
  const global = yield* Layer.buildWithScope(tempGlobalLayer, yield* Effect.scope)
  const llmContext = yield* Layer.buildWithScope(llmLayer, yield* Effect.scope)
  return {
    dir,
    location,
    global,
    llmContext,
    llm: Context.get(llmContext, TestLLM.Test),
    database: input?.database ?? ":memory:",
  }
})

const prepareLocation = (
  app: { readonly locations: Context.Service.Shape<typeof LocationServiceMap.Service> },
  location: Location.Ref,
) =>
  Effect.gen(function* () {
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(app.locations.get(location)))
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) => {
        for (const id of ["build", "reviewer", "fallback"]) {
          editor.update(Agent.ID.make(id), (agent) => {
            agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
          })
        }
        editor.update(toolIdentity.agent, (agent) => {
          agent.mode = "primary"
        })
        for (const id of ["reviewer", "fallback"]) {
          editor.update(Agent.ID.make(id), (agent) => {
            agent.mode = "subagent"
          })
        }
      }),
    ).pipe(Effect.provide(app.locations.get(location)))
  })

const harness = Effect.fnUntraced(function* (input?: HarnessInput) {
  const base = yield* setup(input)
  const app = yield* boot(yield* Effect.scope, {
    database: base.database,
    global: base.global,
    llm: base.llmContext,
    inbox: input?.inbox,
    snapshotOnAck: input?.snapshotOnAck,
  })
  yield* prepareLocation(app, base.location)
  const registry = yield* Tool.Service.pipe(Effect.provide(app.locations.get(base.location)))
  const parent = yield* app.sessions.create({
    location: base.location,
    model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
  })
  const call = (id: string, input: Record<string, unknown> = {}, sessionID = parent.id) =>
    executeTool(registry, {
      sessionID,
      ...toolIdentity,
      call: {
        type: "tool-call" as const,
        id,
        name: SubagentTool.name,
        input: { agent: "reviewer", description: "review", prompt: "review this", ...input },
      },
    })
  return { ...base, ...app, registry, parent, call }
})

const outputSessionID = (value: unknown) =>
  Schema.decodeUnknownSync(Schema.Struct({ sessionID: Session.ID }))(value).sessionID

/** Waits until `sessionID` has an assistant reply containing `text`. */
const waitForText = (app: { readonly sessions: Session.Interface }, sessionID: Session.ID, text: string) =>
  app.sessions.context(sessionID).pipe(
    Effect.map((messages) =>
      messages.some(
        (message) =>
          message.type === "assistant" &&
          message.content.some((part) => part.type === "text" && part.text.includes(text)),
      ),
    ),
    Effect.repeat({ until: (found) => found, times: 500, schedule: Schedule.spaced(20) }),
  )

const deliveredReports = (app: { readonly sessions: Session.Interface }, sessionID: Session.ID) =>
  app.sessions
    .context(sessionID)
    .pipe(
      Effect.map((messages) =>
        messages.flatMap((message) =>
          message.type === "synthetic" && message.metadata?.source === "subagent"
            ? [{ id: message.id, text: message.text, metadata: message.metadata }]
            : [],
        ),
      ),
    )

const claims = (app: { readonly database: Database.Interface }) =>
  app.database.db
    .select({ id: SessionTable.id, claimed: SessionTable.time_suspended })
    .from(SessionTable)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => Object.fromEntries(rows.map((row) => [row.id, row.claimed !== null]))),
    )

const doorbellOf = (app: { readonly database: Database.Interface }, sessionID: Session.ID) =>
  app.database.db
    .select({ doorbell: SessionTable.doorbell })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.doorbell ?? false),
    )

const waitForReports = Effect.fnUntraced(function* (
  app: { readonly sessions: Session.Interface },
  sessionID: Session.ID,
  count: number,
) {
  const reports = yield* deliveredReports(app, sessionID).pipe(
    Effect.repeat({ until: (reports) => reports.length >= count, times: 500, schedule: Schedule.spaced(20) }),
  )
  expect(
    reports.length,
    `Session ${sessionID}: expected at least ${count} reports, got ${reports.length}`,
  ).toBeGreaterThanOrEqual(count)
  yield* app.sessions.wait(sessionID)
})

describe("Code Mode session jobs", () => {
  const launch = Effect.fnUntraced(function* (enabled: boolean) {
    const h = yield* harness({ config: { experimental: { full_codemode: enabled } } })
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* h.registry.transform((editor) =>
      editor.add({
        name: "hold",
        description: "Wait for release",
        input: Schema.Struct({}),
        execute: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ content: "done" }),
          ),
      }),
    )
    yield* h.llm.push(
      TestLLM.toolCall("call-execute", "execute", {
        code: 'const prefix = "result: "; return prefix + await tools.hold({})',
      }),
      TestLLM.text("Finished the step", "receipt"),
      TestLLM.text("Received the result", "ack"),
    )
    yield* h.sessions.prompt({ sessionID: h.parent.id, text: "Run the script" })
    yield* Deferred.await(started)
    const state = h.sessions
      .context(h.parent.id)
      .pipe(
        Effect.map((messages) =>
          messages
            .flatMap((message) => (message.type === "assistant" ? message.content : []))
            .find((part) => part.type === "tool" && part.id === "call-execute"),
        ),
      )
    return { h, state, release: Deferred.succeed(release, undefined), idle: h.sessions.wait(h.parent.id) }
  })

  for (const [name, enabled] of [
    ["a fast script returns normally", true],
    ["a slow script stays in the foreground with the flag off", false],
  ] as const) {
    e2e.effect(name, () =>
      Effect.gen(function* () {
        const s = yield* launch(enabled)
        if (!enabled) {
          yield* TestClock.adjust("121 seconds")
          expect(yield* s.state).toMatchObject({ state: { status: "running" } })
        }
        yield* s.release
        yield* s.idle
        expect(yield* s.state).toMatchObject({
          state: { status: "completed", content: [{ type: "text", text: "result: done" }] },
        })
        expect(yield* s.h.jobs.pendingBackground).toEqual([])
      }),
    )
  }

  e2e.effect("a slow script returns a receipt, then wakes its session with the result", () =>
    Effect.gen(function* () {
      const s = yield* launch(true)
      yield* TestClock.adjust("2 minutes")
      yield* s.idle
      const [job] = yield* s.h.jobs.pendingBackground
      expect(job).toMatchObject({ status: "running", recovery: { kind: "codemode", sessionID: s.h.parent.id } })
      expect(yield* s.state).toMatchObject({
        state: {
          status: "completed",
          content: [
            {
              type: "text",
              text: expect.stringContaining(job.id),
            },
          ],
        },
      })
      const delivered = yield* Context.get(s.h.context, Bus.Service)
        .subscribe(SessionEvent.InboxDelivered)
        .pipe(
          Stream.filter((event) => event.data.inboxID === job.notificationID),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        )
      yield* s.release
      yield* Fiber.join(delivered)
      yield* s.idle
      expect(yield* s.h.jobs.pendingBackground).toEqual([])
      const text = `<background-result kind="codemode" id="${job.id}" state="completed">\nresult: done\n</background-result>`
      expect((yield* s.h.llm.requests()).at(-1)?.messages).toContainEqual(
        expect.objectContaining({ content: expect.arrayContaining([expect.objectContaining({ type: "text", text })]) }),
      )
    }),
  )
})

describe("subagent idle reports end to end", () => {
  e2e.live(
    "a failed child reports once, and its own background shell ends with the report, untold",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const command = process.platform === "win32" ? "Start-Sleep -Seconds 600" : "sleep 600"
        const shellJobs = yield* Context.get(h.context, Bus.Service)
          .subscribe(JobEvent.Updated)
          .pipe(
            Stream.filter((event) => event.data.info.kind === "shell" && event.data.info.status !== "running"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.toolCall("call-shell", "shell", { command, background: true }),
              TestLLM.failAfter(new AIError({ reason: new AIError.InvalidRequest({ message: "bad request" }) })),
              TestLLM.text("after the shell", "turn-2"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const childID = outputSessionID((yield* h.call("call-launch")).metadata)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        yield* h.sessions.wait(h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]?.metadata).toMatchObject({ childID, state: "error" })
        expect(reports[0]!.text).toContain(`Background work ended with this report:\n- shell (`)
        expect(reports[0]!.text).toContain(`): ${command}`)
        // Its row is closed: published cancelled, none reads running, and no notice of it wakes the child.
        expect(Option.map(yield* Fiber.join(shellJobs), (event) => event.data.info.status)).toEqual(
          Option.some("cancelled"),
        )
        expect(yield* runningShells(h)).toEqual([])
        yield* Effect.sleep("150 millis")
        expect(yield* shellNotices(h, childID)).toBe(0)
        expect((yield* h.llm.requests()).filter((request) => request.model.id === "reviewer")).toHaveLength(2)
      }),
    30_000,
  )

  e2e.live(
    "a detached shell holds no report back and outlives it",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const command = process.platform === "win32" ? "Start-Sleep -Seconds 600" : "sleep 600"
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.toolCall("call-shell", "shell", { command, background: true, detached: true }),
              TestLLM.text("Server up", "turn-1"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const childID = outputSessionID((yield* h.call("call-launch")).metadata)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        yield* h.sessions.wait(h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.text).toContain("Server up\n\nBackground work still running:\n- shell (")
        expect(reports[0]!.text).toContain(`): ${command}`)
        const rows = (yield* h.jobs.pendingBackground).filter((row) => row.recovery.kind === "shell")
        expect(rows).toMatchObject([
          { status: "running", recovery: { kind: "shell", sessionID: childID, detached: true } },
        ])
        expect(yield* runningShells(h)).toHaveLength(2)
        // A stop still ends everything the child owns, a detached shell included.
        yield* h.sessions.stop(childID)
        yield* until(runningShells(h), (running) => running.length === 0, "the detached shell ending at the stop")
      }),
    30_000,
  )

  e2e.live(
    "a completed child reports once, though a late notice of its own wakes it after",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* h.llm.serve(
          script({
            reviewer: [TestLLM.text("first answer", "turn-1"), TestLLM.text("noted the notice", "turn-2")],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const childID = outputSessionID((yield* h.call("call-launch")).metadata)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)

        yield* h.sessions.synthetic({ sessionID: childID, text: "Your background shell sh_1 exited.", source: "shell" })
        yield* waitForText(h, childID, "noted the notice")
        yield* h.sessions.wait(childID)
        yield* h.sessions.wait(h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]?.text).toContain("first answer")
      }),
    30_000,
  )

  e2e.live(
    "stopping an idle child whose own work still runs reports it cancelled, once",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const command = process.platform === "win32" ? "Start-Sleep -Seconds 600" : "sleep 600"
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.toolCall("call-shell", "shell", { command, background: true }),
              TestLLM.text("Started tests", "turn-1"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const childID = outputSessionID((yield* h.call("call-launch")).metadata)
        yield* waitForText(h, childID, "Started tests")
        yield* h.sessions.wait(childID)
        expect(yield* deliveredReports(h, h.parent.id)).toEqual([])

        yield* h.sessions.stop(childID)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]?.metadata).toMatchObject({ childID, state: "cancelled" })
        expect((yield* h.jobs.get(childID))?.status).not.toBe("running")
        // Fork (subagent end closes shell jobs): its shell's row is closed with the stop.
        yield* until(runningShells(h), (running) => running.length === 0, "the stopped child's shell rows closing")
      }),
    30_000,
  )

  e2e.live(
    "reports once, when the child's own background work has ended",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const release = path.join(h.dir.path, "release")
        const command =
          process.platform === "win32"
            ? `while (!(Test-Path -LiteralPath '${release}')) { Start-Sleep -Milliseconds 25 }; Write-Output done`
            : `while [ ! -e '${release}' ]; do sleep 0.025; done; printf done`
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.toolCall("call-shell", "shell", { command, background: true }),
              TestLLM.text("Started tests", "turn-1"),
              TestLLM.text("Tests green", "turn-2"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )

        const launched = yield* h.call("call-launch")
        expect(launched).toMatchObject({ status: "completed", metadata: { status: "running" } })
        const childID = outputSessionID(launched.metadata)

        // Fork (quiet reports): the first period ends with the child's shell running, which reports nothing and
        // keeps the child's Job open, so the parent still sees it running.
        yield* waitForText(h, childID, "Started tests")
        yield* h.sessions.wait(childID)
        expect(yield* deliveredReports(h, h.parent.id)).toEqual([])
        expect((yield* h.jobs.get(childID))?.status).toBe("running")

        yield* Effect.promise(() => Bun.write(release, "go"))
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]?.text).toContain(
          `<background-result kind="subagent" sessionID="${childID}" state="completed"`,
        )
        // Fork (report after cancel r2): the answer withheld while the shell ran comes first, then the one its end drew.
        expect(reports[0]!.text).toContain("Started tests\n\nTests green\n</background-result>")
        expect(reports[0]!.text).not.toContain("Background work still running:")
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "reports every directly prompted busy period on a finished background child",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const quote = "The report used this heading:\n\nBackground work still running:\n- shell (sh_1): bun test"
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.text(quote, "turn-1"),
              TestLLM.text("second answer", "turn-2"),
              TestLLM.text("third answer", "turn-3"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        yield* waitForReports(h, h.parent.id, 1)
        const text = `<background-result kind="subagent" sessionID="${childID}" state="completed" description="review">\n${quote}\n</background-result>`
        expect((yield* deliveredReports(h, h.parent.id))[0]).toMatchObject({
          text,
          metadata: { source: "subagent", childID, agent: "reviewer", state: "completed" },
        })
        const parent = (yield* h.llm.requests()).find((request) => request.model.id === "build")
        expect(parent?.messages).toContainEqual(
          expect.objectContaining({
            content: expect.arrayContaining([expect.objectContaining({ type: "text", text })]),
          }),
        )
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: childID })

        yield* h.sessions.prompt({ sessionID: childID, text: "Follow up" })
        yield* waitForReports(h, h.parent.id, 2)
        const second = (yield* deliveredReports(h, h.parent.id))[1]!
        expect(second.text).toContain("second answer")
        expect(second.text).not.toContain(quote)

        yield* h.sessions.prompt({ sessionID: childID, text: "Follow up again" })
        yield* waitForReports(h, h.parent.id, 3)
        const third = (yield* deliveredReports(h, h.parent.id))[2]!
        expect(third.text).toContain("third answer")
        expect(third.text).not.toContain("second answer")
        const ids = (yield* deliveredReports(h, h.parent.id)).map((report) => report.id)
        expect(new Set(ids).size).toBe(3)
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "reports once for each background follow-up to an idle child",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.text("first answer", "turn-1"),
              TestLLM.text("second answer", "turn-2"),
              TestLLM.text("third answer", "turn-3"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: childID })

        const second = yield* h.call("call-follow-up", { sessionID: childID })
        expect(second).toMatchObject({ metadata: { sessionID: childID, status: "running" } })
        yield* waitForReports(h, h.parent.id, 2)
        expect((yield* deliveredReports(h, h.parent.id))[1]!.text).toContain("second answer")

        const third = yield* h.call("call-follow-up-again", { sessionID: childID })
        expect(third).toMatchObject({ metadata: { sessionID: childID, status: "running" } })
        yield* waitForReports(h, h.parent.id, 3)
        expect((yield* deliveredReports(h, h.parent.id))[2]!.text).toContain("third answer")
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "a follow-up sent while the child settles reports once and leaves no outbox row",
    () =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const h = yield* harness({ inbox: holdInbox(reached, release) })
        yield* h.llm.serve(
          script({
            reviewer: [TestLLM.text("first answer", "turn-1"), TestLLM.text("second answer", "turn-2")],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        // The child's turn ended and its report is being delivered: it still owns its execution.
        yield* Deferred.await(reached)
        expect(yield* h.execution.isActive(childID)).toBe(true)

        const followUp = yield* h.call("call-follow-up", { sessionID: childID })
        expect(followUp).toMatchObject({ metadata: { sessionID: childID, status: "running" } })
        yield* Deferred.succeed(release, undefined)

        yield* waitForReports(h, h.parent.id, 2)
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: childID })
        yield* h.sessions.wait(h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports.map((report) => report.text.includes("second answer"))).toEqual([false, true])
        expect(yield* h.jobs.pendingBackground).toEqual([])

        // Nothing is left for a restart to replay as another report.
        yield* h.restart.resumeSuspendedSessions
        yield* h.sessions.wait(h.parent.id)
        expect(yield* deliveredReports(h, h.parent.id)).toHaveLength(2)
      }),
    30_000,
  )

  e2e.live(
    "nested subagents report one level at a time",
    () =>
      Effect.gen(function* () {
        const h = yield* harness({
          config: {
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          },
        })
        const release = path.join(h.dir.path, "release")
        const command =
          process.platform === "win32"
            ? `while (!(Test-Path -LiteralPath '${release}')) { Start-Sleep -Milliseconds 25 }; Write-Output done`
            : `while [ ! -e '${release}' ]; do sleep 0.025; done; printf done`
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.toolCall("call-grandchild", SubagentTool.name, {
                agent: "fallback",
                description: "grandchild review",
                prompt: "review the grandchild fixture",
              }),
              TestLLM.text("child launched grandchild", "child-turn-1"),
              TestLLM.text("child saw first grandchild report", "child-turn-2"),
              TestLLM.text("child saw grandchild finish", "child-turn-3"),
            ],
            fallback: [
              TestLLM.toolCall("call-grandchild-shell", ShellTool.name, { command, background: true }),
              TestLLM.text("grandchild started tests", "grandchild-turn-1"),
              TestLLM.text("grandchild finished", "grandchild-turn-2"),
            ],
            build: [
              TestLLM.text("parent ack", "parent-1"),
              TestLLM.text("parent ack", "parent-2"),
              TestLLM.text("parent ack", "parent-3"),
              TestLLM.text("parent ack", "parent-4"),
            ],
          }),
        )

        const launched = yield* h.call("call-child", { description: "child review" })
        const childID = outputSessionID(launched.metadata)

        // Fork (quiet reports): neither level reports while the grandchild's shell runs.
        yield* waitForText(h, childID, "child launched grandchild")
        yield* h.sessions.wait(childID)
        expect(yield* deliveredReports(h, h.parent.id)).toEqual([])

        yield* Effect.promise(() => Bun.write(release, "go"))
        yield* waitForReports(h, childID, 1)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(h.parent.id)
        const childReports = yield* deliveredReports(h, childID)
        const rootReports = yield* deliveredReports(h, h.parent.id)
        const grandchildID = Schema.decodeUnknownSync(Session.ID)(childReports[0]?.metadata?.childID)
        expect(childReports).toHaveLength(1)
        expect(childReports[0]!.text).toContain("grandchild finished")
        expect(childReports[0]!.text).not.toContain("Background work still running:")
        expect(rootReports).toHaveLength(1)
        expect(rootReports[0]!.text).toContain("child saw first grandchild report")
        expect(rootReports[0]!.text).not.toContain("Background work still running:")
        expect(rootReports.every((report) => report.metadata?.childID === childID)).toBe(true)
        // A grandchild's shell is named in the child's background list, but the grandchild
        // never sends its own `<background-result kind="subagent">` report to the root.
        expect(
          rootReports.some((report) =>
            report.text.includes(`<background-result kind="subagent" sessionID="${grandchildID}"`),
          ),
        ).toBe(false)
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  for (const replay of [false, true]) {
    e2e.live(`recovers the parent wake after ${replay ? "replayed" : "live"} report acknowledgement`, () =>
      Effect.gen(function* () {
        const dir = yield* tmpdirScoped()
        const database = path.join(dir.path, "ack.sqlite")
        const crashed = yield* Deferred.make<void>()
        const h = yield* harness({ snapshotOnAck: database, inbox: replay ? crashInbox(crashed) : undefined })
        const launched = yield* h.call("launch")
        const child = outputSessionID(launched.metadata)
        yield* h.execution.awaitIdle(child)
        yield* h.jobs.wait({ id: child })
        if (replay) yield* h.restart.resumeSuspendedSessions
        yield* h.execution.awaitIdle(h.parent.id)

        const next = yield* boot(yield* Effect.scope, { database, global: h.global, llm: h.llmContext })
        yield* prepareLocation(next, h.location)
        const pending = yield* next.sessions.inbox(h.parent.id)
        expect(pending).toMatchObject([{ type: "synthetic", payload: { metadata: { childID: child } } }])
        expect(yield* next.jobs.pendingBackground).toEqual([])
        expect(yield* next.store.listSuspended()).toEqual([])
        // The admission rang the parent's doorbell in its own transaction, before the acknowledgement.
        expect(yield* doorbellOf(next, h.parent.id)).toBe(true)
        const parked = yield* next.sessions.create({ location: h.location })
        yield* next.sessions.synthetic({
          sessionID: parked.id,
          text: "admit only",
          metadata: { source: "subagent" },
          resume: false,
        })
        yield* next.restart.resumeSuspendedSessions
        yield* next.execution.awaitIdle(h.parent.id)
        expect((yield* deliveredReports(next, h.parent.id)).map((notice) => notice.id)).toEqual([pending[0]!.id])
        expect(yield* next.sessions.inbox(h.parent.id)).toEqual([])
        expect(yield* next.sessions.inbox(parked.id)).toHaveLength(1)
      }),
    )
  }

  e2e.live(
    "cancelling a held child's blocking inbox rows one by one holds until the last and reports to the parent",
    () =>
      Effect.gen(function* () {
        const h = yield* harness({ config: { experimental: { subagent_join: true } } })
        yield* h.llm.serve(
          script({
            reviewer: [TestLLM.text("held child answer", "turn-1")],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )
        const child = yield* h.sessions.create({
          parentID: h.parent.id,
          title: "join child",
          agent: Agent.ID.make("reviewer"),
          model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
        })
        const grandchild = yield* h.sessions.create({
          parentID: child.id,
          title: "blocker",
          model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
        })
        const blocker = yield* h.sessions.prompt({
          sessionID: grandchild.id,
          id: SessionMessage.ID.make("msg_blocker"),
          text: "blocking pending prompt",
          delivery: "queue",
          resume: false,
        })

        const launched = yield* h.call("call-launch", { description: "join review", sessionID: child.id })
        expect(launched).toMatchObject({ status: "completed", metadata: { status: "running" } })
        yield* h.execution.awaitIdle(child.id)
        expect(yield* h.jobs.get(child.id)).toMatchObject({ status: "running" })
        expect(yield* deliveredReports(h, h.parent.id)).toEqual([])

        const childBlocker = yield* h.sessions.prompt({
          sessionID: child.id,
          id: SessionMessage.ID.make("msg_blocker_child"),
          text: "child pending prompt",
          delivery: "queue",
          resume: false,
        })

        yield* h.sessions.cancelInbox({ sessionID: grandchild.id, inboxID: blocker.id })
        yield* h.execution.awaitIdle(child.id)
        expect(yield* h.jobs.get(child.id)).toMatchObject({ status: "running" })
        expect(yield* deliveredReports(h, h.parent.id)).toEqual([])
        expect((yield* h.llm.requests()).filter((request) => request.model.id === "reviewer")).toHaveLength(1)
        expect(yield* h.sessions.inbox(child.id)).toMatchObject([{ id: childBlocker.id }])
        expect(yield* h.sessions.inbox(grandchild.id)).toEqual([])

        yield* h.sessions.cancelInbox({ sessionID: child.id, inboxID: childBlocker.id })
        yield* waitForReports(h, h.parent.id, 1)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.text).toContain("held child answer")
        expect(reports[0]!.metadata).toMatchObject({ source: "subagent", childID: child.id, state: "completed" })
        yield* h.jobs.wait({ id: child.id })
        expect(yield* h.jobs.get(child.id)).toBeUndefined()
        expect(yield* h.jobs.pendingBackground).toEqual([])
        expect(yield* h.sessions.inbox(child.id)).toEqual([])
        expect(yield* h.sessions.inbox(grandchild.id)).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "replays the report committed before a crash without running the child again",
    () =>
      Effect.gen(function* () {
        const crashed = yield* Deferred.make<void>()
        const h = yield* harness({ inbox: crashInbox(crashed) })
        yield* h.llm.serve(
          script({
            reviewer: [TestLLM.text("crash-safe answer", "turn-1")],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )

        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        yield* Deferred.await(crashed)
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: childID })

        // The terminal transaction released the claim and persisted the report,
        // but delivery never happened.
        expect((yield* h.sessions.context(h.parent.id)).filter((message) => message.type === "synthetic")).toEqual([])
        expect(yield* h.jobs.pendingBackground).toMatchObject([
          { id: childID, status: "completed", output: "crash-safe answer", recovery: { outstanding: [] } },
        ])
        expect(yield* claims(h)).toEqual({ [h.parent.id]: false, [childID]: false })
        const requests = yield* h.llm.requests()
        const childRequests = requests.filter((request) => request.model.id === "reviewer").length
        expect(childRequests).toBe(1)

        yield* h.restart.resumeSuspendedSessions
        yield* waitForReports(h, h.parent.id, 1)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports[0]!.text).toContain("crash-safe answer")
        expect(yield* h.jobs.pendingBackground).toEqual([])
        expect((yield* h.llm.requests()).filter((request) => request.model.id === "reviewer")).toHaveLength(
          childRequests,
        )
        expect((yield* h.sessions.context(h.parent.id)).filter((message) => message.type === "synthetic")).toHaveLength(
          1,
        )

        // A second sweep is idempotent.
        yield* h.restart.resumeSuspendedSessions
        expect(yield* deliveredReports(h, h.parent.id)).toHaveLength(1)
      }),
    30_000,
  )

  e2e.live(
    "resumes a background child killed mid-turn and reports exactly once",
    () =>
      Effect.gen(function* () {
        const base = yield* setup()
        const database = path.join(base.dir.path, "restart.sqlite")
        const firstScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(firstScope, Exit.void))
        const first = yield* boot(firstScope, {
          database,
          global: base.global,
          llm: base.llmContext,
        })
        yield* prepareLocation(first, base.location)
        const registry = yield* Tool.Service.pipe(Effect.provide(first.locations.get(base.location)))
        const parent = yield* first.sessions.create({
          location: base.location,
          model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
        })
        yield* base.llm.serve(
          script({
            reviewer: [TestLLM.text("interrupted answer", "turn-1"), TestLLM.text("recovered answer", "turn-2")],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )
        const gate = yield* base.llm.gate()
        const launched = yield* executeTool(registry, {
          sessionID: parent.id,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "call-launch",
            name: SubagentTool.name,
            input: { agent: "reviewer", description: "restart review", prompt: "review this" },
          },
        })
        const childID = outputSessionID(launched.metadata)
        yield* gate.started
        expect(yield* first.jobs.pendingBackground).toMatchObject([{ id: childID, status: "running" }])
        expect((yield* claims(first))[childID]).toBe(true)

        // Crash the first process mid-turn: the claim and running outbox row survive.
        yield* Scope.close(firstScope, Exit.void)
        yield* gate.release

        const secondScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(secondScope, Exit.void))
        const second = yield* boot(secondScope, {
          database,
          global: base.global,
          llm: base.llmContext,
        })
        yield* prepareLocation(second, base.location)
        expect((yield* claims(second))[childID]).toBe(true)
        expect(yield* second.jobs.pendingBackground).toMatchObject([{ id: childID, status: "running" }])
        expect((yield* second.sessions.get(childID)).parentID).toBe(parent.id)
        yield* second.restart.resumeSuspendedSessions

        yield* waitForReports(second, parent.id, 1)
        const reports = yield* deliveredReports(second, parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.text).toContain("recovered answer")
        expect(reports[0]!.text).not.toContain("interrupted answer")
        expect(yield* second.jobs.pendingBackground).toEqual([])
        expect((yield* claims(second))[childID]).toBe(false)
        const reviewerRequests = (yield* base.llm.requests()).filter((request) => request.model.id === "reviewer")
        expect(reviewerRequests).toHaveLength(2)

        yield* second.restart.resumeSuspendedSessions
        expect(yield* deliveredReports(second, parent.id)).toHaveLength(1)
      }),
    30_000,
  )

  e2e.live(
    "deleting a parent mid-run settles cleanly without leftover job rows",
    () => {
      const errors: string[] = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Error") errors.push(String(message))
      })
      return Effect.gen(function* () {
        const h = yield* harness()
        yield* h.llm.serve(
          script({
            reviewer: [TestLLM.text("never delivered", "turn-1")],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )
        const gate = yield* h.llm.gate()
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        yield* gate.started
        expect((yield* claims(h))[childID]).toBe(true)

        expect(Exit.isSuccess(yield* h.sessions.remove(h.parent.id).pipe(Effect.exit))).toBe(true)
        yield* h.execution.awaitIdle(h.parent.id)
        yield* gate.release
        expect(yield* h.sessions.get(h.parent.id).pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })
        expect(yield* h.sessions.get(childID).pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })
        expect(yield* h.jobs.pendingBackground).toEqual([])
        expect(yield* h.jobs.get(childID)).toBeUndefined()
        expect(yield* h.database.db.select().from(JobTable).all().pipe(Effect.orDie)).toEqual([])
        expect(errors).toEqual([])
      }).pipe(Effect.provide(Logger.layer([logger])))
    },
    30_000,
  )

  e2e.live(
    "deleting a child mid-run settles cleanly and clears its job",
    () => {
      const errors: string[] = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Error") errors.push(String(message))
      })
      return Effect.gen(function* () {
        const h = yield* harness()
        yield* h.llm.serve(
          script({
            reviewer: [TestLLM.text("never delivered", "turn-1")],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )
        const gate = yield* h.llm.gate()
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        yield* gate.started

        expect(Exit.isSuccess(yield* h.sessions.remove(childID).pipe(Effect.exit))).toBe(true)
        yield* gate.release
        yield* h.sessions.wait(h.parent.id)
        expect(yield* h.sessions.get(childID).pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })
        expect(yield* h.sessions.get(h.parent.id)).toMatchObject({ id: h.parent.id })
        expect(yield* h.jobs.pendingBackground).toEqual([])
        expect(yield* h.jobs.get(childID)).toBeUndefined()
        expect(yield* h.database.db.select().from(JobTable).all().pipe(Effect.orDie)).toEqual([])
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.metadata).toMatchObject({ source: "subagent", childID, state: "cancelled" })
        expect(errors).toEqual([])
      }).pipe(Effect.provide(Logger.layer([logger])))
    },
    30_000,
  )
})

// Fork (report after cancel): a child's reports to its parent over generated histories of tasks (the parent's, through
// a Job), direct prompts, answers, interrupts, background shells, their ends and a restart. Each task is answered once
// by the period that ends it (withheld while the child's own shell runs), a cancel the parent was not yet given is
// reported once, nothing else reports (a period woken only by a notice or a restart, after the report, is quiet, also
// after a cancelled report and across a restart), no report is empty or doubled, and every shell's end reaches the
// child once.
type PeriodStep =
  | "task-answer"
  | "task-answer-shell"
  | "task-cancel-shell"
  | "followup-answer"
  | "prompt-answer"
  | "prompt-answer-shell"
  | "prompt-cancel"
  | "prompt-cancel-shell"
  | "prompt-end-inside"
  | "end"
  | "restart"

/** The answer the child gives to step `index` of a history (its sim says it). */
const answerOf = (index: number) => `ANSWER_${index}`

/**
 * What the law expects of a history: the parent's report states in order, the answers each report carries (every
 * answer the child gave to its unreported task, in order; a cancelled report none), and the shells started and ended.
 */
const expectedOf = (history: ReadonlyArray<PeriodStep>) => {
  const model = {
    owed: false,
    running: 0,
    started: 0,
    ended: 0,
    reports: [] as string[],
    answers: [] as string[][],
    pending: [] as string[],
  }
  const period = (end: "answer" | "cancel") => {
    if (end === "answer" && model.running > 0) return
    if (model.owed) {
      model.reports.push(end === "cancel" ? "cancelled" : "completed")
      model.answers.push(end === "cancel" ? [] : model.pending)
    }
    model.owed = false
    model.pending = []
  }
  for (const [index, step] of history.entries()) {
    if (step === "end" || step === "restart") {
      if (model.running === 0) continue
      model.ended += model.running
      model.running = 0
      period("answer")
      continue
    }
    // A task after the last report starts what the next report carries.
    if (!model.owed) model.pending = []
    model.owed = true
    if (!step.includes("cancel")) model.pending = [...model.pending, answerOf(index)]
    if (step.endsWith("-shell")) {
      model.running++
      model.started++
    }
    if (step === "prompt-end-inside") {
      model.ended += model.running
      model.running = 0
    }
    period(step.includes("cancel") ? "cancel" : "answer")
  }
  return model
}

const periodSteps: ReadonlyArray<PeriodStep> = [
  "followup-answer",
  "prompt-answer",
  "prompt-answer-shell",
  "prompt-cancel",
  "prompt-cancel-shell",
  "prompt-end-inside",
  "end",
  "restart",
]

/** A history the harness can drive: one shell at a time, an end only of a running one, at most one restart. */
const drivable = (history: ReadonlyArray<PeriodStep>) => {
  let running = 0
  let restarts = 0
  for (const step of history) {
    if (step.endsWith("-shell") && running > 0) return false
    if ((step === "end" || step === "prompt-end-inside") && running === 0) return false
    if (step === "restart" && ++restarts > 1) return false
    if (step.endsWith("-shell")) running++
    if (step === "end" || step === "prompt-end-inside" || step === "restart") running = 0
  }
  return true
}

/** The verifier's orders: A3 (a new prompt answered while the cancelled period's shell runs), A4 (that shell ends
 * inside the new prompt's turn) and B (a cancel, then a restart before the shell ends). */
const namedHistories: ReadonlyArray<readonly [string, ReadonlyArray<PeriodStep>]> = [
  ["A3", ["task-cancel-shell", "prompt-answer", "end"]],
  ["A4", ["task-cancel-shell", "prompt-end-inside"]],
  ["B", ["task-answer", "followup-answer", "prompt-cancel-shell", "restart"]],
  ["B, a withheld task across the restart", ["task-cancel-shell", "prompt-answer", "restart"]],
]

const generatedHistories = (): ReadonlyArray<ReadonlyArray<PeriodStep>> => {
  const arbitrary = fc
    .tuple(
      fc.constantFrom<PeriodStep>("task-answer", "task-answer-shell", "task-cancel-shell"),
      fc.array(fc.constantFrom(...periodSteps), { minLength: 2, maxLength: 3 }),
    )
    .map(([first, rest]) => [first, ...rest])
    .filter(drivable)
  const seen = new Set(namedHistories.map(([, history]) => history.join(" ")))
  return fc
    .sample(arbitrary, { seed: 20261208, numRuns: 200 })
    .filter((history) => {
      const key = history.join(" ")
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, 14)
}

const simText = (content: unknown) =>
  Array.isArray(content)
    ? content
        .map((part: { readonly type?: string; readonly text?: string }) =>
          part.type === "text" ? (part.text ?? "") : "",
        )
        .join("\n")
    : String(content ?? "")

/**
 * The child's sim model: a task or prompt carries its steps as `do[shell:<file>;say:<word>]`; each step answers one
 * request of the period (a background shell that waits for `<file>`, a reply that never ends, or the answer <word>),
 * and any other input (a notice, a restart) is acknowledged "noted". The parent always acknowledges.
 */
const periodSim = (dir: string) => {
  let count = 0
  return (request: {
    readonly model: { readonly id: string }
    readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>
  }): Response => {
    count++
    if (request.model.id !== "reviewer") return TestLLM.text("parent ack", `parent-${count}`)
    const messages = request.messages
    const last = messages.findLastIndex((message) => message.role === "user")
    const said = last >= 0 ? simText(messages[last]!.content) : ""
    const done = messages.slice(last + 1).filter((message) => message.role === "tool").length
    const step = /do\[([^\]]*)\]/.exec(said)?.[1]?.split(";")[done] ?? "say"
    if (step.startsWith("shell:")) {
      const file = path.join(dir, step.slice("shell:".length))
      return TestLLM.toolCall(`call-shell-${count}`, "shell", {
        command: `while [ ! -e '${file}' ]; do sleep 0.025; done; printf ended`,
        background: true,
      })
    }
    if (step === "hang") return TestLLM.hangAfter()
    // An answer the step names, else (a notice, a restart) a plain acknowledgement.
    if (step.startsWith("say:")) return TestLLM.text(step.slice("say:".length), `answer-${count}`)
    return TestLLM.text("noted", `answer-${count}`)
  }
}

/** The answers a report's body carries, one per paragraph, before any list of work still running. */
const answersIn = (text: string) =>
  (/^<background-result[^>]*>\n([\s\S]*)\n<\/background-result>$/.exec(text)?.[1] ?? "")
    .split("\n\nBackground work still running:")[0]!
    .split("\n\n")
    .filter((answer) => answer.length > 0)

const until = <A, E, R>(read: Effect.Effect<A, E, R>, ok: (value: A) => boolean, what: string) =>
  read.pipe(
    Effect.repeat({ until: ok, times: 400, schedule: Schedule.spaced(25) }),
    Effect.flatMap((value) => (ok(value) ? Effect.succeed(value) : Effect.die(new Error(`timed out: ${what}`)))),
  )

/** Background shell rows that read running, durable or live. */
const runningShells = (app: { readonly jobs: Job.Interface }) =>
  Effect.gen(function* () {
    const rows = (yield* app.jobs.pendingBackground).filter(
      (row) => row.recovery.kind === "shell" && row.status === "running",
    )
    const live = (yield* app.jobs.backgroundJobs).filter((job) => job.kind === "shell" && job.status === "running")
    return [...rows.map((row) => row.id), ...live.map((job) => job.id)]
  })

const shellNotices = (app: { readonly sessions: Session.Interface }, sessionID: Session.ID) =>
  app.sessions
    .context(sessionID)
    .pipe(
      Effect.map(
        (messages) =>
          messages.filter((message) => message.type === "synthetic" && message.metadata?.source === "shell").length,
      ),
    )

const drivePeriods = Effect.fnUntraced(function* (history: ReadonlyArray<PeriodStep>) {
  const base = yield* setup()
  const database = path.join(base.dir.path, "periods.sqlite")
  const scopes: Scope.Closeable[] = []
  yield* Effect.addFinalizer(() => Effect.forEach(scopes.toReversed(), (scope) => Scope.close(scope, Exit.void)))
  const start = Effect.fnUntraced(function* () {
    const scope = yield* Scope.make()
    scopes.push(scope)
    const app = yield* boot(scope, { database, global: base.global, llm: base.llmContext })
    yield* prepareLocation(app, base.location)
    const registry = yield* Tool.Service.pipe(Effect.provide(app.locations.get(base.location)))
    return { app, registry }
  })
  let { app, registry } = yield* start()
  const parent = yield* app.sessions.create({
    location: base.location,
    model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
  })
  yield* base.llm.serve(periodSim(base.dir.path))
  const expected = { reports: 0, notices: 0 }
  let child: Session.ID | undefined
  let shells = 0
  const files: string[] = []
  const reviewer = base.llm
    .requests()
    .pipe(Effect.map((requests) => requests.filter((request) => request.model.id === "reviewer").length))
  const settle = Effect.fnUntraced(function* () {
    if (!child) return
    const id = child
    yield* until(shellNotices(app, id), (count) => count >= expected.notices, "the child's shell notices")
    yield* app.sessions.wait(id)
    yield* until(deliveredReports(app, parent.id), (reports) => reports.length >= expected.reports, "the reports")
    yield* app.sessions.wait(parent.id)
    yield* app.sessions.wait(id)
  })
  const ask = Effect.fnUntraced(function* (step: PeriodStep, text: string) {
    if (step.startsWith("task") || step.startsWith("followup")) {
      const launched = yield* executeTool(registry, {
        sessionID: parent.id,
        ...toolIdentity,
        call: {
          type: "tool-call" as const,
          id: `call-${step}-${shells}-${expected.reports}`,
          name: SubagentTool.name,
          input: { agent: "reviewer", description: "review", prompt: text, ...(child ? { sessionID: child } : {}) },
        },
      })
      child = outputSessionID(launched.metadata)
      return
    }
    if (!child) return yield* Effect.die(new Error("a prompt before the task"))
    yield* app.sessions.prompt({ sessionID: child, text })
  })
  const restart = Effect.fnUntraced(function* () {
    yield* Scope.close(scopes.at(-1)!, Exit.void)
    ;({ app, registry } = yield* start())
    yield* app.restart.resumeSuspendedSessions
  })
  /**
   * A restart that kills the shell of a child whose parent has its report (RestartWake.isAwaited): nobody waits on it,
   * so no request, notice or report comes of it. The child's next turn is told, once, also after a further restart.
   */
  const restartReported = Effect.fnUntraced(function* (id: Session.ID, before: ReturnType<typeof expectedOf>) {
    const quiet = Effect.fnUntraced(function* (told: number) {
      const asked = (yield* base.llm.requests()).length
      yield* restart()
      yield* Effect.sleep("1 second")
      yield* app.sessions.wait(id)
      yield* app.sessions.wait(parent.id)
      expect(yield* base.llm.requests()).toHaveLength(asked)
      expect(yield* shellNotices(app, id)).toBe(told)
      expect(yield* deliveredReports(app, parent.id)).toHaveLength(before.reports.length)
    })
    const nextTurn = Effect.fnUntraced(function* () {
      const asked = (yield* base.llm.requests()).length
      yield* app.sessions.synthetic({ sessionID: id, text: "a watch fired" })
      yield* app.sessions.wait(id)
      const requests = (yield* base.llm.requests()).slice(asked)
      expect(requests).toHaveLength(1)
      const said = requests[0]!.messages.map((message) => simText(message.content)).join("\n")
      expect(said.split('<background-result kind="shell"')).toHaveLength(before.ended + before.running + 1)
      expect(yield* shellNotices(app, id)).toBe(before.ended + before.running)
    })
    yield* quiet(before.ended)
    yield* nextTurn()
    yield* quiet(before.ended + before.running)
    yield* nextTurn()
  })
  for (const [index, step] of history.entries()) {
    if (step === "end" || step === "restart") {
      const before = expectedOf(history.slice(0, index))
      if (step === "end") yield* Effect.promise(() => Bun.write(files.at(-1)!, "go"))
      else if (child && before.running > 0 && !before.owed) yield* restartReported(child, before)
      else yield* restart()
    } else if (step === "prompt-end-inside") {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const gate = yield* base.llm.gate()
          yield* ask(step, `do[say:${answerOf(index)}]`)
          yield* gate.started
          yield* Effect.promise(() => Bun.write(files.at(-1)!, "go"))
          // The shell's end is admitted while the turn still runs.
          yield* until(
            Effect.zip(SessionInbox.list(app.database.db, child!), shellNotices(app, child!)),
            ([inbox, told]) =>
              told > expected.notices ||
              inbox.some((item) => item.type === "synthetic" && item.payload.metadata?.source === "shell"),
            "the shell's end inside the turn",
          )
          yield* gate.release
        }),
      )
    } else {
      const shell = step.endsWith("-shell")
      if (shell) {
        shells++
        files.push(path.join(base.dir.path, `shell-${shells}`))
      }
      const steps = [
        ...(shell ? [`shell:shell-${shells}`] : []),
        step.includes("cancel") ? "hang" : `say:${answerOf(index)}`,
      ]
      const asked = yield* reviewer
      yield* ask(step, `do[${steps.join(";")}]`)
      if (step.includes("cancel")) {
        yield* until(reviewer, (count) => count >= asked + steps.length, "the hanging request")
        yield* app.sessions.interrupt(child!)
      }
    }
    const now = expectedOf(history.slice(0, index + 1))
    expected.reports = now.reports.length
    expected.notices = now.ended
    yield* settle()
  }
  // Anything late would show here: the parent and the child are idle and nothing else is running.
  yield* Effect.sleep("150 millis")
  yield* settle()
  const reports = yield* deliveredReports(app, parent.id)
  const notices = child ? yield* shellNotices(app, child) : 0
  // Fork (subagent end closes shell jobs): a cut child's shell runs on to drive its later report; once every shell has
  // ended and the child is idle, none of its rows reads running.
  for (const file of files) yield* Effect.promise(() => Bun.write(file, "go"))
  const stale = yield* until(runningShells(app), (rows) => rows.length === 0, "the child's shell rows closing").pipe(
    Effect.catchDefect(() => runningShells(app)),
  )
  return { reports, notices, stale }
})

describe("subagent reports over generated histories (report after cancel)", () => {
  e2e.live(
    "a period its parent is not to hear never reaches a later report",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* h.llm.serve(periodSim(h.dir.path))
        const childID = outputSessionID((yield* h.call("call-launch", { prompt: "do[say:FIRST]" })).metadata)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        // Stopped, the child's owner prompts it: its answer is not its parent's to hear.
        yield* h.execution.stop(childID)
        yield* h.sessions.prompt({ sessionID: childID, text: "do[say:QUIET]" })
        yield* waitForText(h, childID, "QUIET")
        yield* h.sessions.wait(childID)
        yield* h.sessions.wait(h.parent.id)
        expect(yield* deliveredReports(h, h.parent.id)).toHaveLength(1)
        yield* h.call("call-follow-up", { prompt: "do[say:AFTER]", sessionID: childID })
        yield* waitForReports(h, h.parent.id, 2)
        yield* h.sessions.wait(childID)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports.map((report) => answersIn(report.text))).toEqual([["FIRST"], ["AFTER"]])
      }),
    30_000,
  )

  e2e.live(
    "an empty turn after a withheld answer adds nothing: the report reads as that one answer",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const sim = periodSim(h.dir.path)
        // The turn the shell's end draws says nothing.
        yield* h.llm.serve((request) => {
          const said = request.messages.findLast((message) => message.role === "user")
          return request.model.id === "reviewer" && !simText(said?.content).includes("do[")
            ? TestLLM.text("", "empty")
            : sim(request)
        })
        const childID = outputSessionID(
          (yield* h.call("call-launch", { prompt: "do[shell:empty-end;say:ONLY_ANSWER]" })).metadata,
        )
        yield* waitForText(h, childID, "ONLY_ANSWER")
        yield* h.sessions.wait(childID)
        expect(yield* deliveredReports(h, h.parent.id)).toEqual([])
        yield* Effect.promise(() => Bun.write(path.join(h.dir.path, "empty-end"), "go"))
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        yield* h.sessions.wait(h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports.map((report) => report.text)).toEqual([
          `<background-result kind="subagent" sessionID="${childID}" state="completed" description="review">\nONLY_ANSWER\n</background-result>`,
        ])
      }),
    30_000,
  )

  const histories: ReadonlyArray<readonly [string, ReadonlyArray<PeriodStep>]> = [
    ...namedHistories,
    ...generatedHistories().map((history) => [history.join(", "), history] as const),
  ]
  for (const [name, history] of histories) {
    e2e.live(
      `${name}: ${history.join(" → ")}`,
      () =>
        Effect.gen(function* () {
          const want = expectedOf(history)
          const got = yield* drivePeriods(history)
          expect(got.reports.map((report) => report.metadata?.state)).toEqual(want.reports)
          // Each report carries every answer to its task, in order, once: the notice turns' acknowledgements aside.
          expect(
            got.reports.map((report) =>
              report.metadata?.state === "cancelled"
                ? []
                : answersIn(report.text).filter((answer) => answer !== "noted"),
            ),
          ).toEqual(want.answers)
          for (const report of got.reports)
            if (report.metadata?.state !== "cancelled")
              for (const answer of answersIn(report.text)) expect(answer).toMatch(/^(ANSWER_\d+|noted)$/)
          expect(new Set(got.reports.map((report) => report.id)).size).toBe(got.reports.length)
          for (const report of got.reports) expect(report.text).not.toContain(SubagentCompletion.NO_TEXT)
          expect(got.notices).toBe(want.ended)
          expect(got.stale).toEqual([])
        }),
      30_000,
    )
  }
})

describe("external agent kinds", () => {
  type Harness = Effect.Success<ReturnType<typeof harness>>

  /** Registers `agy` through the plugin API, as a plugin's own effect would; the host maps it to its location's registry. */
  const registerAgy = (h: Harness, run: ExternalAgent["run"], extra: Partial<ExternalAgent> = {}) =>
    ExternalAgents.Service.pipe(
      Effect.provide(h.locations.get(h.location)),
      Effect.map((externals) => host({ agent: { ...host().agent, external: externals.register } })),
      Effect.flatMap((ctx) => ctx.agent.external({ id: "agy", description: "An Antigravity worker", run, ...extra })),
    )

  const parentAcks = script({ build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")] })

  e2e.live(
    "an external agent starts through the subagent tool and its final message reaches the parent once",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const prompts: string[] = []
        yield* registerAgy(h, (turn) =>
          Effect.sync(() => prompts.push(turn.prompt)).pipe(
            Effect.andThen(turn.text("agy ")),
            Effect.andThen(turn.text("answer")),
          ),
        )
        yield* h.llm.serve(parentAcks)

        const launched = yield* h.call("call-agy", { agent: "agy" })
        expect(launched).toMatchObject({ status: "completed", metadata: { status: "running" } })
        const childID = outputSessionID(launched.metadata)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        yield* h.sessions.wait(h.parent.id)

        expect(prompts).toEqual(["You are a subagent spawned by another session.\nreview this"])
        expect(yield* deliveredReports(h, h.parent.id)).toMatchObject([
          {
            text: `<background-result kind="subagent" sessionID="${childID}" state="completed" description="review">\nagy answer\n</background-result>`,
            metadata: { source: "subagent", childID, agent: "agy", state: "completed" },
          },
        ])
        expect((yield* h.llm.requests()).filter((request) => request.model.id === "agy")).toEqual([])
        const listed = yield* Agent.Service.use((agents) => agents.get(Agent.ID.make("agy"))).pipe(
          Effect.provide(h.locations.get(h.location)),
        )
        expect(listed).toMatchObject({ mode: "subagent", description: "An Antigravity worker" })
      }),
    30_000,
  )

  /** The parts of the child's assistant messages, in order, with the volatile fields left out. */
  const transcript = (h: Harness, childID: Session.ID) =>
    h.sessions
      .context(childID)
      .pipe(
        Effect.map((messages) =>
          messages.flatMap((message) =>
            message.type === "assistant"
              ? message.content.map((part) =>
                  part.type === "tool"
                    ? { type: part.type, id: part.id, name: part.name, executed: part.executed, state: part.state }
                    : { type: part.type, text: part.text },
                )
              : [],
          ),
        ),
      )

  /** The child's transcript once its last part reads `text`, polled for up to 2 s; the last read if it never does. */
  const settledTranscript = (h: Harness, childID: Session.ID, text: string) =>
    transcript(h, childID).pipe(
      Effect.repeat({
        until: (parts) => (parts.at(-1) as { text?: string } | undefined)?.text === text,
        times: 100,
        schedule: Schedule.spaced(20),
      }),
    )

  /** Records tool hook calls other than the parent's own subagent call; a runner's recorded calls must reach none. */
  const countToolHooks = (h: Harness) =>
    Effect.gen(function* () {
      const fired: string[] = []
      const hooks = yield* PluginHooks.Service.pipe(Effect.provide(h.locations.get(h.location)))
      yield* hooks.register("tool", "execute.before", (event) =>
        Effect.sync(() => void (event.tool === "subagent" || fired.push(`before ${event.tool}`))),
      )
      yield* hooks.register("tool", "execute.after", (event) =>
        Effect.sync(() => void (event.tool === "subagent" || fired.push(`after ${event.tool}`))),
      )
      return fired
    })

  e2e.live(
    "a runner's reasoning, text and tool calls land in the child's transcript in order, run by no one",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const fired = yield* countToolHooks(h)
        yield* registerAgy(h, (turn) =>
          Effect.gen(function* () {
            yield* turn.reasoning!("thinking it ")
            yield* turn.reasoning!("over")
            yield* turn.text("before ")
            yield* turn.text("the call")
            const call = yield* turn.tool!({ callID: "agy-call-1", tool: "grep_search", input: { pattern: "needle" } })
            yield* call.update({ title: "Searching", output: "1 match so far" })
            yield* call.complete({ output: "3 matches", metadata: { matches: 3 } })
            yield* turn.text("after the call")
          }),
        )
        yield* h.llm.serve(parentAcks)

        const childID = outputSessionID((yield* h.call("call-agy", { agent: "agy" })).metadata)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        yield* h.sessions.wait(h.parent.id)

        expect(yield* transcript(h, childID)).toEqual([
          { type: "reasoning", text: "thinking it over" },
          { type: "text", text: "before the call" },
          {
            type: "tool",
            id: "agy-call-1",
            name: "grep_search",
            executed: true,
            state: {
              status: "completed",
              input: { pattern: "needle" },
              content: [{ type: "text", text: "3 matches" }],
              metadata: { title: "Searching", matches: 3 },
            },
          },
          { type: "text", text: "after the call" },
        ])
        expect((yield* deliveredReports(h, h.parent.id)).map((report) => report.text)).toEqual([
          `<background-result kind="subagent" sessionID="${childID}" state="completed" description="review">\nbefore the call\n\nafter the call\n</background-result>`,
        ])
        expect(fired).toEqual([])
        expect((yield* h.llm.requests()).filter((request) => request.model.id === "agy")).toEqual([])
      }),
    30_000,
  )

  /** The child's assistant messages' model, model facts, usage and cost. */
  const steps = (h: Harness, childID: Session.ID) =>
    h.sessions.context(childID).pipe(
      Effect.map((messages) =>
        messages.flatMap((message) =>
          message.type === "assistant"
            ? [{ model: message.model, facts: message.metadata?.model, tokens: message.tokens, cost: message.cost }]
            : [],
        ),
      ),
      Effect.map((list): ReadonlyArray<Record<string, unknown>> => list),
    )

  e2e.live(
    "a runner's named model and full usage are its step's and its session's, live and final, as a native step's",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const reported = yield* Deferred.make<void>()
        const proceed = yield* Deferred.make<void>()
        const neon = {
          providerID: "antigravity",
          id: "gemini-4-neon",
          variant: "high",
          name: "Gemini 4 Neon",
          contextLimit: 1_000_000,
        }
        yield* registerAgy(h, (turn) =>
          Effect.gen(function* () {
            yield* turn.model!(neon)
            yield* turn.text("neon answer")
            yield* turn.usage!({ inputTokens: 100, cacheReadTokens: 50, cost: 0.1 })
            yield* Deferred.succeed(reported, undefined)
            yield* Deferred.await(proceed)
            return {
              inputTokens: 120,
              outputTokens: 30,
              reasoningTokens: 10,
              cacheReadTokens: 400,
              cacheWriteTokens: 20,
              cost: 0.5,
            }
          }),
        )
        yield* h.llm.serve(parentAcks)

        const childID = outputSessionID((yield* h.call("call-agy", { agent: "agy" })).metadata)
        yield* Deferred.await(reported)
        const model = { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }
        // While the turn runs, the step already shows its model and its usage so far.
        expect(yield* steps(h, childID)).toEqual([
          {
            model,
            facts: { name: "Gemini 4 Neon", contextLimit: 1_000_000 },
            tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 50, write: 0 } },
            cost: 0.1,
          },
        ])
        expect((yield* h.sessions.get(childID))?.model).toMatchObject(model)

        yield* Deferred.succeed(proceed, undefined)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        expect(yield* steps(h, childID)).toEqual([
          {
            model,
            facts: { name: "Gemini 4 Neon", contextLimit: 1_000_000 },
            tokens: { input: 120, output: 30, reasoning: 10, cache: { read: 400, write: 20 } },
            cost: 0.5,
          },
        ])
        const session = yield* h.sessions.get(childID)
        expect(session?.model).toMatchObject(model)
        expect(session).toMatchObject({
          cost: 0.5,
          tokens: { input: 120, output: 30, reasoning: 10, cache: { read: 400, write: 20 } },
        })
      }),
    30_000,
  )

  e2e.live(
    "a step with no cost is priced by the catalogue entry it names, cache reads at the cache rate",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        // A catalogue entry of a provider this location has no credentials for, as models.dev's google is.
        const pricing = Provider.ID.make("pricing")
        yield* Provider.Service.use((providers) =>
          providers.transform((editor) =>
            editor.add({
              info: Provider.Info.empty(pricing),
              models: [
                {
                  ...Model.Info.default(pricing, Model.ID.make("gemini-4-neon")),
                  cost: [
                    {
                      input: Money.USDPerMillionTokens.make(2),
                      output: Money.USDPerMillionTokens.make(8),
                      cache: { read: Money.USDPerMillionTokens.make(0.5), write: Money.USDPerMillionTokens.make(3) },
                    },
                  ],
                },
              ],
            }),
          ),
        ).pipe(Effect.provide(h.locations.get(h.location)))
        yield* registerAgy(h, (turn) =>
          Effect.gen(function* () {
            yield* turn.model!({
              providerID: "antigravity",
              id: "gemini-4-neon",
              pricedAs: { providerID: "pricing", modelID: "gemini-4-neon" },
            })
            yield* turn.text("priced")
            return { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 0 }
          }),
        )
        yield* h.llm.serve(parentAcks)

        const childID = outputSessionID((yield* h.call("call-agy", { agent: "agy" })).metadata)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        // 1M input at $2, 0.5M output at $8 and 2M cache reads at $0.5 per million.
        expect((yield* steps(h, childID)).map((step) => step.cost)).toEqual([2 + 4 + 1])
      }),
    30_000,
  )

  e2e.live(
    "a runner that names no model keeps the session's model and its own usage, as before",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* registerAgy(h, (turn) => turn.text("plain").pipe(Effect.as({ inputTokens: 5, outputTokens: 7 })))
        yield* h.llm.serve(parentAcks)

        const childID = outputSessionID((yield* h.call("call-agy", { agent: "agy" })).metadata)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        const child = yield* h.sessions.get(childID)
        expect(yield* steps(h, childID)).toEqual([
          {
            model: child!.model!,
            facts: undefined,
            tokens: { input: 5, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: 0,
          },
        ])
        expect(child?.model).toMatchObject({ providerID: "test", id: "parent" })
      }),
    30_000,
  )

  e2e.live(
    "a failed run closes its open tool call as an error",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const fired = yield* countToolHooks(h)
        yield* registerAgy(h, (turn) =>
          Effect.gen(function* () {
            yield* turn.tool!({ callID: "agy-call-1", tool: "kernel", input: { code: "1 + 1" } })
            return yield* Effect.fail({ message: "runner crashed" })
          }),
        )
        yield* h.llm.serve(parentAcks)

        const childID = outputSessionID((yield* h.call("call-agy", { agent: "agy" })).metadata)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        yield* h.sessions.wait(h.parent.id)

        expect(yield* transcript(h, childID)).toMatchObject([
          {
            type: "tool",
            name: "kernel",
            state: { status: "error", input: { code: "1 + 1" }, error: { type: "tool.execution" } },
          },
        ])
        expect((yield* deliveredReports(h, h.parent.id))[0]?.metadata).toMatchObject({ childID, state: "error" })
        expect(fired).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "a stopped run closes its open tool call as aborted",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const opened = yield* Deferred.make<void>()
        yield* registerAgy(h, (turn) =>
          turn.tool!({ callID: "agy-call-1", tool: "grep_search", input: { pattern: "needle" } }).pipe(
            Effect.andThen(Deferred.succeed(opened, undefined)),
            Effect.andThen(Effect.never),
          ),
        )
        yield* h.llm.serve(parentAcks)

        const childID = outputSessionID((yield* h.call("call-agy", { agent: "agy" })).metadata)
        yield* Deferred.await(opened)
        expect(yield* h.sessions.stop(childID)).toBe(true)
        yield* h.sessions.wait(childID)

        expect(yield* transcript(h, childID)).toMatchObject([
          { type: "tool", name: "grep_search", state: { status: "error", error: { type: "aborted" } } },
        ])
      }),
    30_000,
  )

  e2e.live(
    "stop reaches the runner",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const started = yield* Deferred.make<void>()
        const stopped = yield* Deferred.make<void>()
        const released: string[] = []
        yield* registerAgy(
          h,
          () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
            ),
          { release: (sessionID) => Effect.sync(() => void released.push(sessionID)) },
        )
        yield* h.llm.serve(parentAcks)

        const launched = yield* h.call("call-agy", { agent: "agy" })
        const childID = outputSessionID(launched.metadata)
        yield* Deferred.await(started)
        expect(yield* h.sessions.stop(childID)).toBe(true)
        expect(yield* Deferred.await(stopped).pipe(Effect.timeoutOption("5 seconds"))).toMatchObject({ _tag: "Some" })
        expect(released).toEqual([childID])
      }),
    30_000,
  )

  e2e.live(
    "a latched start runs the external agent on the child the latch made",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const sessions: string[] = []
        yield* registerAgy(h, (turn) =>
          Effect.sync(() => sessions.push(turn.sessionID)).pipe(Effect.andThen(turn.text("opened"))),
        )
        yield* h.llm.serve(parentAcks)
        // The wakes keep a latch by making the child; when it opens, the subagent tool starts it by its sessionID.
        const child = yield* h.sessions.create({ parentID: h.parent.id, title: "review", agent: Agent.ID.make("agy") })

        const opened = yield* h.call("call-open", { agent: "agy", sessionID: child.id })
        expect(opened).toMatchObject({ status: "completed", metadata: { sessionID: child.id, status: "running" } })
        yield* waitForReports(h, h.parent.id, 1)

        expect(sessions).toEqual([child.id])
        expect((yield* deliveredReports(h, h.parent.id))[0]?.text).toContain("opened")
      }),
    30_000,
  )

  e2e.live(
    "a runner's reasoning and text reach live readers as written, before the runner's next write",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const bus = Context.get(h.context, Bus.Service)
        const thought = yield* bus
          .subscribe(SessionEvent.Reasoning.Delta)
          .pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }))
        const said = yield* bus
          .subscribe(SessionEvent.Text.Delta)
          .pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }))
        const thinking = yield* Deferred.make<void>()
        const speaking = yield* Deferred.make<void>()
        yield* registerAgy(h, (turn) =>
          Effect.gen(function* () {
            yield* turn.reasoning!("The cell will do it")
            // A long think: nothing more until the test has seen the thought.
            yield* Deferred.await(thinking)
            yield* turn.text("Before a pause")
            yield* Deferred.await(speaking)
            yield* turn.text(" and after it")
          }),
        )
        yield* h.llm.serve(parentAcks)

        const childID = outputSessionID((yield* h.call("call-agy", { agent: "agy" })).metadata)
        const reasoning = yield* Fiber.join(thought).pipe(Effect.timeoutOption("3 seconds"))
        expect(Option.flatten(reasoning).pipe(Option.map((event) => event.data))).toMatchObject(
          Option.some({ sessionID: childID, delta: "The cell will do it" }),
        )
        // A reader that arrives now (an API read, a TUI opened late) has the thought too, while the runner still waits.
        expect(yield* settledTranscript(h, childID, "The cell will do it")).toEqual([
          { type: "reasoning", text: "The cell will do it" },
        ])
        yield* Deferred.succeed(thinking, undefined)
        const text = yield* Fiber.join(said).pipe(Effect.timeoutOption("3 seconds"))
        expect(Option.flatten(text).pipe(Option.map((event) => event.data))).toMatchObject(
          Option.some({ sessionID: childID, delta: "Before a pause" }),
        )
        expect(yield* settledTranscript(h, childID, "Before a pause")).toEqual([
          { type: "reasoning", text: "The cell will do it" },
          { type: "text", text: "Before a pause" },
        ])
        yield* Deferred.succeed(speaking, undefined)
        yield* waitForReports(h, h.parent.id, 1)
        expect(yield* transcript(h, childID)).toEqual([
          { type: "reasoning", text: "The cell will do it" },
          { type: "text", text: "Before a pause and after it" },
        ])
      }),
    30_000,
  )

  e2e.live(
    "a runner's hold shows as the step's routing hold",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const retries = yield* Context.get(h.context, Bus.Service)
          .subscribe(SessionEvent.RetryScheduled)
          .pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }))
        yield* registerAgy(h, (turn) =>
          turn
            .hold({ reason: "agy is out of quota", until: Date.now() + 100 })
            .pipe(Effect.andThen(turn.text("after the hold"))),
        )
        yield* h.llm.serve(parentAcks)

        yield* h.call("call-agy", { agent: "agy" })
        yield* waitForReports(h, h.parent.id, 1)

        expect(yield* Fiber.join(retries)).toMatchObject({
          _tag: "Some",
          value: { data: { error: { type: "route.deferred", message: "agy is out of quota" } } },
        })
        expect((yield* deliveredReports(h, h.parent.id))[0]?.text).toContain("after the hold")
      }),
    30_000,
  )

  e2e.live(
    "stopping an idle external child releases it once",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const released: string[] = []
        yield* registerAgy(h, (turn) => turn.text("done"), {
          release: (sessionID) => Effect.sync(() => void released.push(sessionID)),
        })
        yield* h.llm.serve(parentAcks)
        const childID = outputSessionID((yield* h.call("call-agy", { agent: "agy" })).metadata)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        expect(released).toEqual([])

        yield* h.sessions.stop(childID)
        yield* h.sessions.remove(childID)
        expect(released).toEqual([childID])
      }),
    30_000,
  )

  e2e.live(
    "a start the plugin holds is answered as held, with its reason",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const until = Date.now() + 100
        yield* registerAgy(
          h,
          (turn) => turn.hold({ reason: "agy is out of quota", until }).pipe(Effect.andThen(turn.text("ran"))),
          { admit: () => Effect.succeed({ held: { reason: "agy is out of quota", until } }) },
        )
        yield* h.llm.serve(parentAcks)

        const started = yield* h.call("call-agy", { agent: "agy" })
        expect(started).toMatchObject({ status: "completed", metadata: { status: "held" } })
        if (started.status !== "completed") return
        expect(JSON.stringify(started.content)).toContain("The subagent is held (sessionID: ")
        expect(JSON.stringify(started.content)).toContain("agy is out of quota")
        yield* waitForReports(h, h.parent.id, 1)
      }),
    30_000,
  )

  e2e.live(
    "a name no plugin registered is still refused",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        expect(yield* h.call("call-nobody", { agent: "nobody" })).toMatchObject({
          status: "error",
          error: { message: "Unknown agent: nobody" },
        })
      }),
    30_000,
  )
})
