import { afterEach, expect, jest, test } from "bun:test"
import type { OpenCodeEvent } from "@opencode/client"
import { createData, createSessionRetention } from "@opencode/client/solid"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { batch, createMemo, createRoot, createSignal } from "solid-js"
import { createReferenceRetention } from "../fixture/session-retention-reference"
import { createApi, createFetch, directory } from "../fixture/tui-client"

afterEach(() => {
  jest.useRealTimers()
})

type Info = { id: string; parentID?: string; updated: number; idle?: number }

function world(
  create: typeof createReferenceRetention | typeof createSessionRetention,
  options: { limit: number; after?: number; current?: string; keep?: string[]; start?: Info[]; loaded?: string[] },
) {
  return createRoot((dispose) => {
    const events = createGlobalEmitter<{ [Type in OpenCodeEvent["type"]]: Extract<OpenCodeEvent, { type: Type }> }>()
    const api = createApi(createFetch(() => undefined).fetch)
    const data = createData({ api: () => api, event: events, directory })
    const [current, setCurrent] = createSignal(options.current)
    const [keep, setKeep] = createSignal(options.keep ?? [])
    const [working, setWorking] = createSignal<ReadonlySet<string>>(new Set())
    // The tabs' activity: one memo over every session, a new reader on each change.
    const activity = createMemo(() => {
      data.session.list()
      const ids = working()
      return (id: string) => ids.has(id)
    })
    let evictions: string[] = []
    let visits = new Map<string, number>()
    const visit = (id: string) => visits.set(id, (visits.get(id) ?? 0) + 1)
    let messages = 0

    const remember = (info: Info) =>
      data.session.remember({
        id: info.id,
        parentID: info.parentID,
        projectID: "project",
        location: { directory },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 0, updated: info.updated, ...(info.idle === undefined ? {} : { idle: info.idle }) },
      })
    const step = (sessionID: string) => {
      messages++
      events.emit("session.step.started", {
        id: `evt_${messages}`,
        created: messages,
        type: "session.step.started",
        durable: { aggregateID: sessionID, seq: messages, version: 1 },
        data: {
          sessionID,
          assistantMessageID: `msg_${messages}`,
          agent: "build",
          model: { providerID: "openai", id: "gpt-5" },
          started: messages,
        },
      })
    }
    batch(() => {
      options.start?.forEach(remember)
      options.loaded?.forEach(step)
    })

    // Every read of a session goes through here, whichever way the pass reaches it.
    const get = data.session.get
    const session = {
      ...data.session,
      list: () =>
        new Proxy(data.session.list(), {
          get(target, key) {
            const value = target[key as keyof typeof target]
            if (typeof key === "string" && /^\d+$/.test(key) && target[Number(key)]) visit(target[Number(key)]!.id)
            return value
          },
        }),
      get: (id: string) => (visit(id), get(id)),
      root: (id: string) => (visit(id), data.session.root(id)),
      status: (id: string) => (visit(id), data.session.status(id)),
      evict: (id: string) => {
        evictions.push(`family ${id}`)
        data.session.evict(id)
      },
      message: {
        list: (id: string) => (visit(id), data.session.message.list(id)),
        evict: (id: string) => {
          evictions.push(`session ${id}`)
          data.session.message.evict(id)
        },
      },
    }
    create({
      session,
      current,
      keep,
      limit: options.limit,
      idle:
        options.after === undefined
          ? undefined
          : { after: options.after, working: (id) => (visit(id), activity()(id)), now: Date.now },
    })
    return {
      dispose,
      data,
      remember,
      step,
      setCurrent,
      setKeep,
      setWorking,
      /** What the last events evicted. The order within one pass has no effect: each eviction drops its own rows. */
      evicted: () => evictions.splice(0).toSorted(),
      visits: () => {
        const result = { sessions: visits.size, reads: visits.values().reduce((sum, value) => sum + value, 0) }
        visits = new Map()
        return result
      },
    }
  })
}

type World = ReturnType<typeof world>

