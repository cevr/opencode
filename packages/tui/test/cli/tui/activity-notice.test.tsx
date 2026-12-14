// A notice a plugin's layout names (`transcript.activityItem`) joins the low-verbosity activity row of its stretch of
// work: one more item of its count, and one of its rows when opened, at every fold. Without the rule every notice keeps
// its row.
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createSignal, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { ConfigProvider } from "../../../src/config"
import { ThemeProvider } from "../../../src/context/theme"
import { summarizeActivity } from "../../../src/routes/session/activity-summary"
import { SessionGroupView } from "../../../src/routes/session/group-view"
import { createTimelineAnchors } from "../../../src/routes/session/anchors"
import { context } from "../../../src/routes/session/render-context"
import {
  groupOpen,
  hasMessage,
  type ActivityFold,
  type ActivityItem,
  type SessionEntry,
  type SessionGroup,
  type SessionRow,
} from "../../../src/routes/session/grouping/session"
import { reduceSessionRows } from "../../../src/routes/session/rows"
import { emptyThemeSource } from "../../fixture/fixture"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

type Part = SessionMessageAssistant["content"][number]
const thought = (text: string): Part => ({ type: "reasoning", text, time: { created: 0, completed: 1 } })
const text = (value: string): Part => ({ type: "text", text: value })
const call = (id: string): Part => ({
  type: "tool",
  id,
  name: "shell",
  time: { created: 0, completed: 1 },
  state: { status: "completed", input: {}, content: [{ type: "text", text: id }], metadata: {} },
})
const step = (id: string, content: Part[]): SessionMessageAssistant => ({
  id,
  type: "assistant",
  agent: "build",
  model: { providerID: "fixture", id: "fixture" },
  time: { created: 0, completed: 2 },
  content,
})
const shellEnd = (id: string, command: string, state = "completed"): SessionMessageInfo => ({
  type: "synthetic",
  id,
  text: `<shell>${command}</shell>`,
  description: command,
  metadata: { source: "shell", state },
  time: { created: 1 },
})

// A plugin's rule, as a layout sets it: a background shell's end joins as "shell finished" or "shell failed".
const shells: ActivityItem = (message) => {
  if (message.type !== "synthetic" || message.metadata?.source !== "shell") return
  return message.metadata.state === "error"
    ? { one: "shell failed", other: "shells failed" }
    : { one: "shell finished", other: "shells finished" }
}

const shape = (rows: readonly SessionRow[]) =>
  rows.map((row) =>
    row.type === "group"
      ? `group ${row.kind} ${row.size}`
      : row.type === "message"
        ? `message ${row.messageID}`
        : row.type,
  )

test("a named notice joins the activity row above it; without the rule, above no row, or under text it keeps its own", () => {
  const calls = step("a", [call("one"), call("two"), call("three")])
  const turn = [calls, shellEnd("s", "bun run build")]
  expect(shape(reduceSessionRows(turn, new Set(), false, "low", shells))).toEqual(["group activity 4"])
  // No rule: the fork draws the notice as upstream does, a row of its own after the group.
  expect(shape(reduceSessionRows(turn, new Set(), false, "low"))).toEqual(["group activity 3", "message s"])
  // Medium and high draw no activity row, so there is none to join.
  expect(shape(reduceSessionRows(turn, new Set(), false, "medium", shells))).toEqual([
    "part",
    "part",
    "part",
    "message s",
  ])
  // A notice before the stretch's first call joins once the call arrives; a notice under answer text keeps its row.
  expect(shape(reduceSessionRows([shellEnd("s", "x"), calls], new Set(), false, "low", shells))).toEqual([
    "group activity 4",
  ])
  expect(
    shape(
      reduceSessionRows([step("a", [call("one"), text("Done.")]), shellEnd("s", "x")], new Set(), false, "low", shells),
    ),
  ).toEqual(["group activity 1", "part", "message s"])
  // Notices in a row all join, and the next step's calls go on in the same row.
  const joined = reduceSessionRows(
    [calls, shellEnd("s", "x"), shellEnd("t", "y", "error"), step("b", [call("four")])],
    new Set(),
    false,
    "low",
    shells,
  )
  expect(shape(joined)).toEqual(["group activity 6"])
  // A joined notice is found inside its group, so a live append adds no second row for it.
  expect(hasMessage(joined, "t")).toBe(true)
  expect(hasMessage(joined, "missing")).toBe(false)
})

