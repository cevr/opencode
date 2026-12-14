import { expect, test } from "bun:test"
import type { SessionOutlineEntry } from "@opencode/client"
import type { Shell } from "@opencode/schema/shell"
import { ShellResult } from "@opencode/core/shell/result"
import { SessionOutline } from "@opencode/core/session/outline"
import {
  clock,
  completion,
  type Turn,
  filter,
  holding,
  rowMessage,
  rows,
  turns,
  work,
} from "../src/routes/session/transcript-map"

const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute).getTime()
const entry = (id: string, type: SessionOutlineEntry["type"], time: number, rest: Partial<SessionOutlineEntry> = {}) =>
  ({ id, type, time, ...rest }) as SessionOutlineEntry

const outline: SessionOutlineEntry[] = [
  entry("msg_01", "user", at(16, 23, 50), { summary: "Ship the release tonight" }),
  entry("msg_02", "assistant", at(16, 23, 51), { summary: "Reading the release notes first.", tools: 3, thoughts: 1 }),
  entry("msg_03", "assistant", at(16, 23, 52), {
    completed: at(16, 23, 54),
    summary: "Shipped it.",
    tools: 1,
    thoughts: 1,
  }),
  entry("msg_04", "idle", at(16, 23, 55)),
  entry("msg_05", "synthetic", at(17, 3, 12), {
    summary: "Implementor finished · implementor fix-a r1",
    source: "subagent",
  }),
  // Model-facing only: the transcript hides it, so the map does too.
  entry("msg_06", "synthetic", at(17, 3, 12)),
  entry("msg_07", "assistant", at(17, 3, 13), { tools: 2 }),
  entry("msg_08", "idle", at(17, 3, 14)),
  entry("msg_09", "synthetic", at(17, 4, 0), { summary: "monitor w1 matched · CI green", source: "wake" }),
  entry("msg_10", "synthetic", at(17, 5, 0), { summary: "from Ergo root · done", source: "mail" }),
  entry("msg_11", "synthetic", at(17, 6, 0), { summary: "Queue check: 2 stale of 5 open" }),
  entry("msg_12", "model-switched", at(17, 6, 1)),
]

test("a session's outline reads as one collapsed line per turn", () => {
  const list = turns(outline)
  expect(list.map((turn) => [turn.id, turn.who, turn.gist, work(turn)])).toEqual([
    ["msg_01", "you", "Ship the release tonight", ""],
    // An agent run is one turn from its first step, named by its final text, its work counted across its steps.
    ["msg_02", "agent", "Shipped it.", "2 thoughts, 4 tools"],
    // The transcript's stretch rule (grouping/stretch.ts): a worker's notice before the calls it woke, the calls, and
    // the notices past that turn's end are one line, as the transcript's activity line counts them; a run without text
    // is its work alone, and its notices are counted by who sent them.
    ["msg_05", "agent", "", "2 tools, 1 implementor finished, 1 monitor, 1 message, 1 queue"],
  ])
  expect(list.at(-1)!.notices).toEqual([
    "Implementor finished · implementor fix-a r1",
    "monitor w1 matched · CI green",
    "from Ergo root · done",
    "Queue check: 2 stale of 5 open",
  ])
  // The line reads as when its last notice came.
  expect(list.at(-1)!.time).toBe(at(17, 6, 0))
  // An agent run reads as when it ended, as the transcript's time under it does.
  expect(list[1]!.time).toBe(at(16, 23, 54))
  expect(work({ thoughts: 1, tools: 1 })).toBe("1 thought, 1 tool")
})

test("a turn's time reads as the transcript writes it", () => {
  expect(clock(at(17, 12, 2))).toMatch(/^12:02 PM [A-Z][A-Za-z+\-:\d]*$/)
  expect(clock(at(17, 9, 5))).toMatch(/^9:05 AM /)
})

test("a day label stands above each day's first turn", () => {
  const labels = rows(turns(outline)).flatMap((row) => (row.type === "day" ? [row.label] : []))
  expect(labels).toEqual(["Mon Nov 16", "Tue Nov 17"])
  expect(rows(turns(outline))[0]).toEqual({ type: "day", label: "Mon Nov 16" })
})

test("the map spaces turns as the transcript does, tighter: a blank line above each prompt and each day", () => {
  const extra: SessionOutlineEntry[] = [
    ...outline,
    entry("msg_13", "user", at(17, 6, 2), { summary: "And the docs?" }),
    entry("msg_14", "assistant", at(17, 6, 3), { summary: "Done." }),
  ]
  const shape = rows(turns(extra)).map((row) => (row.type === "turn" ? row.turn.id : row.type))
  expect(shape).toEqual(["day", "msg_01", "msg_02", "gap", "day", "msg_05", "gap", "msg_13", "msg_14"])
})

test("a worker's stop notice reads as who, how it ended and its task; other notices are not one", () => {
  // A notice in a stretch with no work keeps its own line.
  const list = turns([
    outline[0]!,
    entry("msg_02", "assistant", at(16, 23, 51), { summary: "Done." }),
    ...outline.slice(3, 5),
  ])
  expect(completion(list.find((turn) => turn.id === "msg_05")!)).toEqual({
    actor: "Implementor",
    state: "finished",
    task: "implementor fix-a r1",
  })
  expect(completion({ kind: "notice", source: "shell", gist: "Shell failed · bun test" })).toEqual({
    actor: "Shell",
    state: "failed",
    task: "bun test",
  })
  expect(completion(turns(outline).find((turn) => turn.id === "msg_05")!)).toBeUndefined()
  expect(completion(list.find((turn) => turn.id === "msg_01")!)).toBeUndefined()
})

