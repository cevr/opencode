import { expect, spyOn, test } from "bun:test"
import { InputRenderable, ScrollBoxRenderable } from "@opentui/core"
import type { SessionMessageInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

const id = "ses_compaction_toggle"
const time = { created: 1, updated: 1 }
const title = "Toggle compaction summary"
const switches = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ type: "agent-switched", id: `switch${index}`, agent: "build", time }))
const prompts = (name: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({ type: "user", id: name + index, text: `Prompt ${name}${index}`, time }))
const compaction = (name: string, status = "completed") => ({
  type: "compaction",
  id: name,
  status,
  reason: "auto",
  summary: Array.from({ length: 40 }, (_, index) => `- ${name} step ${index}`).join("\n"),
  time,
})

const open = (messages: object[]) =>
  createAppFixture({
    width: 80,
    height: 30,
    args: { sessionID: id },
    config: {
      animations: false,
      session: { verbosity: "medium" },
      tabs: { enabled: true },
      experimental: { compaction_fold: true, "session-find": true },
    },
    fetch: (url) => {
      const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
      const session = { id, projectID: "project", title: "Toggle", location: { directory }, cost: 0, tokens, time }
      if (url.pathname === `/api/session/${id}`) return json({ data: session })
      if (url.pathname === `/api/session/${id}/message`)
        return json({ data: messages.toReversed() as SessionMessageInfo[], cursor: {} })
      if (url.pathname === `/api/session/${id}/inbox`) return json({ data: [] })
      return undefined
    },
  })
type App = Awaited<ReturnType<typeof open>>

async function palette(app: App) {
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitFor(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  await app.mockInput.typeText(title)
}

for (const count of [2_000, 20_000])
  test(`a key visits no transcript row to ask whether the toggle is enabled, with ${count} messages mounted`, async () => {
    await using app = await open([...switches(count), compaction("last"), ...prompts("end", 2)])
    await app.waitForFrame((frame) => frame.includes("+ Automatic compaction"))
    // Find mounts every row.
    app.mockInput.pressKey("x", { ctrl: true })
    app.mockInput.pressKey("f")
    await app.waitFor(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
    await app.mockInput.pasteBracketedText("Prompt end1")
    await waitForHighlightedFrame(app, (frame) => frame.includes("Find · 1 of 1"))

    let mounted = 0
    let visited = 0
    const children = ScrollBoxRenderable.prototype.getChildren
    using _ = spyOn(ScrollBoxRenderable.prototype, "getChildren").mockImplementation(function (this: ScrollBoxRenderable) {
      const nodes = children.call(this)
      visited += nodes.length
      mounted = Math.max(mounted, nodes.length)
      return nodes
    })
    const find = (node = app.renderer.root as { getChildren(): any[] }): void => node.getChildren().forEach(find)
    find()
    expect(mounted).toBeGreaterThan(count)
    visited = 0
    // The keymap answers a key as it arrives, before any frame.
    app.mockInput.pressKey("F6")
    expect(visited).toBeLessThanOrEqual(64)
  }, 120_000)

test("the toggle is offered only while a compaction that folds is mounted", async () => {
  await using app = await open([...prompts("a", 3), compaction("live", "running")])
  await waitForHighlightedFrame(app, (frame) => frame.includes("live step 39"))
  await palette(app)
  // The query alone, with no command under it.
  await app.waitForFrame((frame) => frame.split(title).length === 2 && !frame.includes("Session"))
})

test("the toggle opens and closes the lowest compaction on screen", async () => {
  await using app = await open([compaction("first"), ...prompts("a", 2), compaction("second"), ...prompts("b", 2)])
  await app.waitForFrame((frame) => frame.split("+ Automatic compaction").length === 3)
  await palette(app)
  await app.waitForFrame((frame) => frame.split(title).length === 3)
  app.mockInput.pressEnter()
  await waitForHighlightedFrame(app, (frame) => frame.includes("second step") && !frame.includes("first step"))
  await palette(app)
  await app.waitForFrame((frame) => frame.split(title).length === 3)
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.split("+ Automatic compaction").length === 3 && !frame.includes("step"))
})
