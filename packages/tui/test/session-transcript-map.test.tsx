import { rgbToHex } from "@opentui/core"
import { expect, test } from "bun:test"
import type { SessionMessageInfo, SessionOutlineEntry } from "@opencode/client"
import { SessionOutline } from "@opencode/core/session/outline"
import { createAppFixture } from "./fixture/app"
import { copyPlugin } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"
import { waitForHighlightedFrame } from "./fixture/frame"

const session = {
  id: "ses_transcript_map",
  title: "Map fixture",
  projectID: "project",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const TURNS = 300
// Overnight work: a turn every five minutes from 22:00, so the session spans three days.
const start = new Date(2026, 10, 16, 22, 0).getTime()
const topic = (turn: number) => `topic-${String(turn).padStart(3, "0")}`
const id = (turn: number, role: number) => `msg_${String(turn).padStart(6, "0")}_${role}`
/** A step's work: two thoughts and three finished tool calls. */
const work = (turn: number, step: number) => [
  { type: "reasoning" as const, text: "Weighing it" },
  ...[0, 1, 2].map((call) => ({
    type: "tool" as const,
    id: `call_${turn}_${step}_${call}`,
    name: "shell",
    time: { created: start + turn * 300_000 + 1100, completed: start + turn * 300_000 + 1200 },
    state: {
      status: "completed" as const,
      input: { command: `echo ${call}` },
      content: [{ type: "text" as const, text: `${call}` }] as [{ type: "text"; text: string }],
      metadata: {},
    },
  })),
  { type: "reasoning" as const, text: "Settled" },
]
/**
 * The session: a prompt and its answer each turn. With `notices`, every tenth turn and the session's end are followed
 * by a notice queued at the session's start, which keeps the id it was made with (the oldest) though it arrives late.
 * Each answer is `steps` steps of work.
 */
function sessionData(notices = false, steps = 1) {
  const messages: SessionMessageInfo[] = Array.from({ length: TURNS }, (_, turn) => [
    {
      type: "user" as const,
      id: id(turn, 0),
      text: `Look into ${topic(turn)}`,
      time: { created: start + turn * 300_000 },
    },
    ...Array.from({ length: steps }, (_, step) => ({
      type: "assistant" as const,
      id: id(turn, step + 1),
      agent: "build",
      model: { providerID: "fixture", id: "fixture" },
      finish: "stop" as const,
      time: { created: start + turn * 300_000 + 1000, completed: start + turn * 300_000 + 2000 },
      // A run of several steps does work in each: two thoughts and three tools, which the map counts.
      content: [
        ...(steps > 1 ? work(turn, step) : []),
        { type: "text" as const, text: `Answer about ${topic(turn)}. More detail follows.` },
      ],
    })),
    ...(notices && (turn % 10 === 9 || turn === TURNS - 1)
      ? [
          {
            type: "synthetic" as const,
            id: `msg_000000_${turn}`,
            text: "Notice",
            description: `Notice after ${topic(turn)}`,
            metadata: {},
            time: { created: start + turn * 300_000 + 3000 },
          },
        ]
      : []),
  ]).flat()
  // The server's outline: a summary per message, and each answer's work (counts only; its body stays on the server).
  const outline: SessionOutlineEntry[] = messages.map((message) => SessionOutline.entry(message))
  return { messages, outline }
}

async function open(plugin?: string, { messages, outline } = sessionData()) {
  // Older pages wait on the test, so it sees the transcript while they load.
  const release = Promise.withResolvers<void>()
  let older = 0
  // The outline reads the map made: what each asked for, and how many entries it got.
  const outlines: { before?: string; limit?: number; entries: number }[] = []
  // Outline pages wait on the test while it holds them, so it sees the map while they load.
  let held: PromiseWithResolvers<void> | undefined
  const fixture = plugin ? await copyPlugin(plugin) : undefined
  const app = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: session.id },
    config: { animations: false, tabs: { enabled: false }, plugins: fixture ? [fixture.directory] : undefined },
    fetch: async (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/outline`) {
        const before = url.searchParams.get("before") ?? undefined
        const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined
        const end = before ? outline.findIndex((entry) => entry.id === before) : outline.length
        const page = outline.slice(limit === undefined ? 0 : Math.max(0, end - limit), end)
        outlines.push({ before, limit, entries: page.length })
        await held?.promise
        return json({ data: page })
      }
      if (url.pathname === `/api/session/${session.id}/message`) {
        const cursor = url.searchParams.get("cursor")
        const end = Number(cursor ?? messages.length)
        const begin = Math.max(0, end - Number(url.searchParams.get("limit")))
        if (cursor) {
          older++
          await release.promise
        }
        return json({ data: messages.slice(begin, end).toReversed(), cursor: begin ? { next: String(begin) } : {} })
      }
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
    },
  })
  await app.ready
  await waitForHighlightedFrame(app, (frame) => frame.includes(`Answer about ${topic(TURNS - 1)}`))
  await app.waitForVisualIdle({ quietFrames: 3 })
  return {
    app,
    older: () => older,
    outlines: () => outlines,
    release: () => release.resolve(),
    /** Holds the outline's pages until `releaseOutline`. */
    holdOutline: () => void (held = Promise.withResolvers<void>()),
    releaseOutline: () => {
      held?.resolve()
      held = undefined
    },
    async openMap(shown: (frame: string) => boolean = isMap) {
      app.mockInput.pressKey("x", { ctrl: true })
      app.mockInput.pressKey("g")
      await app.waitForFrame(shown)
      await app.waitForVisualIdle({ quietFrames: 3 })
    },
    async [Symbol.asyncDispose]() {
      release.resolve()
      held?.resolve()
      await app[Symbol.asyncDispose]()
      await fixture?.[Symbol.asyncDispose]()
    },
  }
}

/** The transcript's rows as the frame shows them, without the composer and footer below. */
const transcript = (frame: string) => frame.split("\n").slice(0, 20).join("\n")
/** The first topic a frame shows. */
const firstTopic = (frame: string) => /topic-\d{3}/.exec(frame)?.[0]
/** The map is shown: an answer folded to its first sentence, the time it ended beside it (the transcript draws it whole). */
const isMap = (frame: string) => /Answer about topic-\d{3}\. +\d{1,2}:\d\d [AP]M/.test(frame)
const previous = (name: string) => topic(Number(name.slice("topic-".length)) - 1)

type Spans = ReturnType<Awaited<ReturnType<typeof createAppFixture>>["captureSpans"]>["lines"]
/** The span on line `y` holding `text`. */
const spanOf = (lines: Spans, y: number, text: string) => {
  const found = lines[y]?.spans.find((span) => span.text.includes(text))
  if (!found) throw new Error(`no span with ${JSON.stringify(text)} on line ${y}`)
  return found
}
const hex = (color: Parameters<typeof rgbToHex>[0]) => rgbToHex(color)
/** The background of the cell at column `x` of line `y`. */
const cellBg = (lines: Spans, y: number, x: number) => {
  let column = 0
  for (const span of lines[y]!.spans) {
    column += span.width
    if (column > x) return hex(span.bg)
  }
  return undefined
}

test("the map is the transcript with every turn collapsed, in its place and its look; it filters and goes to an old turn", async () => {
  await using view = await open()
  const { app } = view
  const expanded = app.captureCharFrame().split("\n")
  const expandedSpans = app.captureSpans().lines
  await view.openMap()
  const frame = app.captureCharFrame()
  const lines = frame.split("\n")
  const spans = app.captureSpans().lines
  // In the transcript's place: the composer and its footer stay; the transcript's rows are folded away.
  expect(frame).toContain("shift+tab agents")
  expect(frame).not.toContain("More detail follows")
  // No chrome of its own: no title, count or key hints.
  expect(frame).not.toMatch(/Transcript map|\d+ turns|esc back|filters by/)

  const lineOf = (rows: string[], text: string) => rows.findIndex((row) => row.includes(text))
  // A prompt is drawn as the transcript draws one, on one line: the same bar, column, colours and band.
  const prompt = `Look into ${topic(TURNS - 1)}`
  const p = lineOf(lines, prompt)
  const q = lineOf(expanded, prompt)
  expect(p).toBeGreaterThan(-1)
  expect(lines[p]!.indexOf("┃")).toBe(expanded[q]!.indexOf("┃"))
  expect(lines[p]!.indexOf(prompt)).toBe(expanded[q]!.indexOf(prompt))
  expect(hex(spanOf(spans, p, "┃").fg)).toBe(hex(spanOf(expandedSpans, q, "┃").fg))
  expect(hex(spanOf(spans, p, "Look into").fg)).toBe(hex(spanOf(expandedSpans, q, "Look into").fg))
  expect(hex(spanOf(spans, p, "Look into").bg)).toBe(hex(spanOf(expandedSpans, q, "Look into").bg))

  // A run is its first sentence where and as the transcript sets prose, and the time it ended, muted, at the right
  // edge (its work, when it did any, reads `+ N thoughts, M tools` in the same muted colour).
  const answer = `Answer about ${topic(TURNS - 1)}.`
  const a = lineOf(lines, answer)
  const b = lineOf(expanded, answer)
  expect(lines[a]!.indexOf(answer)).toBe(expanded[b]!.indexOf(answer))
  expect(lines[a]).toMatch(new RegExp(`${answer} +10:55 PM [A-Z][A-Za-z+\\-:\\d]* *$`))
  expect(hex(spanOf(spans, a, "Answer about").fg)).toBe(hex(spanOf(expandedSpans, b, "Answer about").fg))
  expect(hex(spanOf(spans, a, "10:55 PM").fg)).not.toBe(hex(spanOf(spans, a, "Answer about").fg))
  // Every time ends on one column, whatever the sentence before it.
  const earlier = lineOf(lines, `Answer about ${topic(TURNS - 2)}.`)
  expect(lines[earlier]!.trimEnd().length).toBe(lines[a]!.trimEnd().length)
  // The rhythm is the transcript's, tighter: a run right under its prompt, a blank line above each prompt.
  expect(a).toBe(p + 1)
  expect(lines[p - 1]!.trim()).toBe("")

  // `/` starts a filter, on a line of its own while it is typed or kept; enter keeps it.
  app.mockInput.pressKey("/")
  await app.mockInput.typeText(topic(7))
  await app.waitForFrame((frame) => frame.includes(`/${topic(7)}`) && frame.includes(`2 of ${TURNS * 2} turns`))
  app.mockInput.pressEnter()
  // Letters move again: k selects the prompt above the answer.
  app.mockInput.pressKey("k")
  await app.renderOnce()
  const filtered = app.captureCharFrame().split("\n")
  const row = lineOf(filtered, `Look into ${topic(7)}`)
  app.mockInput.pressEnter()

  // The turn is pages back: the transcript, back in its place, says so while they load.
  await app.waitForFrame((frame) => frame.includes("Loading earlier messages…") && !isMap(frame))
  expect(view.older()).toBeGreaterThan(0)
  view.release()
  await app.waitForFrame(
    (frame) => frame.includes(`Look into ${topic(7)}`) && frame.includes(`Answer about ${topic(7)}`),
  )
  await app.waitForVisualIdle({ quietFrames: 3 })
  // The turn unfolds where its collapsed row was: its prompt's band starts on that line, its text below.
  const after = app.captureCharFrame().split("\n")
  expectTurnAtTop(after, row, topic(7))
  expect(after.join("\n")).not.toContain(topic(TURNS - 1))
}, 30_000)

/**
 * The chosen turn's start tops the transcript: its prompt's band begins on `row` (the line its collapsed row was on,
 * under the map's day label), only blank lines above it, so neither the turn before nor any of its rows is on screen.
 */
function expectTurnAtTop(after: string[], row: number, name: string) {
  expect(after.slice(0, row).every((line) => line.trim() === "")).toBe(true)
  expect(after[row]!.trim()).toBe("┃")
  expect(after[row + 1]).toContain(`Look into ${name}`)
  expect(firstTopic(transcript(after.join("\n")))).toBe(name)
}

test("leaving the map shows the transcript where it was; enter on the turn it opened at goes to its start", async () => {
  await using view = await open()
  const { app } = view
  const composer = () => app.renderer.currentFocusedEditor?.plainText
  expect(composer()).toBe("")
  // Somewhere up the loaded rows, far enough from the end that the folded turns below fill the screen.
  for (let step = 0; step < 14; step++) {
    await app.mockMouse.scroll(10, 5, "up")
    await app.renderOnce()
  }
  await app.waitForVisualIdle({ quietFrames: 3 })
  const before = transcript(app.captureCharFrame())
  const top = firstTopic(before)
  expect(top).toBeDefined()
  expect(before).not.toContain(`Answer about ${topic(TURNS - 1)}`)
  // The wheel may have asked for an older page on the way; the map asks for none.
  const loaded = view.older()

  // The turn at the transcript's top keeps its line as the transcript folds: the line its rows start on (the top
  // line when its start has scrolled out above) holds its collapsed row, and it is the one selected. It is the first
  // topic shown, or the answer above it whose start had scrolled out.
  const start = before.split("\n").findIndex((line) => line.trim() !== "")
  await view.openMap()
  const folded = app.captureCharFrame().split("\n")
  const opened = firstTopic(folded[start]!)!
  expect([top, previous(top!)]).toContain(opened)
  expect(folded.slice(0, start).every((line) => line.trim() === "")).toBe(true)
  const spans = app.captureSpans().lines
  // Selection is the row's own subtle background, set against a row of the same kind.
  const kind = folded[start]!.includes("Look into") ? "Look into" : "Answer about"
  const plain = folded.findIndex((line, index) => index > start && line.includes(kind))
  expect(cellBg(spans, start, folded[start]!.indexOf(opened))).not.toBe(
    cellBg(spans, plain, folded[plain]!.indexOf("topic-")),
  )

  // Esc: back where it was, though the map moved.
  app.mockInput.pressKey("\x1b[5~") // PgUp
  app.mockInput.pressKey("g")
  await app.waitForFrame((frame) => frame.includes(topic(0)))
  // The first turn is the session's start, under its day's dim, centred label.
  const first = app.captureCharFrame().split("\n")
  const day = first.findIndex((line) => line.includes("Mon Nov 16"))
  expect(day).toBeGreaterThan(-1)
  expect(first[day]!.trim()).toBe("Mon Nov 16")
  const left = first[day]!.indexOf("Mon")
  const right = first[day]!.trimEnd().length
  expect(Math.abs(left - (100 - right))).toBeLessThanOrEqual(6)
  expect(first[day + 1]).toContain(`Look into ${topic(0)}`)
  // The session's own chords are off in the map (undo, copy, a chord's miss): they leave it open and type nothing.
  for (const key of ["u", "y", "k"]) {
    app.mockInput.pressKey("x", { ctrl: true })
    app.mockInput.pressKey(key)
    await app.renderOnce()
  }
  expect(isMap(app.captureCharFrame())).toBe(true)
  // An app-wide one still opens its dialog over the map; closing the dialog leaves the map with the keys.
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("l")
  await app.waitForFrame((frame) => frame.includes("Sessions"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Sessions") && isMap(frame))
  // The dialog hands focus back a tick after it closes: the composer behind the map must not take it.
  await Bun.sleep(20)
  await app.renderOnce()
  expect(composer()).toBeUndefined()
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("u")
  app.mockInput.pressKey("x")
  app.mockInput.pressKey("j")
  await app.renderOnce()
  expect(isMap(app.captureCharFrame())).toBe(true)
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !isMap(frame))
  await app.waitForVisualIdle({ quietFrames: 3 })
  expect(transcript(app.captureCharFrame())).toBe(before)
  expect(view.older()).toBe(loaded)
  // The composer has its focus back, and no key the map took reached it.
  expect(composer()).toBe("")

  // The toggle leaves it the same way, its second key spent on the toggle, not typed into the draft.
  await view.openMap()
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("g")
  await app.waitForFrame((frame) => !isMap(frame))
  await app.waitForVisualIdle({ quietFrames: 3 })
  expect(transcript(app.captureCharFrame())).toBe(before)
  expect(composer()).toBe("")

  // Enter unfolds the transcript at the selected turn, its start landing on the line its collapsed row was on: one
  // turn below the one the map opened at.
  await view.openMap()
  app.mockInput.pressKey("j")
  await app.renderOnce()
  const map = app.captureCharFrame().split("\n")
  // From an answer, the next turn is the prompt after the blank line; from a prompt, its answer right under it.
  const prompt = map[start]!.includes("Answer about")
  const line = start + (prompt ? 2 : 1)
  const target = firstTopic(map[line]!)!
  expect(map[line]).toContain(prompt ? `Look into ${target}` : `Answer about ${target}`)
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => !isMap(frame))
  await app.waitForVisualIdle({ quietFrames: 3 })
  const after = app.captureCharFrame().split("\n")
  if (prompt) {
    expect(after[line]).toContain("┃")
    expect(after[line + 1]).toContain(`Look into ${target}`)
  } else expect(after[line]).toContain(`Answer about ${target}`)
  expect(composer()).toBe("")
}, 30_000)

/** The last line of the transcript's place holding a row (not the composer's bar, not a prompt band's blank line). */
const lastRow = (rows: string[]) =>
  rows.slice(0, 23).findLastIndex((line) => line.trim() !== "" && !line.includes("┃  "))

test("opened a little up from the end, the map sits at its bottom rather than leave blank lines below the last turn", async () => {
  await using view = await open()
  const { app } = view
  const bottom = app.captureCharFrame().split("\n")
  // A couple of turns up: folded from here, the turns below would not reach the bottom line.
  for (let step = 0; step < 6; step++) {
    await app.mockMouse.scroll(10, 5, "up")
    await app.renderOnce()
  }
  await app.waitForVisualIdle({ quietFrames: 3 })
  const before = transcript(app.captureCharFrame())
  const top = firstTopic(before)!
  expect(before).not.toContain(`Answer about ${topic(TURNS - 1)}`)

  await view.openMap()
  const folded = app.captureCharFrame().split("\n")
  // The last turn on the line the transcript's last row sits on at its bottom, the turns before it filling the screen
  // above: no blank line below the last turn, none above the first.
  expect(lastRow(folded)).toBe(lastRow(bottom))
  expect(folded[lastRow(folded)]).toContain(`Answer about ${topic(TURNS - 1)}.`)
  expect(folded[0]!.trim()).not.toBe("")
  // The turn at the transcript's top is on screen and the one selected (its row's own background).
  const kind = /Look into|Answer about/.exec(before)![0]
  const line = folded.findIndex((row) => row.includes(`${kind} ${top}`))
  expect(line).toBeGreaterThan(-1)
  const spans = app.captureSpans().lines
  const other = folded.findIndex((row, index) => index !== line && row.includes(kind))
  expect(cellBg(spans, line, folded[line]!.indexOf(top))).not.toBe(
    cellBg(spans, other, folded[other]!.indexOf("topic-")),
  )
  // Esc gives the transcript back exactly where it was.
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !isMap(frame))
  await app.waitForVisualIdle({ quietFrames: 3 })
  expect(transcript(app.captureCharFrame())).toBe(before)
}, 30_000)

test("pages up a long session whose notices arrive with old ids, the map opens on the turns that were on screen", async () => {
  await using view = await open(undefined, sessionData(true))
  const { app } = view
  view.release()
  // A dozen pages up: older rows mount and earlier pages load on the way.
  for (let page = 0; page < 12; page++) {
    app.mockInput.pressKey("\x1b[5~") // PgUp
    await app.renderOnce()
    await app.waitForVisualIdle({ quietFrames: 3 })
  }
  const before = transcript(app.captureCharFrame())
  const lines = before.split("\n")
  const top = firstTopic(before)!
  expect(Number(top.slice("topic-".length))).toBeLessThan(TURNS - 10)
  const start = lines.findIndex((line) => line.trim() !== "")
  // The prompts on screen, by topic.
  const prompts = lines.flatMap((line) => /Look into (topic-\d{3})/.exec(line)?.[1] ?? [])
  expect(prompts.length).toBeGreaterThan(1)

  await view.openMap()
  const folded = app.captureCharFrame().split("\n")
  // The turn at the transcript's top keeps its line and is the one selected; the lines above it stay blank.
  const opened = firstTopic(folded[start]!)!
  expect([top, previous(top)]).toContain(opened)
  expect(folded.slice(0, start).every((line) => line.trim() === "")).toBe(true)
  const spans = app.captureSpans().lines
  const kind = /Look into|Answer about|Notice after/.exec(folded[start]!)![0]
  const plain = folded.findIndex((line, index) => index > start && line.includes(kind))
  expect(cellBg(spans, start, folded[start]!.indexOf(opened))).not.toBe(
    cellBg(spans, plain, folded[plain]!.indexOf("topic-")),
  )
  // The turns that were on screen are on screen still, folded, in their order.
  const shown = folded.slice(0, 20).join("\n")
  for (const prompt of prompts) expect(shown).toContain(`Look into ${prompt}`)

  // Esc gives the transcript back exactly where it was.
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !isMap(frame))
  await app.waitForVisualIdle({ quietFrames: 3 })
  expect(transcript(app.captureCharFrame())).toBe(before)

  // Enter on a prompt below the opening turn unfolds it with its start on the line its collapsed row was on.
  await view.openMap()
  let line = start
  let map = app.captureCharFrame().split("\n")
  for (let step = 0; step < 4 && !(line > start && map[line]!.includes("Look into")); step++) {
    app.mockInput.pressKey("j")
    await app.renderOnce()
    map = app.captureCharFrame().split("\n")
    line = map.findIndex((row, index) => index > line && row.trim() !== "")
  }
  const target = firstTopic(map[line]!)!
  expect(map[line]).toContain(`Look into ${target}`)
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => !isMap(frame))
  await app.waitForVisualIdle({ quietFrames: 3 })
  const after = app.captureCharFrame().split("\n")
  expect(after[line]).toContain("┃")
  expect(after[line + 1]).toContain(`Look into ${target}`)

  // From here, a dozen pages up, the filter goes to a turn far older than any shown: its start tops the transcript.
  const far = topic(20)
  expect(Number(target.slice("topic-".length))).toBeGreaterThan(40)
  await view.openMap()
  app.mockInput.pressKey("/")
  await app.mockInput.typeText(far)
  await app.waitForFrame((frame) => frame.includes(`/${far}`) && /\b2 of \d+ turns/.test(frame))
  app.mockInput.pressEnter()
  app.mockInput.pressKey("k")
  await app.renderOnce()
  const filtered = app.captureCharFrame().split("\n")
  const row = filtered.findIndex((line) => line.includes(`Look into ${far}`))
  expect(row).toBeGreaterThan(-1)
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => !isMap(frame) && frame.includes(`Look into ${far}`))
  await app.waitForVisualIdle({ quietFrames: 3 })
  expectTurnAtTop(app.captureCharFrame().split("\n"), row, far)
}, 30_000)

/** How many lines down the row holding `text` moved from frame `a` to frame `b`. */
const shift = (a: string[], b: string[], text: string) => {
  const from = a.findIndex((line) => line.includes(text))
  const to = b.findIndex((line) => line.includes(text))
  if (from === -1 || to === -1) throw new Error(`${JSON.stringify(text)} is not in both frames`)
  return to - from
}

test("the wheel, the page keys and the scrollbar's box scroll the folded transcript as the transcript; a click unfolds a turn", async () => {
  await using view = await open()
  const { app } = view
  view.release()
  const frame = () => app.captureCharFrame().split("\n")
  const settle = async () => {
    await app.renderOnce()
    await app.waitForVisualIdle({ quietFrames: 3 })
  }
  // The transcript's own steps, read where a prompt stays on screen across them.
  const marker = `Look into ${topic(TURNS - 2)}`
  const bottom = frame()
  await app.mockMouse.scroll(10, 5, "up")
  await settle()
  const wheel = shift(bottom, frame(), marker)
  expect(wheel).toBeGreaterThan(0)
  await app.mockMouse.scroll(10, 5, "down")
  await settle()
  app.mockInput.pressKey("\x1b\x15") // half a page up
  await settle()
  const half = shift(bottom, frame(), marker)
  expect(half).toBeGreaterThan(wheel)
  app.mockInput.pressKey("\x1b\x04") // half a page down
  await settle()
  expect(frame()).toEqual(bottom)
  // A whole page leaves none of the rows it started from.
  app.mockInput.pressKey("\x1b[5~") // PgUp
  await settle()
  expect(frame().join("\n")).not.toContain(marker)
  app.mockInput.pressKey("\x1b[6~") // PgDn
  await settle()
  expect(frame()).toEqual(bottom)

  await view.openMap()
  const folded = frame()
  // Opened at the transcript's bottom, the map sits at its own as the transcript does: the last turn on the line the
  // transcript's last row was on, the turns before it filling the screen above.
  expect(lastRow(folded)).toBe(lastRow(bottom))
  expect(folded[lastRow(folded)]).toContain(`Answer about ${topic(TURNS - 1)}.`)
  expect(folded[0]!.trim()).not.toBe("")
  // The turn at the transcript's top is the one selected: its row's own background.
  const opened = firstTopic(bottom.join("\n"))!
  const start = folded.findIndex((line) => line.includes(`Look into ${opened}`))
  const kind = "Look into"
  const selectedBg = cellBg(app.captureSpans().lines, start, folded[start]!.indexOf(opened))
  const plainBg = (lines: Spans, rows: string[], except: number) => {
    const y = rows.findIndex((line, index) => index !== except && index !== 5 && line.includes(kind))
    return cellBg(lines, y, rows[y]!.indexOf("topic-"))
  }
  expect(selectedBg).not.toBe(plainBg(app.captureSpans().lines, folded, start))

  // One wheel step moves the folded rows as far as it moves the transcript's, and moves no selection: the turn the
  // map opened at keeps its background as it scrolls down the screen.
  const row = `${kind} ${opened}`
  await app.mockMouse.scroll(10, 5, "up")
  await settle()
  const up = frame()
  expect(shift(folded, up, row)).toBe(wheel)
  const moved = up.findIndex((line) => line.includes(row))
  const spans = app.captureSpans().lines
  expect(cellBg(spans, moved, up[moved]!.indexOf(opened))).toBe(selectedBg)
  expect(plainBg(spans, up, moved)).not.toBe(selectedBg)

  // The page keys are the transcript's, a page as far. The blank lines the map opened with below the last turn give
  // way as it scrolls up, so paging back down stops at the last turn, as the transcript's bottom does.
  app.mockInput.pressKey("\x1b[5~") // PgUp
  await settle()
  const paged = frame()
  // A whole page keeps no row on screen, so it is read off the turns' own places: three lines a turn.
  const place = (rows: string[]) => {
    const line = rows.findIndex((text, index) => index > 0 && text.includes("Look into topic-"))
    return Number(firstTopic(rows[line]!)!.slice("topic-".length)) * 3 - line
  }
  // The transcript's page: twice its half, which a height of an odd number of lines rounds.
  expect(Math.abs(place(up) - place(paged) - 2 * half)).toBeLessThanOrEqual(1)
  app.mockInput.pressKey("\x1b[5~") // PgUp
  await settle()
  app.mockInput.pressKey("\x1b[6~") // PgDn
  await settle()
  expect(frame()).toEqual(paged)
  for (let step = 0; step < 4; step++) app.mockInput.pressKey("\x1b[6~")
  await settle()
  const end = frame()
  const last = end.findIndex((line) => line.includes(`Answer about ${topic(TURNS - 1)}`))
  expect(end.slice(last + 1, 20).every((line) => line.trim() === "")).toBe(true)
  expect(last).toBeGreaterThan(15)

  // Far up, past the rows mounted when it opened: the older turns mount as the reader nears them, the rows on screen
  // keeping their place, so the wheel steps on evenly.
  // A frame between steps, as a terminal's wheel events arrive over time.
  for (let step = 0; step < 150; step++) {
    await app.mockMouse.scroll(10, 5, "up")
    await app.renderOnce()
  }
  await settle()
  const far = frame()
  const top = Number(firstTopic(far.join("\n"))!.slice("topic-".length))
  // Three lines a turn (prompt, run, blank), each wheel step the transcript's lines.
  const expected = Number(firstTopic(end.join("\n"))!.slice("topic-".length)) - Math.round((150 * wheel) / 3)
  expect(Math.abs(top - expected)).toBeLessThanOrEqual(2)
  expect(far.join("\n")).not.toContain("Loading earlier turns")

  // The mouse over a turn lights it as the selection is lit; a click unfolds the transcript there, its prompt's band
  // starting on the line its collapsed row was on. No key is needed, and none reaches the composer.
  const line = far.findIndex((text, index) => index > 2 && text.includes("Look into"))
  const target = firstTopic(far[line]!)!
  const column = far[line]!.indexOf("Look into")
  await app.mockMouse.moveTo(column, line)
  await settle()
  const lit = app.captureSpans().lines
  expect(cellBg(lit, line, column)).not.toBe(cellBg(lit, line + 3, column))
  await app.mockMouse.click(column, line)
  await app.waitForFrame((frame) => !isMap(frame) && frame.includes(`Answer about ${target}`))
  await app.waitForVisualIdle({ quietFrames: 3 })
  const after = frame()
  expect(after[line]).toContain("┃")
  expect(after[line + 1]).toContain(`Look into ${target}`)
  expect(app.renderer.currentFocusedEditor?.plainText).toBe("")
}, 30_000)

test("a plugin draws each collapsed turn in its own look; the host keeps the rows, their places and the selection", async () => {
  await using view = await open("map-turn")
  const { app } = view
  const last = id(TURNS - 1, 1)
  await view.openMap((frame) => frame.includes(`Map agent ${last}`))
  const frame = app.captureCharFrame()
  // The slot carries the turn: its kind, first message, line and work, and whether it is the one selected.
  expect(frame).toContain(`Map user ${id(TURNS - 1, 0)} [Look into ${topic(TURNS - 1)}] 0/0`)
  expect(frame).toContain(`Map agent ${last} [Answer about ${topic(TURNS - 1)}.] 0/0`)
  expect(frame.match(/ selected/g)).toHaveLength(1)
  // The host's rhythm stays: a blank line above each prompt.
  const lines = frame.split("\n")
  const prompt = lines.findIndex((line) => line.includes(`Map user ${id(TURNS - 1, 0)}`))
  expect(lines[prompt - 1]!.trim()).toBe("")
  // G selects the newest turn; the host's selection moves, and the plugin hears of it.
  app.mockInput.pressKey("G", { shift: true })
  await app.waitForFrame((frame) =>
    frame.includes(`Map agent ${last} [Answer about ${topic(TURNS - 1)}.] 0/0 selected`),
  )
}, 30_000)

/** Every outline read the map made asked for one page back, never the whole session. */
const paged = (reads: ReturnType<Awaited<ReturnType<typeof open>>["outlines"]>) =>
  reads.every((read) => read.limit !== undefined && read.before !== undefined)

test("the map opens at once on the turns the transcript holds, and reads older turns a page at a time as it scrolls up", async () => {
  await using view = await open()
  const { app } = view
  view.release()
  // The outline answers nothing until the test lets it: the map shows without it.
  view.holdOutline()
  await view.openMap()
  const folded = app.captureCharFrame()
  expect(isMap(folded)).toBe(true)
  expect(folded).toContain(`Answer about ${topic(TURNS - 1)}.`)
  // No read of the whole session: at most the page above the held turns, asked for as the transcript asks for its own.
  expect(view.outlines().length).toBeLessThanOrEqual(1)
  expect(paged(view.outlines())).toBe(true)
  // Up to the top of the held turns while the page is still on its way: the transcript's loading row is there.
  for (let step = 0; step < 100 && !app.captureCharFrame().includes("Loading earlier turns…"); step++) {
    await app.mockMouse.scroll(10, 5, "up")
    await app.renderOnce()
  }
  expect(app.captureCharFrame()).toContain("Loading earlier turns…")
  expect(view.outlines()).toHaveLength(1)
  view.releaseOutline()

  // Far up: the older turns are read a page at a time back to the session's start.
  for (let step = 0; step < 1200 && !app.captureCharFrame().includes(`Look into ${topic(0)}`); step++) {
    await app.mockMouse.scroll(10, 5, "up")
    await app.renderOnce()
    if (step % 50 === 49) await app.waitForVisualIdle({ quietFrames: 2 })
  }
  // A few steps more, to the session's top.
  for (let step = 0; step < 20; step++) {
    await app.mockMouse.scroll(10, 5, "up")
    await app.renderOnce()
  }
  await app.waitForVisualIdle({ quietFrames: 3 })
  const top = app.captureCharFrame()
  expect(top).toContain(`Look into ${topic(0)}`)
  expect(top).toContain("Mon Nov 16")
  expect(top).not.toContain("Loading earlier turns")
  expect(view.outlines().length).toBeGreaterThan(1)
  expect(paged(view.outlines())).toBe(true)
  // Each message is read once.
  expect(view.outlines().reduce((sum, read) => sum + read.entries, 0)).toBeLessThan(TURNS * 2)
}, 60_000)

test("a session whose held turns cannot fill the screen opens on its last turn at the bottom, and reads back until the screen is full", async () => {
  // Twelve steps an answer: the transcript's first page holds two turns, a few lines folded.
  await using view = await open(undefined, sessionData(false, 12))
  const { app } = view
  // The transcript reads no older page meanwhile: the map has only the first page's turns.
  const bottom = app.captureCharFrame().split("\n")
  const answer = `Answer about ${topic(TURNS - 1)}. · + 24 thoughts, 36 tools`
  view.holdOutline()
  await view.openMap((frame) => frame.includes(answer) && frame.includes("Loading earlier turns…"))
  const opened = app.captureCharFrame().split("\n")
  // The last turn on the line the transcript's last row sits on; the loading row right above the held turns, the
  // blank lines above it.
  expect(lastRow(opened)).toBe(lastRow(bottom))
  expect(opened[lastRow(opened)]).toContain(answer)
  const loading = opened.findIndex((line) => line.includes("Loading earlier turns…"))
  const first = opened.findIndex((line) => /Look into|Answer about/.test(line))
  // Only the blank line under the loading row and the day's label come between it and the turns.
  expect(first).toBeGreaterThan(loading)
  expect(first - loading).toBeLessThanOrEqual(3)
  expect(opened.slice(0, loading).every((line) => line.trim() === "")).toBe(true)
  expect(view.outlines()).toHaveLength(1)
  expect(paged(view.outlines())).toBe(true)

  // The page arrives: the turns before fill the screen above, the last turn stays on the bottom line.
  view.releaseOutline()
  await app.waitForFrame((frame) => frame.split("\n")[0]!.trim() !== "")
  await app.waitForVisualIdle({ quietFrames: 3 })
  const filled = app.captureCharFrame().split("\n")
  expect(lastRow(filled)).toBe(lastRow(bottom))
  expect(filled[lastRow(filled)]).toContain(answer)
  expect(filled.slice(0, lastRow(filled)).filter((line) => line.trim() === "").length).toBeLessThan(lastRow(filled) / 2)
  expect(paged(view.outlines())).toBe(true)
}, 30_000)
