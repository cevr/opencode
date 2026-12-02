export * as ExternalAgent from "./external-agent.js"

import type { ExternalAgent as Definition, ExternalAgentAdmission } from "@opencode/plugin/effect/agent"
import type { Registration } from "@opencode/plugin/effect/registration"
import { SessionEvent } from "@opencode/schema/session-event"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, type Scope, Stream } from "effect"
import { Agent } from "./agent.js"
import { Bus } from "./bus.js"

export type { Definition }
export type Run = Definition["run"]

/** Agent kinds plugins run themselves: each is a subagent in the agent list, and its runner by agent id. */
export interface Interface {
  readonly register: (definition: Definition) => Effect.Effect<Registration, never, Scope.Scope>
  /** The runner of an external agent, or undefined for an agent the host runs. */
  readonly runner: (id: Agent.ID) => Run | undefined
  /** Notes that `sessionID` runs external agent `id`, so a later stop, removal or archive releases it. */
  readonly ran: (id: Agent.ID, sessionID: string) => void
  /** The plugin's verdict on starting `sessionID` (`admit`); undefined for an agent the host runs. */
  readonly admit: (id: Agent.ID, sessionID: string) => Effect.Effect<ExternalAgentAdmission | undefined>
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
        const dispose = Effect.suspend(() => {
          if (definitions.get(id) === definition) definitions.delete(id)
          return listed.dispose
        })
        yield* Effect.addFinalizer(() => dispose)
        return { dispose }
      }),
      runner: (id) => definitions.get(id)?.run,
      ran,
      admit: (id, sessionID) =>
        Effect.suspend(() => {
          const definition = definitions.get(id)
          if (!definition) return Effect.succeed(undefined)
          ran(id, sessionID)
          return definition.admit ? definition.admit(sessionID) : Effect.succeed({})
        }),
      release,
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Agent.node, Bus.node] })
