export * as ExternalAgent from "./external-agent.js"

import type {
  ExternalAgent as Definition,
  ExternalAgentAdmission,
  ExternalAgentRegistration,
} from "@opencode/plugin/effect/agent"
import type { Model } from "@opencode/schema/model"
import { SessionEvent } from "@opencode/schema/session-event"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, type Scope, Stream } from "effect"
import { Agent } from "./agent.js"
import { Bus } from "./bus.js"

export type { Definition }
export type Run = Definition["run"]

/** The external agent a session's step runs on, and the model it was dispatched by, if by its model. */
export interface Dispatch {
  readonly id: Agent.ID
  readonly run: Run
  /** The step's model, when its provider is the one this agent runs (`Definition.provider`). */
  readonly selected?: Model.Ref
}

/**
 * Agent kinds plugins run themselves: each is a subagent in the agent list, and its runner by agent id, or by the
 * provider of the step's model when the agent declares one.
 */
export interface Interface {
  readonly register: (definition: Definition) => Effect.Effect<ExternalAgentRegistration, never, Scope.Scope>
  /**
   * The external agent that runs a step of a session on `agent` with `model`: the one that runs the model's provider,
   * else the one `agent` is; undefined for a step the host runs.
   */
  readonly dispatch: (agent: Agent.ID | undefined, model: Model.Ref | undefined) => Dispatch | undefined
  /** Notes that `sessionID` runs external agent `id`, so a later stop, removal or archive releases it. */
  readonly ran: (id: Agent.ID, sessionID: string) => void
  /**
   * The plugin's verdict on starting `sessionID` on `agent` with `model` (`admit`, of the agent `dispatch` picks);
   * undefined for a session the host runs.
   */
  readonly admit: (
    agent: Agent.ID,
    sessionID: string,
    model?: Model.Ref,
  ) => Effect.Effect<ExternalAgentAdmission | undefined>
  /** Tells the plugin of a session it ran that the session stopped; once until it runs again. */
  readonly release: (sessionID: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ExternalAgent") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const bus = yield* Bus.Service
    const definitions = new Map<Agent.ID, Definition>()
    // The agent that runs each provider's models, by provider id: the first to claim it.
    const providers = new Map<string, Definition>()
    const pick = (agent: Agent.ID | undefined, model: Model.Ref | undefined) => {
      const byModel = model === undefined ? undefined : providers.get(model.providerID)
      if (byModel) return { definition: byModel, selected: model }
      const byName = agent === undefined ? undefined : definitions.get(agent)
      return byName ? { definition: byName } : undefined
    }
    const dispatch = (agent: Agent.ID | undefined, model: Model.Ref | undefined): Dispatch | undefined => {
      const picked = pick(agent, model)
      if (!picked) return undefined
      const id = Agent.ID.make(picked.definition.id)
      return picked.selected
        ? { id, run: picked.definition.run, selected: picked.selected }
        : { id, run: picked.definition.run }
    }
    // Sessions an external agent ran or admitted, by its definition then, until released.
    const sessions = new Map<string, Definition>()
    const ran = (id: Agent.ID, sessionID: string) => {
      const definition = definitions.get(id)
      if (definition) sessions.set(sessionID, definition)
    }
    const release = (sessionID: string) =>
      Effect.suspend(() => {
        const definition = sessions.get(sessionID)
        sessions.delete(sessionID)
        return definition?.release ? definition.release(sessionID) : Effect.void
      }).pipe(Effect.ignoreCause({ log: "Warn", message: "External agent release failed" }))
    // A removed or archived session is released as a stopped one is.
    yield* bus.subscribe([SessionEvent.Deleted, SessionEvent.Archived]).pipe(
      Stream.runForEach((event) => release(event.data.sessionID)),
      Effect.forkScoped({ startImmediately: true }),
    )
    return Service.of({
      register: Effect.fn("ExternalAgent.register")(function* (definition) {
        const id = Agent.ID.make(definition.id)
        definitions.set(id, definition)
        const listed = yield* agents.transform((editor) =>
          editor.update(id, (agent) => {
            agent.mode = "subagent"
            agent.description = definition.description
          }),
        )
        const provider = definition.provider
        const granted = provider !== undefined && !providers.has(provider)
        if (granted) providers.set(provider, definition)
        const dispose = Effect.suspend(() => {
          if (definitions.get(id) === definition) definitions.delete(id)
          if (granted && providers.get(provider) === definition) providers.delete(provider)
          return listed.dispose
        })
        yield* Effect.addFinalizer(() => dispose)
        return granted ? { dispose, provider } : { dispose }
      }),
      dispatch,
      ran,
      admit: (agent, sessionID, model) =>
        Effect.suspend(() => {
          const definition = pick(agent, model)?.definition
          if (!definition) return Effect.succeed(undefined)
          sessions.set(sessionID, definition)
          return definition.admit ? definition.admit(sessionID) : Effect.succeed({})
        }),
      release,
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Agent.node, Bus.node] })
