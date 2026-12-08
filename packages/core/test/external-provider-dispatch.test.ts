import { describe, expect } from "bun:test"
import { AI, LanguageModel } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/internal/protocols"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Environment } from "@opencode/core/environment/index"
import { ExternalAgent as ExternalAgents } from "@opencode/core/external-agent"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { Shell } from "@opencode/core/shell"
import { ShellSelect } from "@opencode/core/shell/select"
import { Tool } from "@opencode/core/tool"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import type { ExternalAgent, ExternalAgentTurn } from "@opencode/plugin/effect/agent"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Context, Effect, Layer, Schedule, Schema } from "effect"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"
import { host } from "./plugin/host"

// Laws of dispatch by model (fork, provider-dispatch): a step whose model is a model of the provider an external agent
// runs is handed to that agent's runner, whatever agent its session runs, from its first turn, with the model and the
// variant it names; the host never resolves such a model (no package is ever built for it). An ordinary model on the
// external agent runs that agent by its name, as before dispatch by model.

const e2e = testEffect(Layer.empty)

const EXTERNAL = Provider.ID.make("antigravity")
const ORDINARY = Provider.ID.make("test")

const pluginSupervisor = makeLocationNode({
  name: "test/external-provider-dispatch-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* registerToolPlugin(SubagentTool.Plugin, {}, (name, callback) => hooks.register("tool", name, callback))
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

/**
 * The session's model is its stored one; resolving it records the model and serves a scripted model by that id. An
 * external provider's model reaching `resolve` is the path that builds a package for it: recorded, and refused as the
 * resolver refuses a provider with no package.
 */
const models = (resolved: Array<string>) =>
  Layer.succeed(
    SessionRunnerModel.Service,
    SessionRunnerModel.Service.of({
      select: (session) =>
        session.model
          ? Effect.succeed({ info: undefined, ref: session.model, variant: session.model.variant, origin: "explicit" })
          : Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
      resolve: (session) =>
        Effect.gen(function* () {
          const ref = session.model
          if (!ref) return yield* new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })
          resolved.push(`${ref.providerID}/${ref.id}`)
          if (ref.providerID === EXTERNAL)
            return yield* Effect.die(new Error(`Unsupported package for ${ref.providerID}/${ref.id}`))
          return SessionRunnerModel.resolved(
            LanguageModel.make({
              id: ref.id,
              provider: ref.providerID,
              api: OpenAIChat.api.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
            }),
            {
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              cost: [],
              limit: { context: 200_000, output: 32_000 },
            },
          )
        }),
    }),
  )

