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
  /**
   * Names the model this turn's step runs on, as a native step records its model: the assistant message and the
   * session carry it. Call it before the first write so the step shows it while it runs; a later call moves the
   * session's model only. Optional, as `reasoning` is.
   */
  readonly model?: (model: ExternalAgentModel) => Effect.Effect<void>
  /**
   * Reports the usage the step has reached while it runs (the step's totals so far, not a delta), so its live context
   * and cost move. The usage `run` returns is the step's final usage. Optional, as `reasoning` is.
   */
  readonly usage?: (usage: ExternalAgentUsage) => Effect.Effect<void>
  /**
   * The model the session's step selected, when it is a model of the provider this agent runs (`ExternalAgent.provider`):
   * the turn was dispatched by that model, and its variant is the one the caller named (absent when none was). Absent on a turn dispatched by
   * the agent's own name, and on a host older than dispatch by model.
   */
  readonly selected?: ExternalAgentModelRef
  /** Holds the turn until `until` (epoch ms), shown as the step's retry state as a routing hold is; interruptible. */
  readonly hold: (input: { readonly reason: string; readonly until: number }) => Effect.Effect<void>
}

/** A model as a session selects it: its provider, its id and the variant named, if any. */
export interface ExternalAgentModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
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

/**
 * The model a step runs on. Its ids need not be in the host's catalogue: an unknown model shows by `name` (else its
 * ids) and measures context against `contextLimit`; a known one reads the catalogue as usual.
 */
export interface ExternalAgentModel {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
  /** Display name for a model the catalogue lacks. */
  readonly name?: string
  /** Context window in tokens, for a model the catalogue lacks. */
  readonly contextLimit?: number
  /**
   * The catalogue entry whose prices cost the step when the usage gives no `cost`, for a model the catalogue lacks
   * under its own ids (e.g. Antigravity's gemini-4-neon priced as google's). Absent, the step's own ids price it.
   */
  readonly pricedAs?: { readonly providerID: string; readonly modelID: string }
}

/** What a turn used, recorded on its step in the fields a model's usage fills. */
export interface ExternalAgentUsage {
  /** Input tokens not read from or written to the cache. */
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly reasoningTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  /** USD, as charged. Absent, the catalogue's prices for the step's model (or its `pricedAs`) give it; none, zero. */
  readonly cost?: number
  /** The step's model, as `turn.model` names it; a later name than the turn's wins. */
  readonly model?: ExternalAgentModel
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
  /**
   * The provider whose models this agent runs. A step whose model is one of them is handed to `run` from its first
   * turn, whatever agent its session runs (a subagent start naming the model, a session's picked model, `opencode run
   * -m`), with `turn.selected` naming it; the host never builds a model for it, and `admit` and `release` gate those
   * sessions as they gate this agent's own. Inside such a turn only the turn's input applies: the session agent's
   * prompt, its tools and its permissions do not. One agent runs a provider: a later claim on it is not granted.
   */
  readonly provider?: string
  readonly run: (turn: ExternalAgentTurn) => Effect.Effect<ExternalAgentUsage | void, { readonly message: string }>
  /**
   * Asked when the subagent tool starts or continues a child, before it answers its caller: a `held` verdict answers
   * that the child is held, with its reason, instead of running. Absent, every start runs.
   */
  readonly admit?: (sessionID: string) => Effect.Effect<ExternalAgentAdmission>
  /** Called once when a child this agent ran or admitted is stopped (idle or mid-turn), removed or archived. */
  readonly release?: (sessionID: string) => Effect.Effect<void>
}

/** An external agent's registration, as the host granted it. */
export interface ExternalAgentRegistration extends Registration {
  /**
   * The provider the host runs through this agent, as `ExternalAgent.provider` asked: absent when it asked none, when
   * another agent already runs that provider, and on a host older than dispatch by model (so a plugin can tell).
   */
  readonly provider?: string
}

export interface ExternalAgentAdmission {
  readonly held?: { readonly reason: string; readonly until: number }
}

export interface AgentDomain extends AgentApi<unknown> {
  readonly transform: Transform<AgentEditor>
  readonly reload: () => Effect.Effect<void>
  /** Registers an external agent kind until the plugin's scope closes. */
  readonly external: (agent: ExternalAgent) => Effect.Effect<ExternalAgentRegistration, never, Scope.Scope>
}
