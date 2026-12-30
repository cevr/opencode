/** @jsxImportSource @opentui/solid */
// A streamed token asks the session's rows whether its part is placed. That must cost the same in a long transcript as
// in a short one, and place the same rows as scanning all of them does.
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import type { OpenCodeEvent } from "@opencode/client"
import { createEffect, createRoot } from "solid-js"
import { unwrap } from "solid-js/store"
import { ConfigProvider } from "../../../src/config"
import { ClientProvider, useClient } from "../../../src/context/client"
import { DataProvider, useData } from "../../../src/context/data"
import type { ActivityItem, Verbosity } from "../../../src/routes/session/grouping/session"
import { createSessionRows, type SessionRow } from "../../../src/routes/session/rows"
import { createScannedSessionRows } from "../../fixture/scanned-session-rows"
import { createApi, createEventStream, createFetch, directory, json } from "../../fixture/tui-client"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { turn, until } from "../../fixture/turn"

const sessionID = "ses_rows"
const model = { id: "model", providerID: "provider" }
const tokens = { input: 3, output: 2, reasoning: 0, cache: { read: 1, write: 0 } }
const notices: ActivityItem = (message) =>
  message.type === "synthetic" ? { one: "notice", other: "notices" } : undefined

type Mode = { verbosity: Verbosity; activityItem?: ActivityItem; turnTokens?: boolean }
type Step = { type: OpenCodeEvent["type"]; data: Record<string, unknown> }

/** Session rows over a fake server; `send` resolves once the rows have taken the event and what it set off. */
async function mount(mode: Mode, history: unknown[], options: { model?: boolean; older?: unknown[] } = {}) {
  const older = options.older ?? []
  const events = createEventStream()
  let data!: ReturnType<typeof useData>
  const calls = createFetch((url) => {
    if (url.pathname === `/api/session/${sessionID}`)
      return json({
        data: {
          id: sessionID,
          projectID: "proj_test",
          cost: 0,
          tokens,
          time: { created: 0, updated: 0 },
          title: "Rows",
          location: { directory },
        },
      })
    if (url.pathname === `/api/session/${sessionID}/inbox`)
      return json({ data: data?.session.pending.list(sessionID) ?? [] })
    if (url.pathname === `/api/session/${sessionID}/message`) {
      const cursor = url.searchParams.get("cursor")
      const end = Number(cursor ?? older.length)
      const start = cursor ? Math.max(0, end - Number(url.searchParams.get("limit"))) : end
      return json({
        data: (cursor ? older.slice(start, end) : history).toReversed(),
        cursor: start > 0 ? { next: String(start) } : {},
      })
    }
  }, events)
  const config = createTuiResolvedConfig({
    session: { verbosity: mode.verbosity },
    debug: { turn_tokens: mode.turnTokens ?? false },
  })
  let client!: ReturnType<typeof useClient>
  let rows!: ReturnType<typeof createSessionRows>
  let scanned: (() => SessionRow[]) | undefined
  let synced = false
  let seen = 0
  let onSeen = () => {}

  function Probe() {
    data = useData()
    client = useClient()
    rows = createSessionRows(
      () => sessionID,
      () => (synced = true),
      undefined,
      () => mode.activityItem,
    )
    if (options.model)
      scanned = createScannedSessionRows(
        () => sessionID,
        () => mode.activityItem,
      )
    data.listen(({ details }) => {
      if (!("created" in details)) return
      onSeen()
      seen++
    })
    return <box />
  }
  const app = await testRender(() => (
    <TestTuiContexts>
      <ClientProvider api={createApi(calls.fetch)}>
        <ConfigProvider config={config}>
          <DataProvider directory={process.cwd()}>
            <Probe />
          </DataProvider>
        </ConfigProvider>
      </ClientProvider>
    </TestTuiContexts>
  ))
  await until(() => client.connection.status() === "connected" && synced)
  await data.session.sync(sessionID)
  await turn()

  let sent = 0
  const send = async (step: Step) => {
    const at = ++sent
    const target = seen + 1
    events.emit({
      id: `evt_${String(at).padStart(6, "0")}`,
      created: at,
      durable: { aggregateID: sessionID, seq: at, version: 1 },
      location: { directory },
      type: step.type,
      data: { sessionID, ...step.data },
    } as OpenCodeEvent)
    await until(() => seen >= target)
    await turn()
  }
  return {
    data,
    rows,
    send,
    scanned: () => scanned!(),
    onSeen: (fn: () => void) => (onSeen = fn),
    [Symbol.dispose]: () => app.renderer.destroy(),
  }
}