const harness = Effect.fnUntraced(function* () {
  const dir = yield* tmpdirScoped()
  const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
  const global = yield* Layer.buildWithScope(tempGlobalLayer, yield* Effect.scope)
  const llmContext = yield* Layer.buildWithScope(
    TestLLM.testLayer({ fallback: TestLLM.text("parent ack", "parent-ack") }),
    yield* Effect.scope,
  )
  const llm = Context.get(llmContext, TestLLM.Test)
  const resolved: Array<string> = []
  const context = yield* Layer.buildWithScope(
    AppNodeBuilder.build(nodes, [
      Database.node.replace(Database.configured({ path: ":memory:" })),
      offlineModels,
      PluginSupervisor.node.replace(pluginSupervisor),
      LayerNodePlatform.aiClient.replace(Layer.succeedContext(llmContext as Context.Context<AI.Service>)),
      SessionRunnerModel.node.replace(models(resolved)),
      Global.node.replace(Layer.succeedContext(global)),
    ]),
    yield* Effect.scope,
  )
  const sessions = Context.get(context, Session.Service)
  const locations = Context.get(context, LocationServiceMap.Service)
  const at = locations.get(location)
  yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(at))
  yield* Agent.Service.use((agents) =>
    agents.transform((editor) => {
      for (const id of ["build", "reviewer", "fallback"])
        editor.update(Agent.ID.make(id), (agent) => {
          agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
          // The chosen agent's own prompt: an external turn's input never carries it.
          agent.system = `the ${id} agent's own prompt`
          agent.instructions = `the ${id} agent's own instructions`
        })
      editor.update(toolIdentity.agent, (agent) => {
        agent.mode = "primary"
      })
      for (const id of ["reviewer", "fallback"])
        editor.update(Agent.ID.make(id), (agent) => {
          agent.mode = "subagent"
        })
    }),
  ).pipe(Effect.provide(at))
  // An ordinary provider and one an external agent runs, its model with the efforts as variants and no package.
  yield* Provider.Service.use((providers) =>
    providers.transform((editor) => {
      editor.add({
        info: { ...Provider.Info.empty(ORDINARY), activation: "enabled" },
        models: [
          Model.Info.default(ORDINARY, Model.ID.make("parent")),
          Model.Info.default(ORDINARY, Model.ID.make("worker")),
        ],
      })
      editor.add({
        info: { ...Provider.Info.empty(EXTERNAL), activation: "enabled" },
        models: [
          {
            ...Model.Info.default(EXTERNAL, Model.ID.make("gemini-4-carbon")),
            variants: [{ id: Model.VariantID.make("low") }, { id: Model.VariantID.make("high") }],
          },
        ],
      })
    }),
  ).pipe(Effect.provide(at))
  const registry = yield* Tool.Service.pipe(Effect.provide(at))
  const parent = yield* sessions.create({
    location,
    model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: ORDINARY }),
  })
  const call = (id: string, input: Record<string, unknown>) =>
    executeTool(registry, {
      sessionID: parent.id,
      ...toolIdentity,
      call: {
        type: "tool-call" as const,
        id,
        name: SubagentTool.name,
        input: { description: `task ${id}`, prompt: "review this", ...input },
      },
    })
  /** Registers agy through the plugin API, as the acp-agent plugin does; `provider` is the seam under test. */
  const register = (definition: Partial<ExternalAgent> & Pick<ExternalAgent, "run">) =>
    ExternalAgents.Service.pipe(
      Effect.provide(at),
      Effect.map((externals) => host({ agent: { ...host().agent, external: externals.register } })),
      Effect.flatMap((ctx) =>
        ctx.agent.external({ id: "agy", description: "An Antigravity worker", provider: EXTERNAL, ...definition }),
      ),
    )
  return { llm, resolved, sessions, parent, location, call, register }
})

type Harness = Effect.Success<ReturnType<typeof harness>>

/** What the external runner saw of each turn it ran, by session. */
type Seen = { readonly agent: string; readonly prompt: string; readonly selected: unknown }

const answering = (seen: Map<string, Seen>) => (turn: ExternalAgentTurn) =>
  Effect.sync(() => seen.set(turn.sessionID, { agent: turn.agent, prompt: turn.prompt, selected: turn.selected })).pipe(
    Effect.andThen(turn.text("external answer")),
  )

const outputSessionID = (value: unknown) =>
  Schema.decodeUnknownSync(Schema.Struct({ sessionID: Session.ID }))(value).sessionID

/** The text of a session's assistant replies, once one exists (polled for up to 10 s). */
const replies = (h: Harness, sessionID: Session.ID) =>
  h.sessions.context(sessionID).pipe(
    Effect.map((messages) =>
      messages.flatMap((message) =>
        message.type === "assistant"
          ? [
              ...message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
              ...(message.error ? [`error: ${message.error.message}`] : []),
            ]
          : [],
      ),
    ),
    Effect.repeat({ until: (texts) => texts.length > 0, times: 500, schedule: Schedule.spaced(20) }),
  )

const stepModels = (h: Harness, sessionID: Session.ID) =>
  h.sessions
    .context(sessionID)
    .pipe(
      Effect.map((messages) => messages.flatMap((message) => (message.type === "assistant" ? [message.model] : []))),
    )

const AGENTS = ["reviewer", "fallback", "agy"] as const
const MODELS = [
  { model: "test/worker", external: false },
  { model: "antigravity/gemini-4-carbon", external: true },
  { model: "antigravity/gemini-4-carbon#high", external: true },
  { model: "antigravity/gemini-4-carbon#low", external: true },
] as const
const PAIRS = AGENTS.flatMap((agent) => MODELS.map((entry) => ({ agent, ...entry })))

const refOf = (model: string) => {
  const [ids, variant] = model.split("#")
  const [providerID, id] = ids!.split("/")
  return { providerID, id, ...(variant === undefined ? {} : { variant }) }
}

