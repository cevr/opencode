// Low verbosity with a plugin's notice rule (the layout's `transcript.activityItem`): each stretch of work between two
// drawn rows that are not work is ONE activity row. Every call, thought and named notice of the stretch counts in it,
// across steps, a step's footer and the end of a turn; the footer draws once, after the row. The shapes are the owner's
// three recordings, at 40 and 120 columns. Drawing only: every notice stays a message the model reads.
import { expect, test } from "bun:test"
import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { summarizeActivity } from "../../../src/routes/session/activity-summary"
import { hasMessage, type ActivityItem, type SessionRow } from "../../../src/routes/session/grouping/session"
import { reduceSessionRows } from "../../../src/routes/session/rows"

type Part = SessionMessageAssistant["content"][number]
const thought = (text: string, live = false): Part => ({
  type: "reasoning",
  text,
  time: live ? { created: 0 } : { created: 0, completed: 1 },
})
const call = (id: string, name = "shell"): Part => ({
  type: "tool",
  id,
  name,
  time: { created: 0, completed: 1 },
  state: { status: "completed", input: {}, content: [{ type: "text", text: id }], metadata: {} },
})
const text = (value: string): Part => ({ type: "text", text: value })
// A step that called tools goes on; one that stopped ends its turn and draws a footer.
const step = (id: string, content: Part[], finish: "tool-calls" | "stop" = "tool-calls"): SessionMessageAssistant => ({
  id,
  type: "assistant",
  agent: "build",
  model: { providerID: "fixture", id: "fixture" },
  time: { created: 0, completed: 2 },
  finish,
  content,
})
const user = (id: string, value: string): SessionMessageInfo => ({
  type: "user",
  id,
  text: value,
  time: { created: 0 },
})
const idle = (id: string): SessionMessageInfo => ({ type: "idle", id, outcome: "succeeded", time: { created: 0 } })
const notice = (id: string, source: string, description: string, state?: string): SessionMessageInfo => ({
  type: "synthetic",
  id,
  text: `<notice>${description}</notice>`,
  description,
  metadata: { source, ...(state ? { state } : {}) },
  time: { created: 1 },
})
const handles = (id: string) => notice(id, "handles", "1 handle settled")

// A plugin's rule, as Prime's (mods/prime/notices.ts `activityWords`): each program notice by its kind.
const rule: ActivityItem = (message) => {
  if (message.type !== "synthetic") return
  const source = message.metadata?.source
  if (source === "handles") return { one: "handle", other: "handles" }
  if (source === "monitor") return { one: "monitor", other: "monitors" }
  if (source === "shell")
    return message.metadata?.state === "error"
      ? { one: "shell failed", other: "shells failed", tone: "error" }
      : { one: "shell finished", other: "shells finished" }
  return { one: "notice", other: "notices" }
}

const shape = (rows: readonly SessionRow[]) =>
  rows.map((row) =>
    row.type === "group"
      ? `group ${row.kind} ${row.size}`
      : row.type === "message"
        ? `message ${row.messageID}`
        : row.type,
  )

// The label's room at 40 and 120 columns: the content width less the row's gutter and icon.
const WIDTHS = { 40: 36, 120: 116 } as const

function labels(messages: SessionMessageInfo[]) {
  const rows = reduceSessionRows(messages, new Set(), false, "low", rule)
  const message = (id: string) => messages.find((item) => item.id === id)
  const label = (width: number) =>
    rows.flatMap((row) =>
      row.type === "group" && row.kind === "activity"
        ? [summarizeActivity(row, message, [], false, rule, width).label]
        : [],
    )
  return { rows, at40: label(WIDTHS[40]), at120: label(WIDTHS[120]) }
}

test("recording 1: settled handles before, between and after a step all count in one line", () => {
  const messages = [
    user("u", "Resume work"),
    handles("h1"),
    handles("h2"),
    step("a", [thought("Look."), call("c1")]),
    ...Array.from({ length: 11 }, (_, index) => handles(`h${index + 3}`)),
    step("b", [thought("Next.", true)]),
  ]
  const { rows, at40, at120 } = labels(messages)
  // Was: two notice rows, "+ 1 command, 1 thought", eleven notice rows, "∴ 1 thought".
  expect(shape(rows)).toEqual(["message u", "group activity 16"])
  expect(at120).toEqual(["1 command, 2 thoughts, 13 handles"])
  expect(at40).toEqual(["1 command, 2 thoughts, 13 handles"])
  // Every notice is still in the transcript, inside the row.
  messages.filter((item) => item.type === "synthetic").forEach((item) => expect(hasMessage(rows, item.id)).toBe(true))
})