/** Counts each row whose `type` is read: nothing can ask a row what it holds without reading that. */
function countVisits(rows: SessionRow[]) {
  const visited = new Set<number>()
  let reads = 0
  unwrap(rows).forEach((row, index) => {
    const type = row.type
    Object.defineProperty(row, "type", {
      configurable: true,
      enumerable: true,
      get() {
        visited.add(index)
        reads++
        return type
      },
    })
  })
  return () => {
    const result = { rows: visited.size, reads }
    visited.clear()
    reads = 0
    return result
  }
}

const prompt = (id: string, delivery: "steer" | "queue"): Step => ({
  type: "session.inbox.enqueued",
  data: { inboxID: id, item: { type: "user", delivery, payload: { text: id } } },
})
const text = (assistantMessageID: string, ordinal: number): Step => ({
  type: "session.text.delta",
  data: { assistantMessageID, ordinal, delta: "word " },
})

/** The rows each kind of streamed event visits in a transcript of `parts` parts, half of them text and half calls. */
async function visits(mode: Mode, parts: number) {
  const content = Array.from({ length: parts }, (_, index) =>
    index % 2 === 0
      ? { type: "text", text: `Answer ${index}` }
      : {
          type: "tool",
          id: `call_${index}`,
          name: "shell",
          time: { created: 1, completed: 1 },
          state: { status: "completed", input: {}, content: [], metadata: {} },
        },
  )
  using session = await mount(mode, [
    { id: "msg_0", type: "user", text: "Start", time: { created: 1 } },
    { id: "msg_1", type: "assistant", agent: "build", model, time: { created: 1 }, content },
  ])
  expect(session.rows.length).toBeGreaterThan(parts)
  const last = parts / 2 - 1
  const measure = async (step: Step) => {
    const taken = countVisits(session.rows)
    await session.send(step)
    return taken()
  }
  const placed = await measure(text("msg_1", last))
  const fresh = await measure(text("msg_1", last + 1))
  const thought = await measure({
    type: "session.reasoning.delta",
    data: { assistantMessageID: "msg_1", ordinal: 0, delta: "Hm" },
  })
  const thoughtEnded = await measure({
    type: "session.reasoning.ended",
    data: { assistantMessageID: "msg_1", ordinal: 0, text: "Hm" },
  })
  await session.send(prompt("msg_9", "steer"))
  const placedBeforeQueue = await measure(text("msg_1", last + 1))
  const freshBeforeQueue = await measure(text("msg_1", last + 2))
  expect(session.rows.at(-1)).toMatchObject({ type: "message", messageID: "msg_9" })
  expect(session.rows.at(-2)).toMatchObject({ type: "part", ref: { messageID: "msg_1", partID: `text:${last + 2}` } })
  return { placed, fresh, thought, thoughtEnded, placedBeforeQueue, freshBeforeQueue }
}

for (const verbosity of ["low", "medium"] as const)
  test(`a streamed part visits as many rows at 20,000 parts as at 2,000 (${verbosity})`, async () => {
    const small = await visits({ verbosity }, 2_000)
    const large = await visits({ verbosity }, 20_000)
    expect(large).toEqual(small)
    expect(large.placed).toEqual({ rows: 0, reads: 0 })
    for (const visit of Object.values(large)) expect(visit.reads).toBeLessThanOrEqual(16)
  })

