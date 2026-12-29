export * as JobTool from "./job-tool.js"

// Fork feature (shell-restart-wake): a plugin may give a session a `job` tool, whose commands outlive the server and the
// process daemon a background shell's command ends with. The notice of a command cut that way names the tool to the
// sessions that have it, so the agent's second run is not cut as well.

import type { Tool as ToolSchema } from "@opencode/schema/tool"
import { Cause, Clock, Duration, Effect, Fiber, Ref, type Scope } from "effect"
import { Agent } from "../agent.js"
import type { Instance } from "../instance/service.js"
import { Permission } from "../permission.js"
import { Plugin } from "../plugin/service.js"
import { Tool } from "../tool.js"
import type { SessionSchema } from "./schema.js"
import type { SessionStore } from "./store.js"

const ID = "job"

export const RUN_AGAIN = "To run it again so that it survives a restart, start it with the job tool."

/** How long the notices of one restart may wait, all together, for the plugins that would register the tool. */
export const PLUGINS_BOUND = Duration.seconds(5)

/**
 * Whether `session` may call the job tool. Read from the registry, not from a request's snapshot: one with a runtime
 * tool names only that tool, though the session reaches every other through it.
 */
export const allowed = (
  tools: ReadonlyArray<ToolSchema.Info & { readonly id: string }>,
  agent: Agent.Selection,
  session: Pick<SessionSchema.Info, "permissions">,
) => {
  const tool = tools.find((tool) => tool.id === ID)
  if (!tool || !agent.info) return false
  const policy = Permission.Policy.fromRules(agent.info.permissions, session.permissions ?? [])
  return !Permission.Policy.isActionDenied(policy, tool.options?.permission ?? ID)
}

/**
 * Asks it of a session whose Location may still be starting. False if its plugins are not there within the bound, or
 * its directory or services are gone. Every question asked of one `make` draws on the same bound, so a restart with
 * many cut commands waits no longer than one with a single command. The work itself is left to `scope`: a Location that
 * cannot be interrupted while it starts does not hold the asker.
 */
export const make = (input: {
  readonly store: SessionStore.Interface
  readonly instances: Instance.Interface
  readonly scope: Scope.Scope
}) => {
  const left = Ref.makeUnsafe(Duration.toMillis(PLUGINS_BOUND))
  return Effect.fn("JobTool.offered")(function* (sessionID: SessionSchema.ID) {
    const session = yield* input.store.get(sessionID)
    if (!session) return false
    const asking = yield* Effect.gen(function* () {
      yield* Plugin.awaitActivation
      const tools = yield* Tool.Service
      const agents = yield* Agent.Service
      return allowed(yield* tools.list(), yield* agents.select(session.agent), session)
    }).pipe(
      input.instances.provide(session),
      Effect.catchCause((cause) =>
        Effect.logDebug("cannot tell whether a session has the job tool", {
          sessionID,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(false)),
      ),
      Effect.forkIn(input.scope, { startImmediately: true }),
    )
    const from = yield* Clock.currentTimeMillis
    return yield* Fiber.join(asking).pipe(
      Effect.timeoutOrElse({
        duration: yield* Ref.get(left),
        orElse: () => Fiber.interrupt(asking).pipe(Effect.forkIn(input.scope), Effect.as(false)),
      }),
      Effect.ensuring(
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => Ref.update(left, (value) => Math.max(0, value - (now - from)))),
        ),
      ),
    )
  })
}
