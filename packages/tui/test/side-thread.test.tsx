import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

const session = (id: string, title: string) => ({
  id,
  title,
  projectID: "project",
  location: { directory },
  agent: "build",
  model: { providerID: "fixture", id: "model" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
})
const main = session("ses_main", "Main fixture")
const thread = {
  ...session("ses_thread", "Why is it slow"),
  fork: { sessionID: main.id, boundary: { type: "through", messageID: "msg_main" } },
}
const user = (id: string, text: string) => ({ id, type: "user", text, time: { created: 1 } })

const location = { directory, project: { id: "proj_test", directory, canonical: directory } }

const handler = (url: URL, request: Request) => {
  if (url.pathname === "/api/agent")
    return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
  if (url.pathname === "/api/provider") return json({ location, data: [{ id: "fixture", name: "Fixture" }] })
  if (url.pathname === "/api/model")
    return json({ location, data: [{ id: "model", providerID: "fixture", name: "Fixture Model", variants: [] }] })
  if (url.pathname === "/api/experimental/flag")
    return json({
      location,
      data: { full_codemode: false, mcp_apps: false, sidebar_multi_select: false, side_threads: true },
    })
  if (url.pathname === "/api/experimental/session/ses_main/side")
    return json({ data: request.method === "POST" ? thread : [thread] })
  if (url.pathname === "/api/experimental/session/ses_thread/side/metadata")
    return json({ data: { mainSessionID: main.id } })
  for (const [info, messages] of [
    [main, [user("msg_main", "MAIN QUESTION")]],
    [
      thread,
      [
        user("msg_side", "SIDE QUESTION"),
        { id: "msg_notice", type: "synthetic", text: "", metadata: { notice: "side-thread" }, time: { created: 1 } },
        user("msg_copy", "COPIED QUESTION"),
      ],
    ],
  ] as const) {
    if (url.pathname === `/api/session/${info.id}`) return json({ data: info })
    if (url.pathname === `/api/session/${info.id}/message`) return json({ data: messages, cursor: {} })
    if (url.pathname === `/api/session/${info.id}/inbox` || url.pathname === `/api/session/${info.id}/permission`)
      return json({ data: [] })
  }
  if (/^\/api\/session\/ses_(main|thread)\/family\/request$/.test(url.pathname)) return json({ data: [] })
  return undefined
}

test("/btw opens its thread beside the main session", async () => {
  await using setup = await createAppFixture({
    width: 150,
    height: 40,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: main.id },
    fetch: handler,
  })
  await setup.waitForFrame((frame) => frame.includes("MAIN QUESTION"))
  await setup.mockInput.typeText("/btw why is it slow")
  setup.mockInput.pressEnter()
  const frame = await setup.waitForFrame((frame) => frame.includes("SIDE QUESTION"))
  expect(frame).toContain("MAIN QUESTION")
  expect(frame).toContain("context from main")
  expect(frame).toContain("Ask a follow-up")
})

test("a side thread opened on its own names the session it came from", async () => {
  await using setup = await createAppFixture({
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: thread.id },
    fetch: handler,
  })
  await setup.waitForFrame((frame) => frame.includes("SIDE QUESTION") && frame.includes("from Main fixture"))
})