/** Mulberry32: a seeded sequence, so a failure names the run that reproduces it. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const plain = (rows: readonly SessionRow[]) =>
  JSON.parse(JSON.stringify(rows, (key, value) => (key === "key" ? undefined : value))) as SessionRow[]

const modes: Record<string, Mode> = {
  low: { verbosity: "low" },
  "low with notices": { verbosity: "low", activityItem: notices },
  medium: { verbosity: "medium" },
  "high with turn tokens": { verbosity: "high", turnTokens: true },
}
const SEEDS = Number(process.env.ROWS_SEEDS ?? 2)
const STEPS = 150

for (const [name, mode] of Object.entries(modes))
  test(`random appends, updates and removals place the rows a full scan places (${name})`, async () => {
    let appended = 0
    let removed = 0
    let beforeQueue = 0
    for (let seed = 1; seed <= SEEDS; seed++) {
      const next = random(seed)
      const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)]!
      using session = await mount(
        mode,
        [
          { id: "msg_000", type: "user", text: "Start", time: { created: 1 } },
          { id: "msg_001", type: "assistant", agent: "build", model, time: { created: 1 }, content: [] },
        ],
        { model: true },
      )
      const trail: string[] = []
      const compare = (when: string) => {
        const actual = plain(unwrap(session.rows))
        const expected = plain(session.scanned())
        if (!Bun.deepEquals(actual, expected))
          expect({ seed, when, trail: trail.slice(-12), rows: actual }).toEqual({
            seed,
            when,
            trail: trail.slice(-12),
            rows: expected,
          })
        return actual
      }
      let before = compare("mounted")
      // The rows right after the event, before a rebuild it queued, then the settled ones.
      session.onSeen(() => compare("live"))

      let id = 1
      const fresh = () => `msg_${String(++id).padStart(3, "0")}`
      let assistant = "msg_001"
      const assistants = [assistant]
      const ordinals = new Map<string, { text: number; reasoning: number; calls: string[] }>()
      const ordinal = (messageID: string) => {
        const known = ordinals.get(messageID) ?? { text: 0, reasoning: 0, calls: [] }
        ordinals.set(messageID, known)
        return known
      }
      // Mostly the message being written; sometimes an earlier one, whose part is far from the end.
      const target = () => (next() < 0.85 ? assistant : pick(assistants))
      const reasoning = (type: "session.reasoning.delta" | "session.reasoning.ended", open: boolean): Step => {
        const messageID = target()
        const at = ordinal(messageID)
        if (open || at.reasoning === 0) at.reasoning++
        const data = { assistantMessageID: messageID, ordinal: Math.floor(next() * at.reasoning) }
        if (type === "session.reasoning.delta") return { type, data: { ...data, delta: pick(["Hm ", " "]) } }
        return { type, data: { ...data, text: "Hm", ...(next() < 0.3 ? { partial: true } : {}) } }
      }
      const pending = () => session.data.session.pending.list(sessionID)
      const steps: (() => Step | undefined)[] = [
        () => {
          const messageID = target()
          const at = ordinal(messageID)
          return text(messageID, next() < 0.4 ? at.text++ : Math.floor(next() * (at.text + 1)))
        },
        () => reasoning("session.reasoning.delta", next() < 0.4),
        () => reasoning("session.reasoning.ended", false),
        () => {
          const messageID = target()
          const { calls } = ordinal(messageID)
          const call = calls.length && next() < 0.2 ? pick(calls) : `call_${id++}`
          calls.push(call)
          return {
            type: "session.tool.input.started",
            data: { assistantMessageID: messageID, id: call, name: pick(["read", "grep", "shell", "question"]) },
          }
        },
        () => {
          if (next() < 0.7) assistants.push((assistant = fresh()))
          return {
            type: "session.step.started",
            data: { started: 1, assistantMessageID: assistant, agent: "build", model },
          }
        },
        () => ({
          type: "session.step.ended",
          data: { assistantMessageID: assistant, finish: pick(["stop", "tool-calls"]), cost: 0, tokens },
        }),
        () => prompt(fresh(), pick(["steer", "queue"])),
        () => ({
          type: "session.inbox.enqueued",
          data: {
            inboxID: fresh(),
            item: { type: "synthetic", delivery: "steer", payload: { text: "n", description: "Notice" } },
          },
        }),
        () => ({
          type: "session.inbox.enqueued",
          data: { inboxID: fresh(), item: { type: "compaction", delivery: "queue", payload: {} } },
        }),
        () => {
          const item = pending()[0]
          if (!item) return
          if (item.type === "compaction")
            return { type: "session.compaction.started", data: { reason: "manual", inputID: item.id } }
          return { type: "session.inbox.delivered", data: { inboxID: item.id } }
        },
        () =>
          pending().length ? { type: "session.inbox.cancelled", data: { inboxID: pick(pending()).id } } : undefined,
        () => ({ type: "session.compaction.started", data: { reason: "auto" } }),
        () => ({ type: "session.compaction.ended", data: { reason: "auto", text: "Summary" } }),
        () => ({ type: "session.synthetic", data: { text: "n", description: "Notice" } }),
        () => ({ type: "session.agent.selected", data: { agent: "plan" } }),
        () => {
          const { calls } = ordinal(assistant)
          if (!calls.length) return
          const source = { type: "tool", messageID: assistant, id: pick(calls) }
          return { type: "permission.asked", data: { id: `per_${id++}`, action: "edit", resources: [], source } }
        },
        () => {
          const request = session.data.session.permission.list(sessionID)?.[0]
          return request && { type: "permission.replied", data: { requestID: request.id, reply: "once" } }
        },
        () => ({ type: "session.revert.staged", data: { revert: { messageID: pick(assistants) } } }),
        () => ({ type: "session.revert.cleared", data: {} }),
        () => {
          const boundary = session.data.session.get(sessionID)?.revert?.messageID
          return boundary ? { type: "session.revert.committed", data: { to: boundary } } : undefined
        },
      ]
      for (let count = 0; count < STEPS; count++) {
        // Streaming is most of what a session does.
        const step = (next() < 0.6 ? pick(steps.slice(0, 4)) : pick(steps))()
        if (!step) continue
        trail.push(JSON.stringify(step))
        await session.send(step)
        const after = compare("settled")
        if (after.length > before.length) {
          appended++
          if (step.type === "session.text.delta" && after.at(-1)?.type !== "part") beforeQueue++
        }
        if (after.length < before.length) removed++
        before = after
      }
    }
    // The sequences reach what they are for.
    expect(appended).toBeGreaterThan(SEEDS * 10)
    expect(removed).toBeGreaterThan(SEEDS)
    expect(beforeQueue).toBeGreaterThan(SEEDS)
  }, 60_000)

type Picker = { next: () => number; pick: <T>(items: readonly T[]) => T }
function picker(seed: number): Picker {
  const next = random(seed)
  return { next, pick: (items) => items[Math.floor(next() * items.length)]! }
}

/** `count` settled messages of every kind the rows tell apart, from `first` on. */
function settledHistory({ next, pick }: Picker, first: number, count: number, idle: boolean) {
  return Array.from({ length: count }, (_, index) => {
    const id = `msg_${String(first + index).padStart(6, "0")}`
    const time = { created: first + index }
    const kind = next()
    if (kind < 0.12) return { id, type: "user", text: `Prompt ${id}`, time }
    if (kind < 0.2) return { id, type: "synthetic", text: "n", description: "Notice", time }
    if (kind < 0.25)
      return {
        id,
        type: "synthetic",
        text: "n",
        description: "Loaded",
        metadata: { instruction: { paths: [id] } },
        time,
      }
    if (kind < 0.28) return { id, type: "synthetic", text: "n", time }
    if (kind < 0.32 && idle) return { id, type: "idle", outcome: "succeeded", time }
    if (kind < 0.35 && idle)
      return { id, type: "idle", outcome: "failed", error: { type: "unknown", message: pick(["a", "b"]) }, time }
    if (kind < 0.38) return { id, type: "compaction", status: "completed", reason: "auto", summary: "Summary", time }
    const failed = next() < 0.1
    return {
      id,
      type: "assistant",
      agent: "build",
      model,
      tokens,
      finish: pick(["stop", "tool-calls", "tool-calls", "tool-calls"]),
      ...(failed ? { error: { type: "unknown", message: pick(["a", "b"]) } } : {}),
      time: { ...time, completed: time.created },
      content: Array.from({ length: Math.floor(next() * 4) }, (_, part) => {
        const type = next()
        if (type < 0.25) return { type: "text", text: "Answer" }
        if (type < 0.5) return { type: "reasoning", text: "Thought", time: { created: 1, completed: 1 } }
        return {
          type: "tool",
          id: `call_${id}_${part}`,
          name: pick(["read", "grep", "shell", "shell", "question"]),
          time: { created: 1, completed: 1 },
          state: { status: "completed", input: {}, content: [], metadata: {} },
        }
      }),
    }
  })
}