// mulberry32: a failing seed replays.
function random(seed: number) {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

test("random sessions opening, ending, being viewed and aging keep and drop what the list-walking pass did", () => {
  jest.useFakeTimers()
  const totals = { family: 0, session: 0, kept: 0 }
  for (let seed = 1; seed <= 300; seed++) {
    jest.setSystemTime(1_000_000)
    const next = random(seed)
    const below = (limit: number) => Math.floor(next() * limit)
    const options = { limit: below(3), after: seed % 5 === 0 ? undefined : 100 }
    const worlds = [world(createReferenceRetention, options), world(createSessionRetention, options)] as const
    const both = (apply: (world: World) => void) => worlds.forEach(apply)
    const infos = new Map<string, Info>()
    const working = new Set<string>()
    const log: string[] = []
    let opened = 0
    const pick = () => [...infos.keys()][below(infos.size)]!
    const open = () => {
      const id = `s${opened++}`
      const parentID = infos.size > 0 && next() < 0.75 ? pick() : next() < 0.1 ? `s${opened + below(4)}` : undefined
      // A parent may be listed after its children, but no session is its own ancestor.
      const ancestors = new Set<string>()
      for (let up = parentID; up !== undefined && !ancestors.has(up); up = infos.get(up)?.parentID) ancestors.add(up)
      return { id, parentID: ancestors.has(id) ? undefined : parentID, updated: Date.now() }
    }
    const act = (): [string, (world: World) => void] => {
      if (infos.size === 0 || next() < 0.18) {
        const info = open()
        infos.set(info.id, info)
        return [`open ${info.id} under ${info.parentID}`, (item) => item.remember(info)]
      }
      const id = pick()
      const info = infos.get(id)!
      const kind = below(11)
      if (kind === 0) return [`view ${id}`, (item) => item.setCurrent(id)]
      if (kind === 1) return ["leave", (item) => item.setCurrent(undefined)]
      if (kind === 2) {
        const ids = Array.from({ length: below(3) }, pick)
        return [`keep ${ids}`, (item) => item.setKeep(ids)]
      }
      if (kind === 3) return [`start ${id}`, (item) => item.data.session.setStatus(id, "running")]
      if (kind === 4 || kind === 5) {
        const ended = { ...info, updated: Date.now(), idle: Date.now() - below(150) }
        infos.set(id, ended)
        return [
          `end ${id} idle ${ended.idle}`,
          (item) => {
            item.data.session.setStatus(id, "idle")
            item.remember(ended)
          },
        ]
      }
      if (kind === 6) {
        const touched = { ...info, updated: next() < 0.5 ? info.updated : Date.now() + 1 }
        infos.set(id, touched)
        return [`update ${id}`, (item) => item.remember(touched)]
      }
      if (kind === 7) {
        if (!working.delete(id)) working.add(id)
        const ids = new Set(working)
        return [`working ${[...ids]}`, (item) => item.setWorking(ids)]
      }
      if (kind === 8 && next() < 0.4) {
        infos.delete(id)
        return [`delete ${id}`, (item) => item.data.session.forget(id)]
      }
      return [`step ${id}`, (item) => item.step(id)]
    }
    const check = () => {
      const [old, now] = worlds.map((item) => ({
        evicted: item.evicted(),
        rows: Object.fromEntries([...infos.keys()].map((id) => [id, item.data.session.message.list(id).length])),
      }))
      if (!Bun.deepEquals(old, now)) throw new Error(`seed ${seed}\n${log.join("\n")}\n${JSON.stringify({ old, now })}`)
      old!.evicted.forEach((entry) => (entry.startsWith("family") ? totals.family++ : totals.session++))
      totals.kept += Object.values(old!.rows).filter((rows) => rows > 0).length
    }
    for (let round = 0; round < 80; round++) {
      if (next() < 0.25) {
        const time = 1 + below(90)
        log.push(`age ${time}`)
        jest.advanceTimersByTime(time)
      } else if (next() < 0.15) {
        const steps = [act(), act(), act()]
        log.push(`batch ${steps.map(([label]) => label).join(" + ")}`)
        both((item) => batch(() => steps.forEach(([, apply]) => apply(item))))
      } else {
        const [label, apply] = act()
        log.push(label)
        both(apply)
      }
      check()
    }
    both((item) => item.dispose())
  }
  // The sequences reach each decision, not only the empty ones.
  expect(totals.family).toBeGreaterThan(500)
  expect(totals.session).toBeGreaterThan(200)
  expect(totals.kept).toBeGreaterThan(5_000)
})

const events: Record<string, (world: World) => void> = {
  "a child's metadata changes": (item) =>
    item.remember({ id: "child7", parentID: "root", updated: 2_000, idle: 999_999 }),
  "a child starts": (item) => item.data.session.setStatus("child7", "running"),
  "a child ends": (item) => {
    item.data.session.setStatus("child7", "idle")
    item.remember({ id: "child7", parentID: "root", updated: 3_000, idle: 1_000_000 })
  },
  "a child is opened": (item) => item.remember({ id: "new", parentID: "root", updated: 4_000 }),
  "a child is deleted": (item) => item.data.session.forget("new"),
  "a child's transcript grows": (item) => item.step("child8"),
  "a child starts to wait on its own work": (item) => item.setWorking(new Set(["child8"])),
  "a child is viewed": (item) => item.setCurrent("child9"),
}

function visits(size: number, loaded: boolean) {
  jest.useFakeTimers()
  jest.setSystemTime(1_000_000)
  const start: Info[] = [
    { id: "root", updated: 1_000 },
    ...Array.from({ length: size - 1 }, (_, index) => ({
      id: `child${index}`,
      parentID: "root",
      updated: 1_000,
      idle: 990_000 + index,
    })),
  ]
  const item = world(createSessionRetention, {
    limit: 3,
    after: 60_000,
    current: "root",
    start,
    loaded: loaded ? start.map((info) => info.id) : [],
  })
  item.visits()
  const result = Object.fromEntries(
    Object.entries(events).map(([name, apply]) => {
      apply(item)
      return [name, item.visits()]
    }),
  )
  item.dispose()
  return result
}

test.each([
  ["no transcript loaded", false],
  ["every transcript loaded", true],
])("one session's event visits as many sessions with 2,000 listed as with 100, %s", (_, loaded) => {
  const small = visits(100, loaded)
  expect(visits(2_000, loaded)).toEqual(small)
  expect(Math.max(...Object.values(small).map((item) => item.sessions))).toBeLessThanOrEqual(5)
  // The counter sees the pass: an event that runs it reads at least one session.
  expect(small["a child's metadata changes"]!.reads).toBeGreaterThan(0)
})