describe("dispatch by model: a provider's models run by the external agent that declares it", () => {
  e2e.live(
    "every (agent, model) start: the runner iff the model is the provider's or the agent is agy, with the model it names",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const seen = new Map<string, Seen>()
        yield* h.register({ run: answering(seen) })
        yield* h.llm.serve((request) =>
          request.model.id === "worker" ? TestLLM.text("native answer", "native") : TestLLM.text("parent ack", "ack"),
        )
        for (const [index, pair] of PAIRS.entries()) {
          const launched = yield* h.call(`call-${index}`, { agent: pair.agent, model: pair.model })
          expect(launched, `${pair.agent} on ${pair.model}`).toMatchObject({
            status: "completed",
            metadata: { status: "running" },
          })
          const childID = outputSessionID(launched.metadata)
          const texts = yield* replies(h, childID)
          const byRunner = pair.external || pair.agent === "agy"
          expect({ pair, texts }).toEqual({ pair, texts: [byRunner ? "external answer" : "native answer"] })
          const turn = seen.get(childID)
          expect({ pair, ran: turn !== undefined }).toEqual({ pair, ran: byRunner })
          if (turn === undefined) continue
          // The runner gets the model the start named, variant and all, only when it runs it by that model.
          expect({ pair, selected: turn.selected }).toEqual({
            pair,
            selected: pair.external ? refOf(pair.model) : undefined,
          })
          // What applies inside an external turn: the session's input, never the chosen agent's prompt.
          expect({ pair, turn: { agent: turn.agent, prompt: turn.prompt } }).toEqual({
            pair,
            turn: { agent: pair.agent, prompt: "You are a subagent spawned by another session.\nreview this" },
          })
          // From its first turn the step runs on the real model, not a stand-in.
          // (A session stores a model named with no variant as variant "default".)
          if (pair.external)
            expect({
              pair,
              models: (yield* stepModels(h, childID)).map(
                (model) => `${model.providerID}/${model.id}#${model.variant}`,
              ),
            }).toEqual({ pair, models: [pair.model.includes("#") ? pair.model : `${pair.model}#default`] })
          yield* h.sessions.wait(childID)
        }
        // No external model was ever resolved (no package built), and none reached a model request.
        expect(h.resolved.filter((model) => model.startsWith("antigravity/"))).toEqual([])
        expect((yield* h.llm.requests()).filter((request) => request.model.provider === "antigravity")).toEqual([])
      }),
    60_000,
  )

  e2e.live(
    "a plain session on the provider's model (as picked in the TUI or by opencode run -m) is run by the runner",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const seen = new Map<string, Seen>()
        yield* h.register({ run: answering(seen) })
        const session = yield* h.sessions.create({
          location: h.location,
          model: Model.Ref.make({
            providerID: EXTERNAL,
            id: Model.ID.make("gemini-4-carbon"),
            variant: Model.VariantID.make("high"),
          }),
        })
        yield* h.sessions.prompt({ sessionID: session.id, text: "hello agy" })
        expect(yield* replies(h, session.id)).toEqual(["external answer"])
        expect(seen.get(session.id)).toEqual({
          agent: "build",
          prompt: "hello agy",
          selected: { providerID: "antigravity", id: "gemini-4-carbon", variant: "high" },
        })
        expect(h.resolved.filter((model) => model.startsWith("antigravity/"))).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "a start by model on another agent is gated by the runner's admit: held, it answers held",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const admitted: string[] = []
        const until = Date.now() + 3_600_000
        yield* h.register({
          run: (turn) => turn.text("ran"),
          admit: (sessionID) =>
            Effect.sync(() => admitted.push(sessionID)).pipe(
              Effect.as({ held: { reason: "agy's quota is spent", until } }),
            ),
        })
        const launched = yield* h.call("call-held", { agent: "reviewer", model: "antigravity/gemini-4-carbon#high" })
        const childID = outputSessionID(launched.metadata)
        expect(admitted).toEqual([childID])
        expect(launched).toMatchObject({ metadata: { status: "held" } })
        // An ordinary start on a plain agent asks no external admit.
        yield* h.llm.serve(() => TestLLM.text("native answer", "native"))
        yield* h.call("call-plain", { agent: "reviewer", model: "test/worker" })
        expect(admitted).toEqual([childID])
      }),
    30_000,
  )

  e2e.live(
    "a registration is granted the provider it names, once: a plugin tells the seam by it",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const first = yield* h.register({ run: (turn) => turn.text("first") })
        const second = yield* h.register({ id: "other", run: (turn) => turn.text("second") })
        const none = yield* h.register({ id: "plain", provider: undefined, run: (turn) => turn.text("plain") })
        expect([first.provider, second.provider, none.provider]).toEqual(["antigravity", undefined, undefined])
      }),
    30_000,
  )
})