const HISTORY_SEEDS = Number(process.env.ROWS_SEEDS ?? 3)
for (const [name, mode] of Object.entries(modes))
  test(`older pages, new events and compactions show the rows a full recomputation gives (${name})`, async () => {
    let loads = 0
    for (let seed = 1; seed <= HISTORY_SEEDS; seed++) {
      const random = picker(seed)
      const { next, pick } = random
      // Without idle markers in the newest messages, an older page may bring the first one.
      const older = settledHistory(random, 1, 330, seed % 3 !== 0)
      const history = settledHistory(random, 1_000, 90, seed % 2 === 0)
      using session = await mount(mode, history, { model: true, older })
      const trail: string[] = []
      const compare = () => {
        const actual = plain(unwrap(session.rows))
        const expected = plain(session.scanned())
        if (Bun.deepEquals(actual, expected)) return
        const at = actual.findIndex((row, index) => !Bun.deepEquals(row, expected[index]))
        expect({ seed, trail, at, rows: actual.slice(at, at + 3) }).toEqual({
          seed,
          trail,
          at,
          rows: expected.slice(at, at + 3),
        })
        throw new Error("The rows end early")
      }
      compare()
      let id = 2_000
      const fresh = () => `msg_${String(++id).padStart(6, "0")}`
      let assistant = fresh()
      let ordinal = 0
      const calls: string[] = []
      const messages = () => session.data.session.message
      const steps: (() => Step | undefined)[] = [
        () => text(assistant, ordinal++),
        () => {
          const call = `call_${id++}`
          calls.push(call)
          return {
            type: "session.tool.input.started",
            data: { assistantMessageID: assistant, id: call, name: pick(["read", "shell", "question"]) },
          }
        },
        () => {
          assistant = fresh()
          ordinal = 0
          calls.length = 0
          return {
            type: "session.step.started",
            data: { started: 1, assistantMessageID: assistant, agent: "build", model },
          }
        },
        () => ({
          type: "session.step.ended",
          data: { assistantMessageID: assistant, finish: pick(["stop", "tool-calls"]), cost: 0, tokens },
        }),
        () => prompt(fresh(), pick(["steer", "queue"])),
        () => {
          const item = session.data.session.pending.list(sessionID)[0]
          return item && { type: "session.inbox.delivered", data: { inboxID: item.id } }
        },
        () => {
          const item = session.data.session.pending.list(sessionID)[0]
          return item && { type: "session.inbox.cancelled", data: { inboxID: item.id } }
        },
        () => ({ type: "session.synthetic", data: { text: "n", description: "Notice" } }),
        () => ({ type: "session.compaction.started", data: { reason: "auto" } }),
        () => ({ type: "session.compaction.ended", data: { reason: "auto", text: "Summary" } }),
        () => {
          if (!calls.length) return
          const source = { type: "tool", messageID: assistant, id: pick(calls) }
          return { type: "permission.asked", data: { id: `per_${id++}`, action: "edit", resources: [], source } }
        },
        () => {
          const request = session.data.session.permission.list(sessionID)?.[0]
          return request && { type: "permission.replied", data: { requestID: request.id, reply: "once" } }
        },
      ]
      await session.send(steps[2]!()!)
      for (let count = 0; count < 120 && messages().more(sessionID); count++) {
        if (next() < 0.2) {
          trail.push("older page")
          const before = new Map(
            plain(unwrap(session.rows)).map((row, at) => [JSON.stringify(row), unwrap(session.rows)[at]]),
          )
          await messages().loadMore(sessionID)
          await turn()
          compare()
          // A row that says the same stays the same object, so nothing the reader sees is built again.
          plain(unwrap(session.rows)).forEach((row, at) => {
            const kept = before.get(JSON.stringify(row))
            if (kept) expect(unwrap(session.rows)[at]).toBe(kept)
          })
          loads++
          continue
        }
        const step = pick(steps)()
        if (!step) continue
        trail.push(JSON.stringify(step))
        await session.send(step)
        compare()
      }
    }
    expect(loads).toBeGreaterThan(HISTORY_SEEDS * 8)
  }, 60_000)

