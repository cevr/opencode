import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"

/**
 * One text of a session on its way into the session search index. A tool call and a user's shell turn carry what went
 * in and what came out apart, so a hook can keep one and withhold the other. Texts are whole here; the host indexes the
 * start of each, as it does without a hook.
 */
export type SessionSearchPart =
  /** A session's title, a user's message, an assistant's text or a compaction's summary. */
  | { readonly type: "title" | "user" | "text" | "summary"; text: string }
  /** A tool call: its input as JSON, and its error and text output. */
  | { readonly type: "tool"; readonly name: string; input: string; output: string }
  /** A user's own shell turn: its command and what it printed. */
  | { readonly type: "shell"; input: string; output: string }

/**
 * Runs for each text about to enter the session search index: on a finished message, a new title, and every stored one
 * when the index is built. What the hook leaves here is all a search can match, rank, count, quote or page by. Change
 * `part`'s texts to index something else ("" for nothing), or set `withhold` to keep the whole part out, a tool's name
 * included. The hook answers by changing the event and returns nothing. A hook that fails, returns a value, leaves a
 * wrong type or takes over five seconds keeps its part out; the host logs the first such failure.
 *
 * The index holds every session of the database, so a hook decides for all of them, whichever location registered it,
 * and more than one runs in turn. The host remembers which plugin decided and the `version` its hook was registered
 * with (`{ version: "2" }`, the third argument). Change the version whenever the same text could be decided otherwise:
 * the index is then emptied and built again, and a search says it is partial meanwhile. While a remembered plugin is
 * missing, new text stays out; its own start without the hook ends that. Experimental.
 */
export interface SessionSearchIndexing {
  readonly sessionID: Session.ID
  /** Absent for a title. */
  readonly messageID?: SessionMessage.ID
  readonly part: SessionSearchPart
  withhold: boolean
}
