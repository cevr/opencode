import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import type { SessionMessageInfo } from "@opencode/client"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

const session = {
  id: "ses_external_agent",
  title: "External agent",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

/** Opens the TUI on `input.session` with `input.messages`, waits for `until`, and returns the frame. */
async function render(input: {
  session: typeof session & Record<string, unknown>
  messages: SessionMessageInfo[]
  until: string
  /** Live events, sent after the first frame shows `until`; the frame returned is the one that shows `then`. */
  events?: { readonly send: readonly unknown[]; readonly then: string }
}) {
  const { session, messages } = input
  const stream = createEventStream()
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width: 100, height: 60, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const calls = createFetch((url) => {
    if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
    if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
    if (url.pathname === `/api/session/${session.id}/message`) return json({ data: messages.toReversed(), cursor: {} })
    if (url.pathname === `/api/session/${session.id}/inbox` || url.pathname === `/api/session/${session.id}/permission`)
      return json({ data: [] })
  }, stream)
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: {
        get: async () => ({ animations: false, tabs: { enabled: false }, session: { verbosity: "high" } }),
        update: async () => ({}),
      },
      packages: { prepare: async () => ({ directory: "" }) },
      args: { sessionID: session.id },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  try {
    await setup.waitForFrame((frame) => frame.includes(input.until))
    if (input.events) {
      for (const event of input.events.send) stream.emit(event as never)
      await setup.waitForFrame((frame) => frame.includes(input.events!.then))
    }
    await setup.waitForVisualIdle({ quietFrames: 3 })
    return setup.captureCharFrame()
  } finally {
    setup.renderer.destroy()
    await task
    await server.stop()
  }
}

// What an external agent's runner writes into its child session (ExternalAgentTurn reasoning, text and tool):
// a hosted call under the runner's own tool name, which no host tool renders.
const messages = [
  { type: "user", id: "user-1", text: "Find the needle", time: { created: 0 } },
  {
    type: "assistant",
    id: "assistant-1",
    agent: "agy",
    model: { providerID: "external", id: "agy" },
    finish: "stop",
    time: { created: 1, completed: 3 },
    content: [
      { type: "reasoning", text: "thinking it over", time: { created: 1, completed: 1 } },
      { type: "text", text: "Before the call" },
      {
        type: "tool",
        id: "agy-call-1",
        name: "grep_search",
        executed: true,
        time: { created: 1, ran: 1, completed: 2 },
        state: {
          status: "completed",
          input: { pattern: "needle" },
          content: [{ type: "text", text: "3 matches" }],
          metadata: { title: "Searching", matches: 3 },
        },
      },
      { type: "text", text: "After the call" },
    ],
  },
] as SessionMessageInfo[]

test("an external agent's child shows the tool call its runner recorded, between its texts", async () => {
  const frame = await render({ session, messages, until: "After the call" })
  const row = frame.indexOf("grep_search")
  expect(row).toBeGreaterThan(frame.indexOf("Before the call"))
  expect(row).toBeLessThan(frame.indexOf("After the call"))
  expect(frame.slice(row).split("\n")[0]).toContain("needle")
}, 20_000)

test("a child on a model the catalogue lacks shows the runner's name for it and its context share", async () => {
  const model = { providerID: "antigravity", id: "gemini-4-neon", variant: "high" }
  const frame = await render({
    session: { ...session, model },
    messages: [
      { type: "user", id: "user-1", text: "Find the needle", time: { created: 0 } },
      {
        type: "assistant",
        id: "assistant-1",
        agent: "agy",
        model,
        metadata: { model: { name: "Gemini 4 Neon", contextLimit: 1_000_000 } },
        finish: "stop",
        cost: 0.5,
        tokens: { input: 100_000, output: 20_000, reasoning: 0, cache: { read: 80_000, write: 0 } },
        time: { created: 1, completed: 3 },
        content: [{ type: "text", text: "Neon answer" }],
      },
    ] as SessionMessageInfo[],
    until: "Neon answer",
  })
  expect(frame).toContain("Agy · Gemini 4 Neon")
  // 200,000 of the runner's 1,000,000-token context.
  expect(frame).toContain("200.0K (20%)")
  expect(frame).not.toContain("(unavailable)")
}, 20_000)

test("a thought still being written shows as soon as its text so far is recorded, and stays open", async () => {
  const durable = (seq: number) => ({ aggregateID: session.id, seq, version: 1 })
  const frame = await render({
    session,
    messages: [
      { type: "user", id: "user-1", text: "Find the needle", time: { created: 0 } },
      {
        type: "assistant",
        id: "assistant-1",
        agent: "agy",
        model: { providerID: "antigravity", id: "gemini-4-neon" },
        time: { created: 1 },
        content: [],
      },
    ] as SessionMessageInfo[],
    until: "Find the needle",
    events: {
      send: [
        {
          id: "evt_reasoning_started",
          type: "session.reasoning.started",
          created: 2,
          durable: durable(10),
          data: { sessionID: session.id, assistantMessageID: "assistant-1", ordinal: 0 },
        },
        // The partial end an external runner's open block records soon after it is written.
        {
          id: "evt_reasoning_partial",
          type: "session.reasoning.ended",
          created: 3,
          durable: durable(11),
          data: {
            sessionID: session.id,
            assistantMessageID: "assistant-1",
            ordinal: 0,
            text: "The cell will do it",
            partial: true,
          },
        },
        {
          id: "evt_reasoning_delta",
          type: "session.reasoning.delta",
          created: 4,
          data: { sessionID: session.id, assistantMessageID: "assistant-1", ordinal: 0, delta: "; run it" },
        },
      ],
      then: "Thinking",
    },
  })
  // The open thought draws as a native one does while it streams: a live "Thinking" row, not a finished "Thought".
  expect(frame).toContain("Thinking")
  expect(frame).not.toContain("Thought")
}, 20_000)

test("a child opened while its runner thinks shows the thought recorded so far", async () => {
  const frame = await render({
    session,
    messages: [
      { type: "user", id: "user-1", text: "Find the needle", time: { created: 0 } },
      {
        type: "assistant",
        id: "assistant-1",
        agent: "agy",
        model: { providerID: "antigravity", id: "gemini-4-neon" },
        time: { created: 1 },
        // A reasoning part with its text so far and no completion: the block is still open.
        content: [{ type: "reasoning", text: "The cell will do it", time: { created: 1 } }],
      },
    ] as SessionMessageInfo[],
    until: "Thinking",
  })
  // A part with no text draws no row; the recorded text so far gives the thought its row.
  expect(frame).toContain("Thinking")
}, 20_000)