test("recording 2: a shell's stop notice after the turn ended joins the line above, across the turn's footer", () => {
  const messages = [
    user("steer", "I'd like to get that deployed"),
    step("a", [thought("Run it."), call("c1")], "stop"),
    idle("i"),
    notice("s", "shell", "Shell finished · sh /tmp/turn-a.sh"),
  ]
  const { rows, at40, at120 } = labels(messages)
  // Was: "+ 1 command, 1 thought", the footer, then the shell's own row with its output.
  // The footer draws once, after the line: no time row between the line and nothing, no orphan blank.
  expect(shape(rows)).toEqual(["message steer", "group activity 3", "assistant-footer"])
  expect(at120).toEqual(["1 command, 1 thought, 1 shell finished"])
  // Narrow: the notices are counted as one before any call count gives way.
  expect(at40).toEqual(["1 command, 1 thought, 1 notice"])
  // The notice woke a turn that is working: its calls join the same line, and the earlier turn's end draws no time.
  const woke = [...messages, step("b", [call("c2")])]
  expect(shape(reduceSessionRows(woke, new Set(), false, "low", rule))).toEqual(["message steer", "group activity 4"])
})

test("recording 3: one long turn's steps, thoughts and notices are one line, its live thought counted in it", () => {
  const messages = [
    user("u", "Go"),
    notice("n1", "handles", "1 handle settled"),
    step("a", [thought("First."), call("c1")]),
    notice("m1", "monitor", "monitor w1 changed"),
    step("b", [thought("Second."), call("c2"), call("c3"), call("t1", "lookup"), thought("Third."), call("c4")]),
    step("b2", [call("t2", "lookup")]),
    step("c", [thought("Fourth, still writing.", true)]),
    notice("n2", "goal", "goal updated"),
    notice("n3", "mail", "mail from worker"),
  ]
  const { rows, at40, at120 } = labels(messages)
  // Was: "◈ 1 notice", "+ 1 command, 1 thought", "◈ 1 monitor", "+ 3 commands, 2 thoughts, 2 tools",
  // "∴ 1 thought" (live), "◈ 2 notices".
  expect(shape(rows)).toEqual(["message u", "group activity 14"])
  expect(at120).toEqual(["4 commands, 4 thoughts, 2 tools, 2 notices, 1 handle, 1 monitor"])
  // Narrow: the notices are counted as one ("4 notices"), then the smallest call counts give way to "…".
  expect(at40).toEqual(["4 commands, 4 thoughts, …, 4 notices"])
  for (const label of at40) expect(label.length).toBeLessThanOrEqual(WIDTHS[40])
})

test('a failure keeps its count when the line narrows: the other notices fold to "N notices" first', () => {
  const messages = [
    user("u", "Go"),
    step("a", [thought("One."), call("c1"), call("c2"), call("r1", "read"), call("e1", "edit")]),
    handles("h1"),
    notice("m1", "monitor", "monitor w1 changed"),
    notice("s", "shell", "Shell failed · bun test", "error"),
  ]
  const { at40, at120 } = labels(messages)
  expect(at120).toEqual(["2 commands, 1 edit, 1 thought, 1 read, 1 handle, 1 monitor, 1 shell failed"])
  // At its narrowest the failure and the counted notices stay, the calls all given way to "…".
  expect(at40).toEqual(["…, 2 notices, 1 shell failed"])
  for (const label of at40) expect(label.length).toBeLessThanOrEqual(WIDTHS[40])
})

test("drawn content that is not work ends a stretch; a stretch with no work keeps its notices' own rows", () => {
  // A notice before the stretch's first call joins once the call arrives.
  expect(
    shape(reduceSessionRows([user("u", "Go"), handles("h1"), step("a", [call("c1")])], new Set(), false, "low", rule)),
  ).toEqual(["message u", "group activity 2"])
  // Answer text ends the stretch: the notice under it has no work in its stretch and keeps its row.
  expect(
    shape(
      reduceSessionRows(
        [user("u", "Go"), step("a", [call("c1"), text("Done.")], "stop"), handles("h1")],
        new Set(),
        false,
        "low",
        rule,
      ),
    ),
  ).toEqual(["message u", "group activity 1", "part", "assistant-footer", "message h1"])
  // A prompt ends the stretch too: the calls on each side are a line each.
  expect(
    shape(
      reduceSessionRows(
        [user("u", "Go"), step("a", [call("c1")]), handles("h1"), user("v", "Also"), step("b", [call("c2")])],
        new Set(),
        false,
        "low",
        rule,
      ),
    ),
  ).toEqual(["message u", "group activity 2", "message v", "group activity 1"])
  // A step that failed draws its footer and ends the stretch.
  const failed: SessionMessageAssistant = {
    ...step("a", [call("c1")], "stop"),
    error: { type: "unknown", message: "boom" },
  }
  expect(shape(reduceSessionRows([user("u", "Go"), failed, handles("h1")], new Set(), false, "low", rule))).toEqual([
    "message u",
    "group activity 1",
    "assistant-footer",
    "message h1",
  ])
})

