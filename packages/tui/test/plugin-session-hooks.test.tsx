import { rgbToHex } from "@opentui/core"
import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { copyPlugin } from "./fixture/fixture"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_plugin_hooks",
  title: "Plugin hooks",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const model = { providerID: "fixture", id: "fixture" }
// Newest first, as the server pages them.
const messages = [
  {
    type: "assistant",
    id: "msg_reply",
    agent: "build",
    model,
    finish: "stop",
    time: { created: 2, completed: 3 },
    // 2,000 tokens of a 8,000-token window.
    tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 800, write: 0 } },
    content: [
      { type: "reasoning", text: "Weighing the parser fix", time: { created: 2, completed: 2 } },
      {
        type: "tool",
        id: "call_shell",
        name: "bash",
        time: { created: 2, completed: 3 },
        state: {
          status: "completed",
          input: { command: "bun test parser" },
          content: [{ type: "text", text: "1 pass" }],
          metadata: {},
        },
      },
      { type: "text", text: "The **parser** is fixed.\n\n```probe\nanything\n```" },
    ],
  },
  { type: "user", id: "msg_ask", text: "Fix the parser", time: { created: 1 } },
]

async function openSession(
  plugin: string,
  history: ReadonlyArray<unknown> = messages,
  inbox: ReadonlyArray<unknown> = [],
) {
  const fixture = await copyPlugin(plugin)
  const setup = await createAppFixture({
    width: 100,
    height: 30,
    // Medium keeps each tool call its own row; the default (low) folds a turn's calls into one activity row.
    config: {
      animations: false,
      tabs: { enabled: false },
      plugins: [fixture.directory],
      session: { verbosity: "medium" },
    },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: history, cursor: {} })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: inbox })
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
      if (url.pathname === "/api/model")
        return json({
          location: { directory, project: { id: "proj_test", directory, canonical: directory } },
          data: [{ ...model, name: "Fixture", variants: [], limit: { context: 8000, output: 1000 } }],
        })
      return undefined
    },
  })
  const dispose = setup[Symbol.asyncDispose]
  return Object.assign(setup, {
    async [Symbol.asyncDispose]() {
      await dispose()
      await fixture[Symbol.asyncDispose]()
    },
  })
}

test("a plugin renders host markdown", async () => {
  await using app = await openSession("session-reads")
  await app.ready
  // ui.Markdown conceals the markup and runs registered fence renderers.
  const frame = await waitForHighlightedFrame(
    app,
    (frame) => frame.includes("Read text:0: The parser is fixed.") && frame.includes("Probe fence rendered"),
  )
  expect(frame).not.toContain("**parser**")
  expect(frame).not.toContain("```")
})

test("a plugin sets transcript defaults", async () => {
  await using app = await openSession("tool-renderer")
  await app.ready
  // grouping "none" keeps the call its own row.
  // thinking "show" expands reasoning the host hides by default.
  await waitForHighlightedFrame(
    app,
    (frame) =>
      frame.includes("Custom shell row: bun test parser") &&
      frame.includes("Weighing the parser fix") &&
      frame.includes("The parser is fixed."),
  )
})

test("the user's transcript config wins over a plugin's defaults", async () => {
  const fixture = await copyPlugin("tool-renderer")
  try {
    await using app = await createAppFixture({
      width: 100,
      height: 30,
      config: {
        animations: false,
        tabs: { enabled: false },
        plugins: [fixture.directory],
        session: { thinking: "hide", verbosity: "medium" },
      },
      args: { sessionID: session.id },
      fetch: (url) => {
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
        if (url.pathname === `/api/session/${session.id}/message`) return json({ data: messages, cursor: {} })
        if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
        return undefined
      },
    })
    await app.ready
    const frame = await app.waitForFrame((frame) => frame.includes("Custom shell row: bun test parser"))
    expect(frame).not.toContain("Weighing the parser fix")
  } finally {
    await fixture[Symbol.asyncDispose]()
  }
})

