export * as ProcessGroup from "./process-group.js"

// Fork feature (cancelled only when gone): whether a command this server does not run is over. The shell a command
// starts in leads a process group of its own, which outlives the server and the process daemon when either is killed
// outright, so losing sight of a command says nothing of its end. Its group does.

import { execFile } from "node:child_process"
import os from "node:os"
import { Effect, Schema } from "effect"

/** The local process a command was started as, which leads its process group. Never one of another machine. */
export const Leader = Schema.Struct({ pid: Schema.Number, startedAt: Schema.Number })
export type Leader = typeof Leader.Type

/** `unknown`: no process was recorded, or nothing tells it from another that has its ID now. */
export type State = "gone" | "running" | "unknown"

/** How far a process's start, read in whole seconds against today's clock, may lie from the recorded one. */
const SAME_START = 60_000

type Member = { readonly pid: number; readonly startedAt: number }

const exists = (pid: number) => {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0)
    return true
  } catch (error) {
    // Refused: it is there.
    return error instanceof Error && "code" in error && error.code === "EPERM"
  }
}

/** `[[days-]hours:]minutes:seconds` in milliseconds. */
const elapsed = (text: string) => {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text)
  if (!match) return undefined
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0))
  return (((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds!) * 1_000
}

/** The group's processes that have not ended (a zombie has); undefined when they cannot be listed. */
const members = (group: number) =>
  Effect.callback<ReadonlyArray<Member> | undefined>((resume) => {
    const child = execFile(
      "ps",
      ["-A", "-o", "pid=,pgid=,stat=,etime="],
      { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return resume(Effect.succeed(undefined))
        const now = Date.now()
        const found: Member[] = []
        for (const line of stdout.split("\n")) {
          const [pid, pgid, stat, etime] = line.trim().split(/\s+/)
          if (Number(pgid) !== group || stat === undefined || stat.startsWith("Z")) continue
          const age = elapsed(etime ?? "")
          if (age === undefined) return resume(Effect.succeed(undefined))
          found.push({ pid: Number(pid), startedAt: now - age })
        }
        resume(Effect.succeed(found))
      },
    )
    return Effect.sync(() => void child.kill())
  })

/** What is known of the process group of a command started as `leader`. */
export const state = Effect.fnUntraced(function* (leader: Leader | undefined) {
  if (!leader || !Number.isSafeInteger(leader.pid) || leader.pid <= 1) return "unknown" satisfies State as State
  if (!exists(leader.pid)) return "gone"
  // Started before this boot of the machine: the ID is another's by now.
  if (Date.now() - os.uptime() * 1_000 > leader.startedAt + SAME_START) return "gone"
  if (process.platform === "win32") return "unknown"
  const group = yield* members(leader.pid)
  if (!group) return "unknown"
  if (group.length === 0) return "gone"
  // An ID is not given out again while its group lives, so a leader that started at another time leads another group.
  const first = group.find((member) => member.pid === leader.pid)
  return first && Math.abs(first.startedAt - leader.startedAt) > SAME_START ? "gone" : "running"
})