test("medium, and low without a plugin's rule, draw as before", () => {
  const messages = [user("u", "Go"), step("a", [call("c1")], "stop"), idle("i"), handles("h1"), step("b", [call("c2")])]
  expect(shape(reduceSessionRows(messages, new Set(), false, "low"))).toEqual([
    "message u",
    "group activity 1",
    "assistant-footer",
    "message h1",
    "group activity 1",
  ])
  expect(shape(reduceSessionRows(messages, new Set(), false, "medium", rule))).toEqual([
    "message u",
    "part",
    "assistant-footer",
    "message h1",
    "part",
  ])
})

// Round 3 of the fold built every notice as a message already admitted to the transcript. A notice that comes while a
// step runs is not: it waits in the session's inbox (an input) until the next step takes it, and the reducer drew it
// as its own row under the line until then, for as long as the thought or call took. The table: a notice at every
// moment of a step's life, still waiting while the step is open and taken once it has ended, then each of them
// both ways.
const running = (id: string): Part => ({
  type: "tool",
  id,
  name: "shell",
  time: { created: 0 },
  state: { status: "running", input: {}, metadata: {} },
})
const open = (id: string, content: Part[]): SessionMessageAssistant => ({
  id,
  type: "assistant",
  agent: "build",
  model: { providerID: "fixture", id: "fixture" },
  time: { created: 0 },
  content,
})
const MOMENTS: ReadonlyArray<readonly [string, SessionMessageInfo[], boolean]> = [
  ["before thought start", [open("b", [])], true],
  ["after thought start (before thought end)", [open("b", [thought("Next.", true)])], true],
  ["after thought end (before call start)", [open("b", [thought("Next.")])], true],
  ["after call start (before call end)", [open("b", [thought("Next."), running("c2")])], true],
  ["after call end (before step end)", [open("b", [thought("Next."), call("c2")])], true],
  ["after step end (before the next step)", [step("b", [thought("Next."), call("c2")])], false],
  ["after turn end", [step("b", [thought("Next."), call("c2")], "stop"), idle("i")], false],
]
const before = [user("u", "Go"), step("a", [thought("Look."), call("c1")])]

test("a running call names the line until something finishes, then goes uncounted; a live thought counts", () => {
  expect(labels([user("u", "Go"), open("b", [running("c1")])]).at120).toEqual(["Running command…"])
  expect(labels([user("u", "Go"), open("b", [thought("Next.", true)])]).at120).toEqual(["1 thought"])
  expect(labels([...before, open("b", [running("c2")])]).at120).toEqual(["1 command, 1 thought"])
})

for (const [moment, now, stepOpen] of MOMENTS)
  for (const waiting of stepOpen ? [true, false] : [false, true])
    test(`a notice ${moment}, ${waiting ? "still in the inbox" : "taken"}, joins the line at once`, () => {
      const shell = notice("s", "shell", "Shell finished · sh pair.sh")
      const messages = [...before, ...now, shell]
      const rows = reduceSessionRows(messages, new Set(waiting ? ["s"] : []), false, "low", rule)
      // No row of its own: the notice is in the stretch's one line, counted there.
      expect(
        shape(rows)
          .filter((row) => row !== "assistant-footer")
          .map((row) => row.replace(/ \d+$/, "")),
      ).toEqual(["message u", "group activity"])
      expect(rows.some((row) => row.type === "message" && row.messageID === "s")).toBe(false)
      const message = (id: string) => messages.find((item) => item.id === id)
      const group = rows.find((row) => row.type === "group" && row.kind === "activity")
      expect(group && hasMessage([group], "s")).toBe(true)
      expect(
        group?.type === "group" && summarizeActivity(group, message, [], false, rule, WIDTHS[120]).label,
      ).toEndWith("1 shell finished")
    })