test("a plugin claims the transcript's header, first and last rows, user prompt and turn footer", async () => {
  await using app = await openSession("transcript-chrome")
  await app.ready
  const frame = await waitForHighlightedFrame(
    app,
    (frame) =>
      frame.includes("Header claimed") &&
      frame.includes("Transcript start claimed") &&
      frame.includes("User band: Fix the parser") &&
      frame.includes("The parser is fixed.") &&
      frame.includes("Footer for msg_reply") &&
      frame.includes("Transcript end: const answer = 42"),
  )
  const lines = frame.split("\n")
  // The last row follows the newest turn's footer, one row gap apart; ui.Code draws the source as written.
  const end = lines.findIndex((line) => line.includes("Transcript end"))
  expect(end).toBeGreaterThan(lines.findIndex((line) => line.includes("Footer for msg_reply")))
  // inset 1 starts rows one cell in.
  expect(lines.find((line) => line.includes("User band"))).toStartWith(" User band")
  // rowGap 0 for the footer puts it straight under the reply; every other row keeps one blank row above it.
  const footer = lines.findIndex((line) => line.includes("Footer for msg_reply"))
  expect(lines[footer - 1]).toContain("anything")
  const user = lines.findIndex((line) => line.includes("User band"))
  expect(lines[user - 1]?.trim()).toBe("")
})

test("a layout rule sees the row's message, so a message a slot hides takes no space", async () => {
  await using app = await openSession("hidden-message")
  await app.ready
  const frame = await waitForHighlightedFrame(
    app,
    (frame) => frame.includes("Transcript start claimed") && frame.includes("The parser is fixed."),
  )
  const lines = frame.split("\n")
  const start = lines.findIndex((line) => line.includes("Transcript start claimed"))
  // The hidden prompt adds no row: one blank row (the reply's own gap), then the reply.
  expect(lines[start + 1]?.trim()).toBe("")
  expect(lines[start + 2]?.trim()).not.toBe("")
})

const queued = [
  {
    id: "msg_queued",
    sessionID: session.id,
    type: "user",
    delivery: "queue",
    payload: { text: "Queued follow-up" },
    time: { created: 4 },
  },
]

test("the host draws its queued-prompts box above the composer while a prompt waits for the turn", async () => {
  await using app = await openSession("session-reads", messages, queued)
  await app.ready
  await waitForHighlightedFrame(app, (frame) => frame.includes("1 queued · Queued follow-up"))
})

test("a plugin replaces the queued-prompts box, and the host's box is not drawn", async () => {
  await using app = await openSession("queued-box", messages, queued)
  await app.ready
  const frame = await waitForHighlightedFrame(app, (frame) => frame.includes("Queued box: Queued follow-up"))
  expect(frame).not.toContain("1 queued")
})

test("a plugin picks the bare rail composer", async () => {
  await using app = await openSession("composer-rail")
  await app.ready
  const frame = await waitForHighlightedFrame(app, (frame) => frame.includes("The parser is fixed."))
  const lines = frame.split("\n")
  // An empty draft is a bare rail: no fill, padding or metadata row before the footer.
  const rail = lines.findLastIndex((line) => /^ *┃ *$/.test(line))
  expect(rail).toBeGreaterThan(-1)
  expect(lines[rail + 1]).toContain("ctrl+p commands")
  // The rail is drawn in the text colour, as the reply's prose is in the default theme.
  const spans = app.captureSpans().lines
  const color = (y: number, text: string) => spans[y]!.spans.find((span) => span.text.includes(text))!.fg
  const prose = spans.findIndex((line) => line.spans.some((span) => span.text.includes("is fixed")))
  expect(rgbToHex(color(rail, "┃"))).toBe(rgbToHex(color(prose, "is fixed")))
})

test("a plugin claims completion notices, and layout rules see notices as their own kind", async () => {
  const notice = (id: string, created: number, metadata: Record<string, unknown>, description: string) => ({
    type: "synthetic",
    id,
    text: "Notice",
    description,
    metadata,
    time: { created },
  })
  // Newest first, as the server pages them.
  const history = [
    notice("msg_goal", 6, { source: "goal" }, "Goal updated"),
    notice("msg_done_b", 5, { source: "subagent", state: "completed", agent: "worker", childID: "ses_b" }, "Fix b"),
    notice("msg_done_a", 4, { source: "subagent", state: "completed", agent: "worker", childID: "ses_a" }, "Fix a"),
    ...messages,
  ]
  await using app = await openSession("completion-notice", history)
  await app.ready
  const frame = await waitForHighlightedFrame(
    app,
    (frame) => frame.includes("Completion claimed: msg_done_b") && frame.includes("Goal updated"),
  )
  const lines = frame.split("\n")
  const first = lines.findIndex((line) => line.includes("Completion claimed: msg_done_a"))
  // Each completion is the plugin's; notices after notices stack with no blank row between them.
  expect(first).toBeGreaterThan(lines.findIndex((line) => line.includes("The parser is fixed.")))
  expect(lines[first + 1]).toContain("Completion claimed: msg_done_b")
  // Other notices keep the host's own row.
  expect(lines[first + 2]).toContain("Goal updated")
  expect(frame).not.toContain("Worker finished")
})

