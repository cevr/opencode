import { describe, expect, test } from "bun:test"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunner } from "@opencode/core/session/runner/index"

const prompt = (name: string, delivery: SessionInbox.Delivery) =>
  ({ id: SessionMessage.ID.make(`msg_${name}`), type: "user", delivery }) as const
const synthetic = (name: string, delivery: SessionInbox.Delivery) =>
  ({ id: SessionMessage.ID.make(`msg_${name}`), type: "synthetic", delivery }) as const
const compaction = (name: string, delivery: SessionInbox.Delivery) =>
  ({ id: SessionMessage.ID.make(`msg_${name}`), type: "compaction", delivery, payload: {} }) as const
const move = (name: string, delivery: SessionInbox.Delivery) =>
  ({
    id: SessionMessage.ID.make(`msg_${name}`),
    type: "move",
    delivery,
    payload: { location: Location.Ref.make({ directory: AbsolutePath.make("/moved") }), projectID: Project.ID.global },
  }) as const

const reaches = ["steer", "control", "input"] as const

describe("SessionInbox.plan", () => {
  test("nothing pending is empty at every reach", () => {
    for (const reach of reaches) expect(SessionInbox.plan([], reach)).toEqual({ _tag: "Empty" })
  })

  test("promotes every steered prompt together, at every reach", () => {
    const steers = [synthetic("a", "steer"), synthetic("b", "steer")] as const
    for (const reach of reaches) expect(SessionInbox.plan(steers, reach)).toEqual({ _tag: "Promote", items: steers })
  })

  // Fork (root turn stays short): a background result waits for a root's turn to end and steers a subagent's.
  test("a background result is queued for a root and steered into a subagent", () => {
    expect(SessionInbox.backgroundDelivery({})).toBe("queue")
    expect(SessionInbox.backgroundDelivery({ parentID: "ses_parent" })).toBe("steer")
    for (const source of ["shell", "job", "media"]) expect(SessionInbox.isBackground(source, undefined)).toBe(true)
    expect(SessionInbox.isBackground("plugin", { background: true })).toBe(true)
    expect(SessionInbox.isBackground("plugin", { source: "mail" })).toBe(false)
    expect(SessionInbox.isBackground(undefined, undefined)).toBe(false)
  })

  test("a steered compaction goes ahead of earlier steered prompts", () => {
    const pending = [prompt("a", "steer"), compaction("c", "steer"), prompt("b", "steer")]
    for (const reach of reaches)
      expect(SessionInbox.plan(pending, reach)).toEqual({ _tag: "Control", item: compaction("c", "steer") })
  })

  test("a steered compaction is never pulled across a steered move", () => {
    for (const reach of reaches) {
      expect(SessionInbox.plan([prompt("a", "steer"), move("m", "steer"), compaction("c", "steer")], reach)).toEqual({
        _tag: "Promote",
        items: [prompt("a", "steer")],
      })
      // A steered move at the head still owns a mid-turn boundary.
      expect(SessionInbox.plan([move("m", "steer"), compaction("c", "steer")], reach)).toEqual({
        _tag: "Control",
        item: move("m", "steer"),
      })
      // On its own side of the move, the compaction still goes ahead of earlier steers.
      expect(SessionInbox.plan([prompt("a", "steer"), compaction("c", "steer"), move("m", "steer")], reach)).toEqual({
        _tag: "Control",
        item: compaction("c", "steer"),
      })
    }
  })

  test("steered prompts stop at a steered move", () => {
    const pending = [prompt("a", "steer"), prompt("b", "steer"), move("m", "steer"), prompt("d", "steer")]
    expect(SessionInbox.plan(pending, "steer")).toEqual({
      _tag: "Promote",
      items: [prompt("a", "steer"), prompt("b", "steer")],
    })
  })

  test("steers go ahead of earlier queued input", () => {
    const pending = [prompt("q", "queue"), compaction("qc", "queue"), prompt("s", "steer")]
    for (const reach of reaches)
      expect(SessionInbox.plan(pending, reach)).toEqual({ _tag: "Promote", items: [prompt("s", "steer")] })
    expect(SessionInbox.plan([prompt("q", "queue"), compaction("c", "steer")], "steer")).toEqual({
      _tag: "Control",
      item: compaction("c", "steer"),
    })
  })

  test("an input boundary promotes exactly one queued prompt", () => {
    const pending = [prompt("q1", "queue"), synthetic("q2", "queue")]
    expect(SessionInbox.plan(pending, "input")).toEqual({ _tag: "Promote", items: [prompt("q1", "queue")] })
  })

  test("queued prompts stay parked under steer and control reach", () => {
    const pending = [prompt("q1", "queue"), compaction("qc", "queue")]
    expect(SessionInbox.plan(pending, "steer")).toEqual({ _tag: "Parked" })
    // A control behind a queued prompt waits its turn.
    expect(SessionInbox.plan(pending, "control")).toEqual({ _tag: "Parked" })
  })

  test("a queued control at the queue head needs control or input reach", () => {
    for (const control of [compaction("qc", "queue"), move("qm", "queue")]) {
      const pending = [control, prompt("q", "queue")]
      expect(SessionInbox.plan(pending, "steer")).toEqual({ _tag: "Parked" })
      expect(SessionInbox.plan(pending, "control")).toEqual({ _tag: "Control", item: control })
      expect(SessionInbox.plan(pending, "input")).toEqual({ _tag: "Control", item: control })
    }
  })
})

