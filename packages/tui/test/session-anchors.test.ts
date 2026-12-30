import { expect, test } from "bun:test"
import { BoxRenderable, ScrollBoxRenderable, type Renderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import FastCheck from "fast-check"
import { createTimelineAnchors, type AnchorTarget } from "../src/routes/session/anchors"

type Anchors = ReturnType<typeof createTimelineAnchors>
type Row = { node: BoxRenderable; body: BoxRenderable; remove: () => void }

const at = FastCheck.nat({ max: 40 })
const change = FastCheck.oneof(
  FastCheck.record({ type: FastCheck.constant("mount" as const), at, height: FastCheck.nat({ max: 4 }) }),
  FastCheck.record({ type: FastCheck.constant("unmount" as const), at }),
  FastCheck.record({ type: FastCheck.constant("resize" as const), at, height: FastCheck.nat({ max: 6 }) }),
  // One row gives another its lines: the content keeps its height.
  FastCheck.record({ type: FastCheck.constant("trade" as const), at, with: at }),
  FastCheck.record({ type: FastCheck.constant("move" as const), at, to: at }),
  FastCheck.record({ type: FastCheck.constant("spacer" as const), height: FastCheck.nat({ max: 5 }) }),
  FastCheck.record({ type: FastCheck.constant("scroll" as const), by: FastCheck.integer({ min: -30, max: 30 }) }),
  FastCheck.record({ type: FastCheck.constant("pin" as const), at }),
  FastCheck.record({ type: FastCheck.constant("terminal" as const), height: FastCheck.integer({ min: 4, max: 20 }) }),
)
const step = FastCheck.oneof(
  { weight: 3, arbitrary: change },
  { weight: 2, arbitrary: FastCheck.constant({ type: "frame" as const }) },
  // A change made while a frame's layout is read, which lays the frame out again.
  { weight: 1, arbitrary: change.map((inner) => ({ type: "inside" as const, inner })) },
)

test("every reader of the timeline anchors answers as a fresh measurement does", async () => {
  await FastCheck.assert(
    FastCheck.asyncProperty(FastCheck.array(step, { minLength: 1, maxLength: 30 }), async (steps) => {
      const app = await createTestRenderer({ width: 30, height: 10 })
      try {
        const scroll = new ScrollBoxRenderable(app.renderer, {
          flexGrow: 1,
          stickyScroll: true,
          stickyStart: "bottom",
          contentOptions: { layoutMode: "list" },
        })
        app.renderer.root.add(scroll)
        const spacer = new BoxRenderable(app.renderer, { flexShrink: 0, height: 1 })
        scroll.add(spacer)
        const kept = createTimelineAnchors()
        // Follows no layout, so it measures at every read.
        const fresh = createTimelineAnchors()
        kept.follow(app.renderer, () => scroll.content.y)
        const rows: Row[] = []
        let made = 0
        let checks = 0

        const answers = (anchors: Anchors) => ({
          list: anchors.list().map((row) => [row.target, row.y, row.height]),
          positions: anchors.messagePositions(),
          folds: anchors.folds().map((fold) => [fold.groupID, fold.y, fold.height]),
          messages: Array.from({ length: made }, (_, id) => anchors.forMessage(`m${id >> 1}`)?.node.y),
        })
        const check = () => {
          checks++
          expect(answers(kept)).toEqual(answers(fresh))
        }
        const pick = (index: number) => rows[index % Math.max(1, rows.length)]
        const mount = (index: number, height: number) => {
          const id = made++
          const node = new BoxRenderable(app.renderer, { id: `row-${id}`, flexShrink: 0 })
          const body = new BoxRenderable(app.renderer, { flexShrink: 0, height })
          node.add(body)
          const place = index % (rows.length + 1)
          const before: Renderable | undefined = rows[place]?.node
          if (before) scroll.insertBefore(node, before)
          else scroll.add(node)
          const target: AnchorTarget =
            id % 5 === 0
              ? { type: "group", groupID: `g${id}` }
              : { type: "part", ref: { messageID: `m${id >> 1}`, partID: `p${id}` } }
          const fold = target.type === "group" ? { words: () => "", narrow: () => "", anchor: node } : undefined
          const removes = [kept, fresh].map((anchors) => anchors.register({ target, node, fold }))
          rows.splice(place, 0, { node, body, remove: () => removes.forEach((remove) => remove()) })
        }
        const apply = (input: typeof change extends FastCheck.Arbitrary<infer T> ? T : never) => {
          if (input.type === "mount") return mount(input.at, input.height)
          if (input.type === "spacer") return void (spacer.height = input.height)
          if (input.type === "scroll") return scroll.scrollBy(input.by)
          if (input.type === "terminal") return app.resize(30, input.height)
          const row = pick(input.at)
          if (!row) return
          if (input.type === "resize") row.body.height = input.height
          if (input.type === "pin") scroll.anchor(row.node)
          if (input.type === "trade") {
            const other = pick(input.with)!
            const [mine, theirs] = [row.body.height, other.body.height]
            row.body.height = theirs
            other.body.height = mine
          }
          if (input.type === "unmount") {
            rows.splice(rows.indexOf(row), 1)
            row.remove()
            row.node.destroyRecursively()
          }
          if (input.type === "move") {
            rows.splice(rows.indexOf(row), 1)
            const place = input.to % (rows.length + 1)
            const before = rows[place]?.node
            if (before) scroll.insertBefore(row.node, before)
            else scroll.add(row.node)
            rows.splice(place, 0, row)
          }
        }
        // Reads from every point a reader can run at, the layout and scroll events inside a frame among them.
        scroll.verticalScrollBar.on("change", check)
        scroll.content.on("resize", check)
        app.renderer.root.on("layout-changed", check)
        const frame = async (inside?: () => void) => {
          const before = checks
          scroll.afterLayout(() => {
            kept.settle()
            check()
            inside?.()
            check()
          })
          await app.renderOnce()
          expect(checks).toBeGreaterThan(before)
          check()
        }

        for (let index = 0; index < 12; index++) mount(index, 1 + (index % 3))
        await frame()
        for (const input of steps) {
          if (input.type === "frame") await frame()
          else if (input.type === "inside") await frame(() => apply(input.inner))
          else {
            apply(input)
            check()
          }
        }
        await frame()
      } finally {
        app.renderer.destroy()
      }
    }),
    { numRuns: 200 },
  )
}, 60_000)

test("a group of readers shares one measurement until a row changes", async () => {
  const app = await createTestRenderer({ width: 30, height: 10 })
  try {
    const scroll = new ScrollBoxRenderable(app.renderer, { flexGrow: 1 })
    app.renderer.root.add(scroll)
    const anchors = createTimelineAnchors()
    const stop = anchors.follow(app.renderer, () => scroll.content.y)
    let measured = 0
    const mount = (id: number) => {
      const box = new BoxRenderable(app.renderer, { flexShrink: 0, height: 2 })
      scroll.add(box)
      const node = {
        get isDestroyed() {
          return box.isDestroyed
        },
        get y() {
          return box.y
        },
        get height() {
          measured++
          return box.height
        },
      }
      const remove = anchors.register({ target: { type: "part", ref: { messageID: `m${id}`, partID: "p" } }, node })
      return { box, remove }
    }
    const read = () => {
      measured = 0
      anchors.list()
      anchors.messagePositions()
      anchors.folds()
      return measured
    }
    const rows = Array.from({ length: 50 }, (_, id) => mount(id))
    await app.renderOnce()
    expect(read()).toBe(50)
    expect(read()).toBe(0)
    scroll.scrollTo(20)
    expect(read()).toBe(0)
    await app.renderOnce()
    expect(read()).toBe(0)
    rows[3]!.box.height = 5
    await app.renderOnce()
    expect(read()).toBe(50)
    rows[4]!.remove()
    expect(read()).toBe(49)
    mount(50)
    expect(read()).toBe(50)
    // Without a layout to follow, every read measures.
    stop()
    expect(read()).toBe(150)
  } finally {
    app.renderer.destroy()
  }
})