test("a plugin claims the other notices, and completions keep the host's row", async () => {
  const notice = (id: string, created: number, metadata: Record<string, unknown>, description: string) => ({
    type: "synthetic",
    id,
    text: "Notice",
    description,
    metadata,
    time: { created },
  })
  // Newest first, as the server pages them.
  const history = [
    notice("msg_goal", 6, { source: "goal" }, "Goal updated"),
    notice("msg_done", 5, { source: "subagent", state: "completed", agent: "worker", childID: "ses_b" }, "Fix b"),
    ...messages,
  ]
  await using app = await openSession("notice-row", history)
  await app.ready
  const frame = await waitForHighlightedFrame(
    app,
    (frame) => frame.includes("Notice claimed: msg_goal") && frame.includes("Worker finished"),
  )
  // The goal notice is the plugin's; the completion keeps the host's own row.
  expect(frame).not.toContain("Goal updated")
  expect(frame).toContain("Fix b")
})

test("a layout gutter starts every host row, a notice's glyph and prose alike, in one column", async () => {
  const goal = {
    type: "synthetic",
    id: "msg_goal",
    text: "Notice",
    description: "Goal updated",
    metadata: { source: "goal" },
    time: { created: 6 },
  }
  await using app = await openSession("row-gutter", [goal, ...messages])
  await app.ready
  const frame = await waitForHighlightedFrame(
    app,
    (frame) => frame.includes("Goal updated") && frame.includes("is fixed"),
  )
  const start = (needle: string) => {
    const line = frame.split("\n").find((item) => item.includes(needle)) ?? ""
    return line.length - line.trimStart().length
  }
  // inset 1 and gutter 1: each row starts two cells in, where the host's own gutter (3) would put it five in.
  expect(start("◎ Goal updated")).toBe(2)
  expect(start("is fixed")).toBe(2)
})

test("a plugin follows whether the session's sidebar is visible", async () => {
  const fixture = await copyPlugin("sidebar-visible")
  try {
    await using app = await createAppFixture({
      // Past the 120 columns at which the auto sidebar opens.
      width: 160,
      height: 30,
      config: { animations: false, tabs: { enabled: false }, plugins: [fixture.directory] },
      args: { sessionID: session.id },
      fetch: (url) => {
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
        if (url.pathname === `/api/session/${session.id}/message`) return json({ data: messages, cursor: {} })
        if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
        return undefined
      },
    })
    await app.ready
    await app.waitForFrame((frame) => frame.includes("Sidebar probe: shown"))
    app.resize(100, 30)
    await app.waitForFrame((frame) => frame.includes("Sidebar probe: hidden"))
    app.resize(160, 30)
    await app.waitForFrame((frame) => frame.includes("Sidebar probe: shown"))
  } finally {
    await fixture[Symbol.asyncDispose]()
  }
})

test("a plugin sees the sidebar hidden when the user hides it on a wide terminal", async () => {
  const fixture = await copyPlugin("sidebar-visible")
  try {
    await using app = await createAppFixture({
      width: 160,
      height: 30,
      config: {
        animations: false,
        tabs: { enabled: false },
        plugins: [fixture.directory],
        session: { sidebar: "hide" },
      },
      args: { sessionID: session.id },
      fetch: (url) => {
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
        if (url.pathname === `/api/session/${session.id}/message`) return json({ data: messages, cursor: {} })
        if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
        return undefined
      },
    })
    await app.ready
    await app.waitForFrame((frame) => frame.includes("Sidebar probe: hidden"))
  } finally {
    await fixture[Symbol.asyncDispose]()
  }
})

