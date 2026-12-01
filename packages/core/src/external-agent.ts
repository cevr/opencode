export * as ExternalAgent from "./external-agent.js"

import type { ExternalAgent as Definition } from "@opencode/plugin/effect/agent"
import type { Registration } from "@opencode/plugin/effect/registration"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, type Scope } from "effect"
import { Agent } from "./agent.js"

export type { Definition }
export type Run = Definition["run"]

/** Agent kinds plugins run themselves: each is a subagent in the agent list, and its runner by agent id. */
export interface Interface {
  readonly register: (definition: Definition) => Effect.Effect<Registration, never, Scope.Scope>
  /** The runner of an external agent, or undefined for an agent the host runs. */
  readonly runner: (id: Agent.ID) => Run | undefined
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ExternalAgent") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const runners = new Map<Agent.ID, Run>()
    return Service.of({
      register: Effect.fn("ExternalAgent.register")(function* (definition) {
        const id = Agent.ID.make(definition.id)
        const run = definition.run
        runners.set(id, run)
        const listed = yield* agents.transform((editor) =>
          editor.update(id, (agent) => {
            agent.mode = "subagent"
            agent.description = definition.description
          }),
        )
        const dispose = Effect.suspend(() => {
          if (runners.get(id) === run) runners.delete(id)
          return listed.dispose
        })
        yield* Effect.addFinalizer(() => dispose)
        return { dispose }
      }),
      runner: (id) => runners.get(id),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Agent.node] })