/** What one older page costs the rows of a session with `loaded` messages, and what ten more cost with loads asked all along. */
async function pageCost(mode: Mode, loaded: number) {
  // Turns of 4 messages: a prompt, a step of work, an answer, an idle marker.
  const history = Array.from({ length: loaded + 240 }, (_, index) => {
    const id = `msg_${String(index).padStart(6, "0")}`
    const time = { created: index }
    if (index % 4 === 0) return { id, type: "user", text: "Prompt", time }
    if (index % 4 === 3) return { id, type: "idle", outcome: "succeeded", time }
    const work = {
      type: "tool",
      id: `call_${index}`,
      name: "shell",
      time: { created: 1, completed: 1 },
      state: { status: "completed", input: {}, content: [], metadata: {} },
    }
    return {
      id,
      type: "assistant",
      agent: "build",
      model,
      tokens,
      finish: index % 4 === 1 ? "tool-calls" : "stop",
      time: { ...time, completed: index },
      content: index % 4 === 1 ? [work] : [{ type: "text", text: "Answer" }],
    }
  })
  using session = await mount(mode, history.slice(240), { older: history.slice(0, 240) })
  const messages = session.data.session.message
  expect(session.rows.length).toBeGreaterThan(loaded / 4)
  // One effect reads each loaded message, as each mounted row does.
  let reads = 0
  const dispose = createRoot((dispose) => {
    history.slice(240).forEach((item) =>
      createEffect(() => {
        messages.get(sessionID, item.id)
        reads++
      }),
    )
    return dispose
  })
  const visited = new Set<string>()
  unwrap(messages.list(sessionID)).forEach((item) => {
    const type = item.type
    const key = item.id
    Object.defineProperty(item, "type", {
      configurable: true,
      enumerable: true,
      get() {
        visited.add(key)
        return type
      },
    })
  })
  const rows = countVisits(session.rows)
  const taken = () => {
    const cost = { messages: visited.size, rows: rows().rows, reads }
    visited.clear()
    reads = 0
    return cost
  }
  taken()
  await messages.loadMore(sessionID)
  await turn()
  const one = taken()
  for (let page = 0; page < 10; page++) {
    await Promise.all(Array.from({ length: 30 }, () => messages.loadMore(sessionID)))
    await turn()
  }
  const ten = taken()
  expect(messages.list(sessionID)).toHaveLength(loaded + 220)
  dispose()
  return { one, ten }
}

// The loaded messages and rows an older page may join: a run of 64 of each list, and the part of the rows it changes.
const JOINED = 128
for (const loaded of [2_000, 20_000])
  for (const [name, mode] of Object.entries(modes))
    test(`an older page visits only what it joins, with ${loaded} messages loaded (${name})`, async () => {
      const { one, ten } = await pageCost(mode, loaded)
      // No reader of a loaded message runs again.
      expect({ one: one.reads, ten: ten.reads }).toEqual({ one: 0, ten: 0 })
      expect(one.messages).toBeLessThanOrEqual(JOINED)
      expect(one.rows).toBeLessThanOrEqual(JOINED)
      // Ten pages with 30 loads asked during each cost ten pages.
      expect(ten.messages).toBeLessThanOrEqual(10 * JOINED)
      expect(ten.rows).toBeLessThanOrEqual(10 * JOINED)
    }, 60_000)
