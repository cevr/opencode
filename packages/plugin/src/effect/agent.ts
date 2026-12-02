import type { AgentApi } from "@opencode/client/effect/api"
import type { Agent } from "@opencode/schema/agent"
import type { Effect, Scope, Types } from "effect"
import type { Registration, Transform } from "./registration.js"

export interface AgentEditor {
  list(): readonly Types.DeepMutable<Agent.Info>[]
  get(id: string): Types.DeepMutable<Agent.Info> | undefined
  default(id: string | undefined): void
  update(id: string, update: (agent: Types.DeepMutable<Agent.Info>) => void): void
  remove(id: string): void
}

/** One turn of an external agent's child session: the input it delivers, and the channels its reply goes through. */
export interface ExternalAgentTurn {
  readonly sessionID: string
  readonly parentID: string | undefined
  readonly agent: string
  /** The text of the input this turn delivers: the session's user messages since its last reply, joined. */
  readonly prompt: string
  /** Streams part of the turn's reply. The reply is all the text written, in order; it is the turn's final message. */
  readonly text: (delta: string) => Effect.Effect<void>
  /**
   * Streams part of the turn's reasoning, as a reasoning part ordered with the text and tool calls around it. Optional
   * so a runner can tell a host older than transcript parts: `if (turn.reasoning) …`.
   */
  readonly reasoning?: (delta: string) => Effect.Effect<void>
  /**
   * Records a tool call the runner made, as a tool part in state running that shows in the transcript as a model's
   * call does: the host does not execute it, ask permission for it or fire tool hooks. A registered tool's name renders
   * with that tool's view; any other name renders generically. A call left open when the turn ends, fails or is
   * stopped is closed as an error. Optional, as `reasoning` is.
   */
  readonly tool?: (call: ExternalAgentToolCall) => Effect.Effect<ExternalAgentToolHandle>
  /** Holds the turn until `until` (epoch ms), shown as the step's retry state as a routing hold is; interruptible. */
  readonly hold: (input: { readonly reason: string; readonly until: number }) => Effect.Effect<void>
}

/** A tool call an external agent's runner made. */
export interface ExternalAgentToolCall {
  /** Unique within the turn. */
  readonly callID: string
  /** The runner's tool name; it need not be a tool the host has. */
  readonly tool: string
  readonly input: Record<string, unknown>
  /** Kept in the part's metadata as `title`. */
  readonly title?: string
}

/** An open tool call. Each method after the call is closed does nothing. */
export interface ExternalAgentToolHandle {
  /** Merges into the running part's metadata; `title` and `output` (the output so far) land as those keys. */
  readonly update: (input: {
    readonly title?: string
    readonly metadata?: Record<string, unknown>
    readonly output?: string
  }) => Effect.Effect<void>
  /** Completes the call with its output as the part's text content; metadata merges as `update`'s does. */
  readonly complete: (input: {
    readonly output: string
    readonly title?: string
    readonly metadata?: Record<string, unknown>
  }) => Effect.Effect<void>
  /** Fails the call with `message` as its error. */
  readonly fail: (message: string) => Effect.Effect<void>
}

/** What a finished turn used, recorded on its step as a model's usage is. */
export interface ExternalAgentUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  /** USD; absent is zero. */
  readonly cost?: number
}

/**
 * An agent kind a plugin runs itself. The host lists it as a subagent and starts it through the subagent tool like
 * any other, then calls `run` for each turn in place of its own model loop. A failure fails the turn with its message;
 * a stop interrupts `run`.
 */
export interface ExternalAgent {
  readonly id: string
  /** Shown in the subagent tool's list of available subagents. */
  readonly description: string
  readonly run: (turn: ExternalAgentTurn) => Effect.Effect<ExternalAgentUsage | void, { readonly message: string }>
  /**
   * Asked when the subagent tool starts or continues a child, before it answers its caller: a `held` verdict answers
   * that the child is held, with its reason, instead of running. Absent, every start runs.
   */
  readonly admit?: (sessionID: string) => Effect.Effect<ExternalAgentAdmission>
  /** Called once when a child this agent ran or admitted is stopped (idle or mid-turn), removed or archived. */
  readonly release?: (sessionID: string) => Effect.Effect<void>
}

export interface ExternalAgentAdmission {
  readonly held?: { readonly reason: string; readonly until: number }
}

export interface AgentDomain extends AgentApi<unknown> {
  readonly transform: Transform<AgentEditor>
  readonly reload: () => Effect.Effect<void>
  /** Registers an external agent kind until the plugin's scope closes. */
  readonly external: (agent: ExternalAgent) => Effect.Effect<Registration, never, Scope.Scope>
}
