import { expect, spyOn, test } from "bun:test"
import { sessionActivity, type SessionActivity } from "../../src/util/session"

type Node = { readonly id: string; readonly parentID?: string | null }
type Build = typeof sessionActivity

/**
 * The work of one pass over `sessions`, asking every session's activity: map writes, status reads, and every element
 * of each array a map is handed for the first time. A parent's list rebuilt for each child counts in full each time,
 * whichever way it was copied; one appended to in place counts once.
 */
function work(sessions: readonly Node[]) {
  const seen = new Set<unknown>()
  const set = Map.prototype.set
  let count = 0
  const spy = spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key, value) {
    count++
    if (Array.isArray(value) && !seen.has(value)) {
      seen.add(value)
      count += value.length
    }
    return set.call(this, key, value)
  })
  try {
    const activity = sessionActivity(
      sessions,
      () => {
        count++
        return "idle"
      },
      () => 0,
    )
    for (const session of sessions) activity(session.id)
  } finally {
    spy.mockRestore()
  }
  return count
}

test.each([1_000, 10_000])("one pass over a root with %d children does linear work", (size) => {
  const sessions: Node[] = [
    { id: "root" },
    ...Array.from({ length: size }, (_, index) => ({ id: `child-${index}`, parentID: "root" })),
  ]
  const count = work(sessions)
  expect(count).toBeGreaterThanOrEqual(size)
  expect(count).toBeLessThanOrEqual(4 * size)
})

/** The definition the pass must keep: each parent's list is a fresh copy per child, so no list is ever shared. */
const reference: Build = (sessions, status, runningShells) => {
  const children = new Map<string, string[]>()
  sessions.forEach((session) => {
    if (session.parentID) children.set(session.parentID, [...(children.get(session.parentID) ?? []), session.id])
  })
  const known = new Map<string, SessionActivity | undefined>()
  function of(sessionID: string, path: ReadonlySet<string>): SessionActivity | undefined {
    if (known.has(sessionID)) return known.get(sessionID)
    if (path.has(sessionID)) return undefined
    const inner = new Set([...path, sessionID])
    const activity: SessionActivity | undefined =
      status(sessionID) === "running"
        ? "running"
        : runningShells(sessionID) > 0 ||
            (children.get(sessionID) ?? []).some((child) => of(child, inner) !== undefined)
          ? "waiting"
          : undefined
    known.set(sessionID, activity)
    return activity
  }
  return (sessionID) => of(sessionID, new Set())
}

function random(seed: number) {
  let state = seed
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}

test("random session trees read the same as the definition, in the same order", () => {
  const found = { cycle: 0, missing: 0, running: 0, waiting: 0, idle: 0 }
  for (let seed = 1; seed <= 2_000; seed++) {
    const next = random(seed)
    const size = 1 + next(16)
    // A parent is any session (itself and its own descendants included), one that is not loaded, or none.
    const sessions: Node[] = Array.from({ length: size }, (_, index) => {
      const kind = next(10)
      if (kind === 0) return { id: `s${index}` }
      if (kind === 1) return { id: `s${index}`, parentID: null }
      if (kind === 2) return { id: `s${index}`, parentID: `missing${next(2)}` }
      return { id: `s${index}`, parentID: `s${next(kind < 6 ? size : index + 1)}` }
    })
    const running = new Set(sessions.filter(() => next(8) === 0).map((session) => session.id))
    const shells = new Map(sessions.map((session) => [session.id, next(8) === 0 ? 1 + next(3) : 0]))
    // Answers are kept between asks, so the order asked is part of the case.
    const asked = Array.from({ length: size * 2 }, () => {
      const pick = next(size + 2)
      return pick < size ? `s${pick}` : `missing${pick - size}`
    })
    const run = (build: Build) => {
      const calls: string[] = []
      const activity = build(
        sessions,
        (id) => {
          calls.push(`status ${id}`)
          return running.has(id) ? "running" : "idle"
        },
        (id) => {
          calls.push(`shells ${id}`)
          return shells.get(id) ?? 0
        },
      )
      return { answers: asked.map((id) => [id, activity(id)]), calls }
    }
    const actual = run(sessionActivity)
    expect({ seed, ...actual }).toEqual({ seed, ...run(reference) })

    const parents = new Map(sessions.map((session) => [session.id, session.parentID]))
    for (const session of sessions) {
      if (session.parentID?.startsWith("missing")) found.missing++
      let above = session.parentID
      for (let step = 0; step < size && above && above !== session.id; step++) above = parents.get(above)
      if (above === session.id) found.cycle++
    }
    for (const [, answer] of actual.answers) found[(answer ?? "idle") as "running" | "waiting" | "idle"]++
  }
  // The generator reached every kind of case.
  for (const count of Object.values(found)) expect(count).toBeGreaterThan(100)
})
