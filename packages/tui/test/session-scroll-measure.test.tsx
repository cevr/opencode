import { expect, test } from "bun:test"
import { Renderable, ScrollBoxRenderable } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

// A long session, all of it loaded: only the mounted rows may cost a scroll anything.
const MESSAGES = 20_000
const session = {
  id: "ses_scroll_measure",
  title: "Scroll measure",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const messages = Array.from({ length: MESSAGES }, (_, index) => ({
  type: "user" as const,
  id: `user-${index}`,
  text: `Prompt ${index}`,
  time: { created: index },
}))

/** Counts the reads of a mounted row's height, one for each time a row is measured. */
function countMeasurements(scroll: Renderable) {
  const original = Object.getOwnPropertyDescriptor(Renderable.prototype, "height")!
  const inside = (node: Renderable | null): boolean => !!node && (node === scroll || inside(node.parent))
  let reads = 0
  Object.defineProperty(Renderable.prototype, "height", {
    ...original,
    get(this: Renderable) {
      if (this !== scroll && inside(this)) reads++
      return original.get!.call(this)
    },
  })
  return {
    take: () => {
      const taken = reads
      reads = 0
      return taken
    },
    [Symbol.dispose]: () => Object.defineProperty(Renderable.prototype, "height", original),
  }
}

test.each([200, 2_000])(
  "a scroll event over %i mounted rows measures each at most once",
  async (rows) => {
    await using app = await createAppFixture({
      args: { sessionID: session.id },
      fetch: (url) => {
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
        if (url.pathname === `/api/session/${session.id}/message`)
          return json({ data: messages.toReversed(), cursor: {} })
        if (url.pathname.endsWith("/inbox") || url.pathname.endsWith("/permission")) return json({ data: [] })
      },
    })
    await app.ready
    await app.waitForFrame((frame) => frame.includes(`Prompt ${MESSAGES - 1}`))
    const find = (node: Renderable): ScrollBoxRenderable | undefined =>
      node instanceof ScrollBoxRenderable && node.getRenderable(`user-${MESSAGES - 1}`)
        ? node
        : node.getChildren().map(find).find(Boolean)
    const scroll = find(app.renderer.root)
    if (!scroll) throw new Error("Missing transcript scrollbox")
    const wheel = () => app.mockMouse.scroll(10, 10, "up")
    const mounted = () => scroll.getChildren().length
    // Older rows mount a chunk at a time as the reader scrolls up.
    while (mounted() < rows) {
      const before = mounted()
      scroll.scrollTo(0)
      await wheel()
      await app.waitFor(() => mounted() > before)
      await app.renderOnce()
    }
    scroll.scrollTo(Math.floor(scroll.scrollHeight / 2))
    await app.waitForVisualIdle({ quietFrames: 3 })

    using measured = countMeasurements(scroll)
    // The wheel's event, the work it puts off to a timer, and the frame that follows.
    const step = async (change?: () => void) => {
      const top = scroll.scrollTop
      measured.take()
      change?.()
      await wheel()
      await Bun.sleep(20)
      await app.renderOnce()
      await app.waitForVisualIdle({ quietFrames: 3 })
      expect(scroll.scrollTop).toBeLessThan(top)
      return measured.take()
    }
    await step()
    const still = await step()
    // A row grows as the reader scrolls.
    const row = scroll.getChildren()[mounted() >> 1]
    if (!row) throw new Error("Missing row")
    const changed = await step(() => (row.marginBottom = 1))
    const count = mounted()
    console.log(
      `[scroll-measure] ${MESSAGES} messages, ${count} mounted: ${still} still, ${changed} after a layout change`,
    )
    expect(changed).toBeGreaterThan(0)
    expect(changed).toBeLessThanOrEqual(count)
    expect(still).toBe(0)
  },
  120_000,
)
