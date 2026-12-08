export * as ShellInflight from "./inflight.js"

// Fork feature (shell-lost-at-restart): a foreground shell call is the one kind of shell work a restart could leave
// with no record. A background command has its job row, which the restart sweep recovers; a foreground one exists only
// in its call, and when that call is not a shell part of its own (a kernel cell's `tools.shell`) nothing at the next
// boot finds it again: a command the handoff kept running was never watched, and one the restart ended was never told.
// So each such call keeps a durable mark from its command's start until the call settles; the restart sweep takes a
// mark the previous server left (its call cut by the restart) and either watches the command again or tells its
// session it ended with the restart.

import { Effect, Schema } from "effect"
import { KV } from "../kv.js"

const PREFIX = "shell.inflight:"

/** What the next server needs to take a cut call's command back, or to tell its session it is gone. */
export const Mark = Schema.Struct({
  sessionID: Schema.String,
  /** The assistant message of the call: a mark is the cut call's only while that message is the session's newest. */
  messageID: Schema.String,
  command: Schema.String,
  /** The command's output file, which outlives its process. */
  file: Schema.String,
  startedAt: Schema.Number,
})
export type Mark = typeof Mark.Type

const decode = Schema.decodeUnknownOption(Mark)

/** Marks the foreground call's command `shellID` as in flight. */
export const mark = (kv: KV.Interface, shellID: string, value: Mark) => kv.set(PREFIX + shellID, value)

/** The call settled (ended, cancelled or moved to the background): its command is no longer only in the call. */
export const clear = (kv: KV.Interface, shellID: string) => kv.remove(PREFIX + shellID)

/** Every mark a previous server left, by its command's ID; a mark that does not decode reads as none. */
export const left = Effect.fnUntraced(function* (kv: KV.Interface) {
  return (yield* KV.scanAll(kv, PREFIX)).map((entry) => ({
    shellID: entry.key.slice(PREFIX.length),
    mark: decode(entry.value),
  }))
})
