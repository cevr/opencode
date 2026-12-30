import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import type { Data } from "@opencode/client/solid"
import { unwrap } from "solid-js/store"
import { createAppFixture } from "./fixture/app"
import { copyPlugin } from "./fixture/fixture"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_older_page",
  title: "Older page",
  projectID: "project",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const id = (turn: number, role: number) => `msg_${String(turn).padStart(6, "0")}_${role}`

/** The session open with its newest `loaded` messages read, and 60 older ones on the server. */
async function open(loaded: number) {
  const messages: SessionMessageInfo[] = Array.from({ length: (loaded + 60) / 2 }, (_, turn) => [
    { type: "user" as const, id: id(turn, 0), text: `Prompt ${turn}`, time: { created: turn * 10 } },
    {
      type: "assistant" as const,
      id: id(turn, 1),
      agent: "build",
      model: { providerID: "fixture", id: "fixture" },
      finish: "stop" as const,
      metadata: { model: { contextLimit: 200_000 } },
      tokens: { input: 3, output: 2, reasoning: 0, cache: { read: 1, write: 0 } },
      time: { created: turn * 10 + 1, completed: turn * 10 + 2 },
      content: [{ type: "text" as const, text: `Answer ${turn}\n\nIts reason` }],
    },
  ]).flat()
  const plugin = await copyPlugin("session-data")
  const app = await createAppFixture({
    // Wide enough for the sidebar, which reads the transcript too.
    width: 160,
    height: 30,
    args: { sessionID: session.id },
    config: { animations: false, tabs: { enabled: false }, plugins: [plugin.directory] },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) {
        const cursor = url.searchParams.get("cursor")
        const end = Number(cursor ?? messages.length)
        const start = Math.max(0, end - (cursor ? Number(url.searchParams.get("limit")) : loaded))
        return json({ data: messages.slice(start, end).toReversed(), cursor: start > 0 ? { next: String(start) } : {} })
      }
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
    },
  })
  await app.ready
  const last = messages.length / 2 - 1
  await waitForHighlightedFrame(app, (frame) => frame.includes(`Answer ${last}`))
  await app.waitForVisualIdle({ quietFrames: 3 })
  const data = (globalThis as { fixtureSessionData?: Data }).fixtureSessionData
  if (!data) throw new Error("Missing session data")
  return {
    app,
    messages: data.session.message,
    async [Symbol.asyncDispose]() {
      delete (globalThis as { fixtureSessionData?: Data }).fixtureSessionData
      await app[Symbol.asyncDispose]()
      await plugin[Symbol.asyncDispose]()
    },
  }
}

/**
 * Calls `visit` whenever anything asks a stored message for its type, which nothing derives from it without doing. Once
 * something follows a value, a Solid store answers from that value's signal and not from the object, so both report.
 */
function onTypeRead(item: SessionMessageInfo, visit: () => void) {
  const type = item.type
  Object.defineProperty(item, "type", {
    configurable: true,
    enumerable: true,
    get() {
      visit()
      return type
    },
  })
  const node = Object.getOwnPropertySymbols(item).find((symbol) => symbol.description === "store-node")
  const signals = node && (item as unknown as Record<symbol, Record<string, () => unknown>>)[node]
  const signal = signals?.type
  if (!signal) return
  signals.type = Object.assign(() => {
    visit()
    return signal()
  }, signal)
}

// The whole session view, not its rows alone: whatever it derives from the transcript or its rows counts here.
for (const loaded of [2_000, 20_000])
  test(`an older page costs the open session only what it joins, with ${loaded} messages loaded`, async () => {
    await using view = await open(loaded)
    const { app, messages } = view
    expect(messages.list(session.id)).toHaveLength(loaded)
    const before = app.captureCharFrame()

    const visited = new Set<string>()
    unwrap(messages.list(session.id)).forEach((item) => onTypeRead(item, () => visited.add(item.id)))
    await messages.loadMore(session.id)
    await app.waitForVisualIdle({ quietFrames: 3 })
    expect(messages.list(session.id)).toHaveLength(loaded + 20)
    // A run of 64 loaded messages at the seam, and the part of the rows the page changes.
    expect(visited.size).toBeLessThanOrEqual(128)
    // The reader at the end stays there.
    expect(app.captureCharFrame()).toBe(before)
  }, 60_000)
