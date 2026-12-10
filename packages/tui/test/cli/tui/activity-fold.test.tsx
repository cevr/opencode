// The low-verbosity activity row at each fold a plugin's layout sets (`transcript.fold`): one summary, then each
// thought in place between summaries of the calls, then every row; a row the reader opened or closed keeps that.
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createSignal, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { ConfigProvider } from "../../../src/config"
import { ThemeProvider } from "../../../src/context/theme"
import { SessionGroupView } from "../../../src/routes/session/group-view"
import { createTimelineAnchors } from "../../../src/routes/session/anchors"
import { context } from "../../../src/routes/session/render-context"
import {
  groupOpen,
  type ActivityFold,
  type SessionEntry,
  type SessionGroup,
} from "../../../src/routes/session/grouping/session"
import { reduceSessionRows } from "../../../src/routes/session/rows"
import { emptyThemeSource } from "../../fixture/fixture"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

test("the activity fold: one summary, then each thought in place between summaries of the calls, then every row", async () => {
  type Part = SessionMessageAssistant["content"][number]
  const thought = (text: string): Part => ({ type: "reasoning", text, time: { created: 0, completed: 1 } })
  const call = (id: string, name: string): Part => ({
    type: "tool",
    id,
    name,
    time: { created: 0, completed: 1 },
    state: { status: "completed", input: {}, content: [{ type: "text", text: id }], metadata: {} },
  })
  const message: SessionMessageAssistant = {
    id: "a",
    type: "assistant",
    agent: "build",
    model: { providerID: "fixture", id: "fixture" },
    time: { created: 0, completed: 2 },
    content: [
      thought("Look at the config first."),
      call("plan", "todowrite"),
      thought("Now run the suite."),
      call("test", "shell"),
      call("note", "todowrite"),
    ],
  }
  const group = reduceSessionRows([message], new Set(), false, "low").find((row) => row.type === "group")
  if (group?.kind !== "activity") throw new Error("Missing activity group")
  const [fold, setFold] = createSignal<ActivityFold>("collapsed")
  const [stored, setStored] = createStore<Record<string, boolean>>({})
  const app = await mount({
    row: group,
    expanded: (id) => groupOpen(stored[id], "activity", "low", fold()),
    setExpanded: (id, value) => setStored(id, value),
    message: () => message,
    activityFold: fold,
    entry: (entry) => {
      const ref = entry.type === "part" ? entry.ref.partID : ""
      const part = message.content.find(
        (item, index) => (item.type === "tool" ? item.id : `reasoning:${index === 0 ? 0 : 1}`) === ref,
      )
      return <text>{part?.type === "reasoning" ? `∴ ${part.text}` : `call ${ref}`}</text>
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
    // Collapsed, the default: one summary, counting the thoughts as before.
    expect(shown()).toEqual(["+ 1 command, 2 thoughts, 2 tools"])
    // Thoughts: each thought in place, the calls between two thoughts one summary that counts no thought.
    setFold("thoughts")
    await app.renderOnce()
    expect(shown()).toEqual(["∴ Look at the config first.", "+ 1 tool", "∴ Now run the suite.", "+ 1 command, 1 tool"])
    // Open: every row.
    setFold("open")
    await app.renderOnce()
    expect(shown()).toEqual([
      "− 1 command, 2 thoughts, 2 tools",
      "∴ Look at the config first.",
      "call plan",
      "∴ Now run the suite.",
      "call test",
      "call note",
    ])
  } finally {
    app.renderer.destroy()
  }
})

test("a group the reader opened or closed keeps that at every fold; one never touched follows the fold", () => {
  for (const fold of ["collapsed", "thoughts", "open"] as const) {
    expect(groupOpen(true, "activity", "low", fold)).toBe(true)
    expect(groupOpen(false, "activity", "low", fold)).toBe(false)
  }
  expect(groupOpen(undefined, "activity", "low", "collapsed")).toBe(false)
  expect(groupOpen(undefined, "activity", "low", "thoughts")).toBe(false)
  expect(groupOpen(undefined, "activity", "low", "open")).toBe(true)
  // The fold leaves the other kinds as they were: high still opens exploration and instructions alone.
  expect(groupOpen(undefined, "exploration", "high", "collapsed")).toBe(true)
  expect(groupOpen(undefined, "reasoning", "high", "open")).toBe(false)
})

function mount(input: {
  row: SessionGroup
  expanded: (id: string) => boolean
  setExpanded: (id: string, value: boolean) => void
  message: (id: string) => SessionMessageInfo | undefined
  entry: (entry: SessionEntry) => JSX.Element
  activityFold: () => ActivityFold
}) {
  const config = createTuiResolvedConfig({ animations: false })
  return testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={config}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <context.Provider
              value={{
                width: 40,
                terminal: { width: 40, height: 24 },
                sessionID: "fixture",
                anchors: createTimelineAnchors(),
                groupExpanded: input.expanded,
                setGroupExpanded: input.setExpanded,
                thinkingMode: () => "show",
                activityFold: input.activityFold,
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
    { width: 40, height: 24 },
  )
}
