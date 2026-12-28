import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"

/** Text to index, all of it or in pieces of different classes. A word must not be cut in two by pieces. */
export type SessionSearchText = string | ReadonlyArray<SessionSearchPiece>
export interface SessionSearchPiece {
  readonly text: string
  /** One of the classes the hook was registered with. Without one the piece keeps its part's class. */
  readonly class?: string
}

/**
 * One text of a session on its way into the session search index, whole as stored, and what `index` puts there in its
 * place: the same, until a hook changes it. "" and [] are nothing. A tool call and a user's shell turn carry what went in
 * and what came out apart. The host indexes the start of each field (and of each class of it), as it does without a hook.
 */
export type SessionSearchPart = {
  readonly sessionID: Session.ID
  /** Absent for a title. */
  readonly messageID?: SessionMessage.ID
  /** The class an earlier plugin's hook gave this text. A later one gets each class of a text as a part of its own. */
  readonly class?: string
  /** Set to keep the whole part out, a tool's name included. */
  withhold: boolean
} & (
  | {
      /** A session's title, a user's message, an assistant's text or a compaction's summary. */
      readonly type: "title" | "user" | "text" | "summary"
      readonly text: string
      readonly index: { text: SessionSearchText }
    }
  | {
      /** A tool call: its input as JSON, and its error and text output. */
      readonly type: "tool"
      readonly name: string
      readonly input: string
      readonly output: string
      readonly index: { name: SessionSearchText; input: SessionSearchText; output: SessionSearchText }
    }
  | {
      /** A user's own shell turn: its command and what it printed. */
      readonly type: "shell"
      readonly input: string
      readonly output: string
      readonly index: { input: SessionSearchText; output: SessionSearchText }
    }
)

/**
 * Runs for the texts about to enter the session search index: those of a finished message, a new title, and, when the
 * index is built, every stored one, many at a time. What the hook leaves here is all a search can match, rank, count,
 * quote or page by. The hook answers by changing the parts and returns nothing. One that fails, returns a value or takes
 * over five seconds is asked about each part alone, and the parts it fails on stay out, as does a part it leaves in a
 * wrong shape or in a class it was not registered with; the host logs the first such failure.
 *
 * A class says who may find a text. A search that names classes ({@link SessionSearchNarrowing}) runs as if the index held
 * only the text of those classes: text in another class, or in none, changes nothing in its answer. A search that names
 * none finds every text that is not withheld.
 *
 * The index holds every session of the database, so a hook decides for all of them, whichever location registered it.
 * The host remembers which plugin decided and the `version` and `classes` its hook was registered with ({@link
 * SessionSearchOptions}). While a remembered plugin is missing, new text stays out; its own start without the hook ends
 * that. Experimental.
 */
export interface SessionSearchIndexing {
  readonly parts: ReadonlyArray<SessionSearchPart>
}

/** The third argument of `hook("experimental.search.index", ...)`. Another value of either builds the index again. */
export interface SessionSearchOptions {
  /** Change it whenever the same text could be decided otherwise, its class included. */
  readonly version?: string
  /** Every class the hook may give a text. Each is a full-text table of its own, so keep them few. */
  readonly classes?: ReadonlyArray<string>
}

/**
 * What a plugin adds to the input of the host's session search tool when it calls that tool's `execute` itself, or wraps
 * it. It is not in the tool's schema, so a model that sends it has it dropped.
 */
export interface SessionSearchNarrowing {
  /** The classes the caller may read. Leave it out for all text; [] finds nothing. */
  readonly classes?: ReadonlyArray<string>
  /**
   * Classes that count only in some sessions, beside `classes`, which must be there too: those in `sessions`, and each in
   * `under` with every session below it when the search runs. Text of such a class in any other session changes nothing
   * in the answer. All entries together name at most 1,000 IDs; a search that names more fails.
   */
  readonly extra?: ReadonlyArray<{
    readonly sessions?: ReadonlyArray<string>
    readonly under?: ReadonlyArray<string>
    readonly classes: ReadonlyArray<string>
  }>
  /** Only this session and every one below it. No text of another session changes anything in the answer. */
  readonly under?: string
  /** The `among` of the first page, given back with its `next` as `offset`. */
  readonly among?: number
}

/** What that `execute` adds to a page with a `next` when the search names `extra` or `under`. A model does not see it. */
export interface SessionSearchPaging {
  /**
   * How many of the oldest rows the first page ran over. Given back, later pages run over the same ones, so a session or
   * message added meanwhile neither repeats nor hides a result.
   */
  readonly among?: number
}

/**
 * What that `execute` adds to its answer once any hook decides what the index holds, and never otherwise: a host without
 * the hook, or without a plugin that registered it, answers without `decided`. A model does not see it.
 */
export interface SessionSearchDecided {
  readonly decided?: {
    /** The rule the index was last built by, or is being built by: each deciding plugin's ID and its hook's version. */
    readonly rules: Readonly<Record<string, string>>
    /** Whether that is not finished, or a newer rule has yet to replace it. The answer is `partial` meanwhile. */
    readonly pending: boolean
  }
}