test("a plugin draws over the transcript's top row, follows the scroll and reveals a message", async () => {
  // Forty prompts, far taller than the 30-row terminal.
  const history = Array.from({ length: 40 }, (_, index) => ({
    type: "user",
    id: `message-${index}`,
    text: `Prompt ${index}`,
    time: { created: index },
  })).toReversed()
  await using app = await openSession("transcript-overlay", history)
  await app.ready
  await app.waitForFrame((frame) => frame.includes("Prompt 39") && frame.includes("Overlay away=false"))
  const overlayIndex = () =>
    app
      .captureCharFrame()
      .split("\n")
      .findIndex((line) => line.includes("Overlay"))
  const firstRow = (frame: string) => frame.split("\n").find((line) => line.includes("Overlay")) ?? ""
  // The overlay is the transcript's first row, under the session header's one row at most.
  expect(overlayIndex()).toBeLessThan(2)

  for (const _ of Array.from({ length: 6 })) await app.mockMouse.scroll(10, 10, "up")
  const away = await app.waitForFrame((frame) => frame.includes("Overlay away=true"))
  // The top row names the prompt at or above it, with its row (0 or above the viewport).
  const top = firstRow(away).match(/top=message-(\d+)@(-?\d+)/)
  expect(top).not.toBeNull()
  expect(Number(top?.[2])).toBeLessThanOrEqual(0)

  await app.mockMouse.click(10, overlayIndex())
  // message-5's first row is now the viewport's top row.
  await app.waitForFrame((frame) => firstRow(frame).includes("top=message-5@0") && firstRow(frame).includes("target=0"))
})

test("the overlay's reveal of a message older than the loaded pages loads back to it and shows it", async () => {
  // Forty prompts, newest first; the session opens on the newest twenty, the rest is one page further back.
  const history = Array.from({ length: 40 }, (_, index) => ({
    type: "user",
    id: `message-${index}`,
    text: `Prompt ${index}`,
    time: { created: index },
  })).toReversed()
  const pages: string[] = []
  const fixture = await copyPlugin("transcript-overlay")
  try {
    await using app = await createAppFixture({
      width: 100,
      height: 30,
      config: { animations: false, tabs: { enabled: false }, plugins: [fixture.directory] },
      args: { sessionID: session.id },
      fetch: (url) => {
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
        if (url.pathname === `/api/session/${session.id}/message`) {
          const older = url.searchParams.get("cursor") === "older"
          pages.push(older ? "older" : "newest")
          return older
            ? json({ data: history.slice(20), cursor: {} })
            : json({ data: history.slice(0, 20), cursor: { next: "older" } })
        }
        if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
        return undefined
      },
    })
    await app.ready
    await app.waitForFrame((frame) => frame.includes("Prompt 39") && frame.includes("Overlay away=false"))
    const firstRow = (frame: string) => frame.split("\n").find((line) => line.includes("Overlay")) ?? ""
    const overlayIndex = () =>
      app
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => line.includes("Overlay"))
    for (const _ of Array.from({ length: 3 })) await app.mockMouse.scroll(10, 10, "up")
    await app.waitForFrame((frame) => frame.includes("Overlay away=true"))
    // message-5 is in no page read yet.
    expect(pages).toEqual(["newest"])
    expect(app.captureCharFrame()).not.toContain("Prompt 5\n")

    await app.mockMouse.click(10, overlayIndex())
    // The click read the older page and put message-5's first row at the viewport's top.
    await app.waitForFrame(
      (frame) => firstRow(frame).includes("top=message-5@0") && firstRow(frame).includes("target=0"),
    )
    expect(pages).toEqual(["newest", "older"])
  } finally {
    await fixture[Symbol.asyncDispose]()
  }
})