// Fork (plugin holds): the held classes, told apart by their metadata alone.
describe("SessionInbox.holding", () => {
  test("a plugin holds input under its own source; only the host's classes are about a child", () => {
    const childID = "ses_child"
    expect(SessionInbox.holding({ source: "subagent-waiting", childID })).toBe("waiting")
    expect(SessionInbox.holding({ source: "subagent", childID, held: true })).toBe("report")
    expect(SessionInbox.holding({ source: "subagent-progress", childID, held: true })).toBe("report")
    expect(SessionInbox.holding({ source: "my-plugin", held: true })).toBe("plugin")
    expect(SessionInbox.holding({ source: "my-plugin", held: true, childID })).toBe("plugin")
  })

  test("anything else wakes", () => {
    for (const metadata of [
      undefined,
      {},
      { held: true },
      { source: "", held: true },
      { source: "my-plugin" },
      { source: "my-plugin", held: "true" },
      { source: "subagent", childID: "ses_child" },
      { source: "subagent-progress", childID: "ses_child" },
      { source: "subagent-waiting" },
    ])
      expect(SessionInbox.holding(metadata)).toBeUndefined()
  })
})

describe("SessionRunner.reach", () => {
  test("follows position, entry and the drain's promotable input", () => {
    const fresh = { _tag: "Fresh", forced: false } as const
    const forced = { _tag: "Fresh", forced: true } as const
    const between = { _tag: "BetweenTurns" } as const
    const continuing = { _tag: "Continue", step: 2 } as const
    for (const at of [fresh, forced, between])
      for (const entering of [true, false]) {
        expect(SessionRunner.reach(at, entering, "input")).toBe("input")
        expect(SessionRunner.reach(at, entering, "steer")).toBe("control")
      }
    for (const promotable of ["input", "steer"] as const) {
      expect(SessionRunner.reach(continuing, true, promotable)).toBe("control")
      expect(SessionRunner.reach(continuing, false, promotable)).toBe("steer")
    }
  })
})

// Fork (held notices): mods' subagents/child-wake.ts, mirrored over the pending items a boundary reads. A child's news
// is a synthetic prompt naming it (`child`); its waiting notice is held (`held`).
describe("SessionInbox held notices", () => {
  const news = (name: string, child: string) =>
    ({ id: SessionMessage.ID.make(`msg_${name}`), type: "synthetic", delivery: "steer", child }) as const
  const waiting = (name: string, child: string) =>
    ({ id: SessionMessage.ID.make(`msg_${name}`), type: "synthetic", delivery: "steer", held: child }) as const
  // Every kind of child news (child-wake.ts KINDS): only waiting is held, every other kind wakes.
  const kinds = {
    "handed-back": news("report", "a"),
    asked: news("question", "a"),
    failed: news("failure", "a"),
    died: news("cancelled", "a"),
    waiting: waiting("waiting", "a"),
  } as const

  test("only a waiting notice is held: alone it is no boundary's work at any reach", () => {
    for (const [kind, item] of Object.entries(kinds))
      for (const reach of reaches)
        expect(SessionInbox.plan([item], reach)).toEqual(
          kind === "waiting" ? { _tag: "Empty" } : { _tag: "Promote", items: [item] },
        )
  })

  test("a held notice keeps no other input from its boundary and is not part of it", () => {
    const pending = [waiting("w", "a"), prompt("q", "queue")]
    expect(SessionInbox.plan(pending, "input")).toEqual({ _tag: "Promote", items: [prompt("q", "queue")] })
    expect(SessionInbox.plan(pending, "steer")).toEqual({ _tag: "Parked" })
  })

  test("a child's other news drops its held notice; another child's rides", () => {
    for (const [kind, item] of Object.entries(kinds)) {
      if (kind === "waiting") continue
      const pending = [waiting("wa", "a"), waiting("wb", "b"), item]
      expect(SessionInbox.held(pending, [item], true)).toEqual({
        drop: [waiting("wa", "a")],
        ride: [waiting("wb", "b")],
      })
      expect(SessionInbox.held(pending, [item], false)).toEqual({ drop: [waiting("wa", "a")], ride: [] })
    }
  })

  test("at most the latest notice of a child rides, oldest first, and only with a turn's start", () => {
    const pending = [waiting("a1", "a"), waiting("b1", "b"), waiting("a2", "a"), prompt("p", "steer")]
    expect(SessionInbox.held(pending, [prompt("p", "steer")], true)).toEqual({
      drop: [waiting("a1", "a")],
      ride: [waiting("b1", "b"), waiting("a2", "a")],
    })
    expect(SessionInbox.held(pending, [prompt("p", "steer")], false)).toEqual({ drop: [waiting("a1", "a")], ride: [] })
  })
})