test("a transcript row names its first message, a folded group by its first entry", () => {
  const part = (messageID: string) => ({ type: "part" as const, ref: { messageID, partID: "p" } })
  expect(rowMessage({ type: "message", messageID: "msg_a" })).toBe("msg_a")
  expect(
    rowMessage({
      type: "group",
      kind: "activity",
      pending: [],
      completed: true,
      size: 2,
      children: [
        { type: "entry", entry: part("msg_b") },
        { type: "entry", entry: part("msg_c") },
      ],
    } as never),
  ).toBe("msg_b")
  expect(rowMessage({ type: "turn-usage", messageIDs: ["msg_d"] })).toBe("msg_d")
})

test("the turn holding a message is found by its place in the session, not by its id", () => {
  // A notice queued at the start arrives last, with the oldest id.
  const late = [...outline, entry("msg_00", "synthetic", at(17, 7, 0), { summary: "Queued long ago" })]
  const list = turns(late)
  const of = (messageID: string) => list[holding(list, late, messageID)]?.id
  expect(of("msg_01")).toBe("msg_01")
  // A run's later step, and the idle marker after it, belong to the run.
  expect(of("msg_03")).toBe("msg_02")
  expect(of("msg_04")).toBe("msg_02")
  // A hidden notice belongs to the turn before it.
  expect(of("msg_06")).toBe("msg_05")
  // A notice of a stretch belongs to its line, the late one too: nothing drawn came between.
  expect(of("msg_10")).toBe("msg_05")
  expect(of("msg_00")).toBe("msg_05")
  expect(holding(list, late, "msg_unknown")).toBe(-1)
})

test("a filter matches text, a time or a day", () => {
  const list = turns(outline)
  expect(filter(list, "release").map((turn) => turn.id)).toEqual(["msg_01"])
  expect(filter(list, "06:").map((turn) => turn.id)).toEqual(["msg_05"])
  expect(filter(list, "6:00 am").map((turn) => turn.id)).toEqual(["msg_05"])
  expect(filter(list, "Nov 16").map((turn) => turn.id)).toEqual(["msg_01", "msg_02"])
  // A notice the line counts is found by its title.
  expect(filter(list, "monitor ci").map((turn) => turn.id)).toEqual(["msg_05"])
  expect(filter(list, "")).toBe(list)
})

test("a shell's real end notice reads failed for an exit that is not 0, finished for 0, cancelled when stopped", () => {
  // The notice as core makes it, then its outline title, then the map's line: no hand-written state.
  const mapped = (status: Shell.Status, exit?: number) => {
    const info = { id: "sh_1", command: "bun test", status, ...(exit === undefined ? {} : { exit }) } as Shell.Info
    const notice = ShellResult.userNotification({ info, capture: { output: "BAD_4", truncated: false } })
    const summary = SessionOutline.summary({
      type: "synthetic",
      text: "bun test",
      source: "shell",
      state: String(notice.metadata.state),
    })
    const [turn] = turns([entry("msg_01", "synthetic", at(17, 3, 12), { summary, source: "shell" })])
    return completion(turn!)?.state
  }
  expect(mapped("exited", 3)).toBe("failed")
  expect(mapped("timeout")).toBe("failed")
  expect(mapped("exited", 0)).toBe("finished")
  expect(mapped("killed")).toBe("cancelled")
})

test("notices that each woke an empty reply are one line, as the transcript's line folds them", () => {
  // The verifier's run: a turn that armed work and ended, then notices, each waking a reply that wrote nothing.
  const armed: SessionOutlineEntry[] = [
    entry("msg_01", "user", at(17, 9, 0), { summary: "Arm it" }),
    entry("msg_02", "assistant", at(17, 9, 1), { summary: "Armed.", tools: 1, thoughts: 1 }),
    entry("msg_03", "idle", at(17, 9, 2)),
    entry("msg_04", "synthetic", at(17, 9, 3), { summary: "1 handle settled", source: "handles" }),
    entry("msg_05", "assistant", at(17, 9, 4)),
    entry("msg_06", "idle", at(17, 9, 5)),
    entry("msg_07", "synthetic", at(17, 9, 6), { summary: "Shell finished · sh a.sh", source: "shell" }),
    entry("msg_08", "assistant", at(17, 9, 7)),
    entry("msg_09", "idle", at(17, 9, 8)),
    entry("msg_10", "synthetic", at(17, 9, 9), { summary: "Shell failed · sh b.sh", source: "shell" }),
    entry("msg_11", "assistant", at(17, 9, 10)),
    entry("msg_12", "idle", at(17, 9, 11)),
  ]
  const line = (list: Turn[]) => list.map((turn) => [turn.id, turn.kind, turn.gist, work(turn)])
  // Was: "1 handle settled", "Shell finished · sh a.sh", "Shell failed · sh b.sh", an empty agent line after each.
  expect(line(turns(armed))).toEqual([
    ["msg_01", "user", "Arm it", ""],
    ["msg_02", "agent", "Armed.", "1 thought, 1 tool"],
    // A failure keeps its words, last.
    ["msg_04", "notice", "1 notice, 1 shell finished, 1 shell failed", ""],
  ])
  expect(turns(armed).at(-1)!.notices).toEqual([
    "1 handle settled",
    "Shell finished · sh a.sh",
    "Shell failed · sh b.sh",
  ])
  // A woken reply that worked puts the notices on its line: the transcript counts them in its activity line.
  const woke = [...armed.slice(0, 7), entry("msg_08", "assistant", at(17, 9, 7), { tools: 2 }), ...armed.slice(8)]
  expect(line(turns(woke))).toEqual([
    ["msg_01", "user", "Arm it", ""],
    ["msg_02", "agent", "Armed.", "1 thought, 1 tool"],
    ["msg_04", "agent", "", "2 tools, 1 notice, 1 shell finished, 1 shell failed"],
  ])
})
