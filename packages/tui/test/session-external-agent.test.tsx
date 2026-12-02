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
  }, createEventStream())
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
    await setup.waitForFrame((frame) => frame.includes("After the call"))
    await setup.waitForVisualIdle({ quietFrames: 3 })
    const frame = setup.captureCharFrame()
    const row = frame.indexOf("grep_search")
    expect(row).toBeGreaterThan(frame.indexOf("Before the call"))
    expect(row).toBeLessThan(frame.indexOf("After the call"))
    expect(frame.slice(row).split("\n")[0]).toContain("needle")
  } finally {
    setup.renderer.destroy()
    await task
    await server.stop()
  }
})