test("the overlay lists an open fold reaching into the view, with its header above it, and folds it", async () => {
  const shell = (index: number) => ({
    type: "tool",
    id: `call_shell_${index}`,
    name: "bash",
    time: { created: 2, completed: 3 },
    state: {
      status: "completed",
      input: { command: `bun test part-${index}` },
      content: [{ type: "text", text: "1 pass" }],
      metadata: {},
    },
  })
  const later = Array.from({ length: 16 }, (_, index) => ({
    type: "user",
    id: `msg_later_${index}`,
    text: `Later prompt ${index}`,
    time: { created: 10 + index },
  }))
  // Newest first, as the server pages them.
  const history = [
    ...later.toReversed(),
    {
      type: "assistant",
      id: "msg_work",
      agent: "build",
      model,
      finish: "stop",
      time: { created: 2, completed: 3 },
      content: [...Array.from({ length: 12 }, (_, index) => shell(index)), { type: "text", text: "All parts pass." }],
    },
    { type: "user", id: "msg_ask", text: "Test every part", time: { created: 1 } },
  ]
  const fixture = await copyPlugin("transcript-folds")
  try {
    // The default (low) verbosity folds the turn's calls into one activity row.
    await using app = await createAppFixture({
      width: 100,
      height: 30,
      config: { animations: false, tabs: { enabled: false }, plugins: [fixture.directory] },
      args: { sessionID: session.id },
      fetch: (url) => {
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
        if (url.pathname === `/api/session/${session.id}/message`) return json({ data: history, cursor: {} })
        if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
        return undefined
      },
    })
    await app.ready
    const lines = () => app.captureCharFrame().split("\n")
    const overlay = () => lines().find((line) => line.includes("Folds ")) ?? ""
    const row = (text: string) => lines().findIndex((line) => line.includes(text))
    const scrollUntil = async (direction: "up" | "down", done: () => boolean) => {
      for (const _ of Array.from({ length: 150 })) {
        if (done()) return
        await app.mockMouse.scroll(10, 15, direction)
        await Bun.sleep(20)
        await app.renderOnce()
      }
      expect({ direction, overlay: overlay(), done: done() }).toMatchObject({ done: true })
    }
    await app.waitForFrame((frame) => frame.includes("Later prompt 15"))
    // A folded row in view is not listed.
    await scrollUntil("up", () => row("12 commands") > 1)
    expect(overlay()).toBe("")

    await app.mockMouse.click(4, row("12 commands"))
    await app.waitForFrame((frame) => frame.includes("− 12 commands") && /Folds 1: header=\d+/.test(frame))
    expect(overlay()).toContain("12 commands|12 commands")
    // Scrolled past its header, the open fold is still listed, its header above the view.
    await scrollUntil("down", () => /Folds 1: header=-\d+/.test(overlay()))
    const [, header, last] = overlay().match(/header=(-\d+) last=(\d+)/) ?? []
    expect(Number(header)).toBeLessThan(0)
    expect(Number(last)).toBeGreaterThanOrEqual(0)
    // Past its last row it is not listed, though still open.
    await scrollUntil("down", () => overlay() === "" && row("Later prompt 15") >= 0)
    await scrollUntil("up", () => /Folds 1: header=-\d+/.test(overlay()))

    // The viewport's top row is the overlay's.
    const top = row("Folds 1")
    // toggle(3) folds it, and the folded row lands three rows down, below what an overlay that tall covers.
    await app.mockMouse.click(60, top)
    await app.waitForFrame((frame) => !frame.includes("Folds ") && frame.includes("+ 12 commands"))
    expect(row("+ 12 commands")).toBe(top + 3)
    // The transcript is still taller than the view: the fold did not just bring its end into view.
    expect(row("Later prompt 15")).toBe(-1)

    // Opened again and scrolled past its header, toggle() lands the folded row on the viewport's top row.
    await app.mockMouse.click(4, row("+ 12 commands"))
    await app.waitForFrame((frame) => frame.includes("− 12 commands") && frame.includes("Folds 1"))
    await scrollUntil("down", () => /Folds 1: header=-\d+/.test(overlay()))
    await app.mockMouse.click(10, row("Folds 1"))
    await app.waitForFrame((frame) => !frame.includes("Folds ") && frame.includes("+ 12 commands"))
    expect(row("+ 12 commands")).toBe(top)
  } finally {
    await fixture[Symbol.asyncDispose]()
  }
})

test("a plugin claims compactions in place of the host's rule and summary", async () => {
  const usage = { input: 170_000, output: 6_000, reasoning: 0, cache: { read: 1_000, write: 0 } }
  // Newest first, as the server pages them.
  const history = [
    {
      type: "compaction",
      id: "msg_compacted",
      status: "completed",
      reason: "auto",
      summary: "The summary the plugin hides",
      tokens: usage,
      time: { created: 5 },
    },
    ...messages,
  ]
  await using app = await openSession("compaction-row", history)
  await app.ready
  const frame = await app.waitForFrame((frame) => frame.includes("Compaction claimed: msg_compacted completed"))
  // The rest of the transcript keeps the host's rows.
  expect(frame).toContain("$ bun test parser")
  expect(frame).not.toContain("Automatic compaction")
  expect(frame).not.toContain("The summary the plugin hides")
})