test("the joined notice counts in the activity row and draws among its rows, at every fold", async () => {
  const calls = step("a", [thought("Build, then test."), call("one"), call("two"), call("three")])
  const notices = [shellEnd("s", "bun run build"), shellEnd("t", "bun run lint", "error")]
  const messages: SessionMessageInfo[] = [calls, ...notices]
  const group = reduceSessionRows(messages, new Set(), false, "low", shells).find((row) => row.type === "group")
  if (group?.kind !== "activity") throw new Error("Missing activity group")
  const [fold, setFold] = createSignal<ActivityFold>("collapsed")
  const [stored, setStored] = createStore<Record<string, boolean>>({})
  const app = await mount({
    row: group,
    expanded: (id) => groupOpen(stored[id], "activity", "low", fold()),
    setExpanded: (id, value) => setStored(id, value),
    message: (id) => messages.find((message) => message.id === id),
    activityFold: fold,
    activityItem: shells,
    entry: (entry) => {
      if (entry.type === "message") {
        const notice = messages.find((message) => message.id === entry.messageID)
        return (
          <text>{`● Shell ${notice?.type === "synthetic" && notice.metadata?.state === "error" ? "failed" : "finished"} · ${notice?.type === "synthetic" ? notice.description : ""}`}</text>
        )
      }
      const ref = entry.type === "part" ? entry.ref.partID : ""
      return <text>{ref.startsWith("reasoning") ? "∴ Build, then test." : `call ${ref}`}</text>
    },
  })
  const shown = () =>
    app
      .captureCharFrame()
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
  try {
    app.renderer.start()
    await app.renderOnce()
    // Collapsed: the shells are counted in the row's own grammar, and draw no row of their own.
    expect(shown()).toEqual(["+ 3 commands, 1 thought, 1 shell finished, 1 shell failed"])
    // Thoughts: the calls after the thought and the shells that joined them are one summary.
    setFold("thoughts")
    await app.renderOnce()
    expect(shown()).toEqual(["∴ Build, then test.", "+ 3 commands, 1 shell finished, 1 shell failed"])
    // Open: the shells draw as the row's last rows.
    setFold("open")
    await app.renderOnce()
    expect(shown()).toEqual([
      "− 3 commands, 1 thought, 1 shell finished, 1 shell failed",
      "∴ Build, then test.",
      "call one",
      "call two",
      "call three",
      "● Shell finished · bun run build",
      "● Shell failed · bun run lint",
    ])
  } finally {
    app.renderer.destroy()
  }
})

test("several joined notices with the same words count as one item", () => {
  const ends = [shellEnd("s", "x"), shellEnd("t", "y"), shellEnd("u", "z", "error")]
  const group = reduceSessionRows([step("a", [call("one")]), ...ends], new Set(), false, "low", shells)[0]
  if (group?.type !== "group") throw new Error("Missing activity group")
  const message = (id: string) => [step("a", [call("one")]), ...ends].find((item) => item.id === id)
  expect(summarizeActivity(group, message, [], true, shells).label).toBe("1 command, 2 shells finished, 1 shell failed")
  // Without the rule the same group counts only its calls.
  expect(summarizeActivity(group, message, [], true).label).toBe("1 command")
})

function mount(input: {
  row: SessionGroup
  expanded: (id: string) => boolean
  setExpanded: (id: string, value: boolean) => void
  message: (id: string) => SessionMessageInfo | undefined
  entry: (entry: SessionEntry) => JSX.Element
  activityFold: () => ActivityFold
  activityItem: ActivityItem
}) {
  const config = createTuiResolvedConfig({ animations: false })
  return testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={config}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <context.Provider
              value={{
                width: 72,
                terminal: { width: 72, height: 24 },
                sessionID: "fixture",
                anchors: createTimelineAnchors(),
                groupExpanded: input.expanded,
                setGroupExpanded: input.setExpanded,
                thinkingMode: () => "show",
                activityFold: input.activityFold,
                activityItem: input.activityItem,
                markdownMode: () => "rendered",
                groupExploration: () => true,
                legacyTurns: () => false,
                diffWrapMode: () => "word",
                models: () => [],
                messageIndex: () => undefined,
                config,
                mutatePending: async () => true,
                pendingDelivery: () => undefined,
                find: { pattern: () => undefined, current: () => undefined, counted: () => {}, located: () => {} },
              }}
            >
              <SessionGroupView row={input.row} message={input.message} images={() => null} entry={input.entry} />
            </context.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 72, height: 24 },
  )
}
