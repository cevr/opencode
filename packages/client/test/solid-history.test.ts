import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { unwrap } from "solid-js/store"
import { createData } from "../src/solid"
import { OpenCode, type SessionMessageInfo } from "../src/promise"

const sessionID = "ses_history"
const page = 20
// The page itself, and the loaded message it joins.
const bound = page + 1

const message = (index: number): SessionMessageInfo => ({
  id: `msg_${String(index).padStart(6, "0")}`,
  type: "user",
  text: `Message ${index}`,
  time: { created: index },
})

/** A session with `loaded` messages read and `older` more on the server. */
async function mount(loaded: number, older: number) {
  const history = Array.from({ length: loaded + older }, (_, index) => message(index))
  const requests: number[] = []
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (input, init) => {
      const url = new URL((input instanceof Request ? input : new Request(input, init)).url)
      const end = Number(url.searchParams.get("cursor") ?? history.length)
      const start = Math.max(0, end - Number(url.searchParams.get("limit")))
      requests.push(end - start)
      return Response.json({
        data: history.slice(start, end).toReversed(),
        cursor: start > 0 ? { next: String(start) } : {},
      })
    },
  })
  const setup = createRoot((dispose) => ({
    data: createData({
      api: () => api,
      directory: "/project",
      initialMessageLimit: () => loaded,
      event: { on: () => () => {}, listen: () => () => {} },
    }),
    dispose,
  }))
  const messages = setup.data.session.message
  await messages.sync(sessionID)
  expect(messages.list(sessionID)).toHaveLength(loaded)
  // Nothing can ask a message what it is without reading its id or its type.
  const visited = new Set<number>()
  unwrap(messages.list(sessionID)).forEach((item) => {
    for (const key of ["id", "type"] as const) {
      const value = item[key]
      Object.defineProperty(item, key, {
        configurable: true,
        enumerable: true,
        get() {
          visited.add(item.time.created)
          return value
        },
      })
    }
  })
  return {
    messages,
    requests,
    history,
    /** How many of the loaded messages were visited since the last call. */
    visited() {
      const count = visited.size
      visited.clear()
      return count
    },
    [Symbol.dispose]: () => setup.dispose(),
  }
}

for (const loaded of [2_000, 20_000]) {
  test(`an older page costs its own messages, with ${loaded} loaded`, async () => {
    using session = await mount(loaded, 3 * page)
    session.visited()
    await session.messages.loadMore(sessionID)
    const cost = session.visited()
    expect(session.messages.list(sessionID)).toHaveLength(loaded + page)
    expect(cost).toBeLessThanOrEqual(bound)
    expect(session.messages.list(sessionID).map((item) => item.id)).toEqual(
      session.history.slice(2 * page).map((item) => item.id),
    )
  })

  test(`loads asked while one runs join it, with ${loaded} loaded`, async () => {
    using session = await mount(loaded, 12 * page)
    session.visited()
    const before = session.requests.length
    for (let index = 0; index < 10; index++)
      await Promise.all(Array.from({ length: 30 }, () => session.messages.loadMore(sessionID)))
    const cost = session.visited()
    expect(session.requests.slice(before)).toEqual(Array.from({ length: 10 }, () => page))
    expect(session.messages.list(sessionID)).toHaveLength(loaded + 10 * page)
    expect(cost).toBeLessThanOrEqual(10 * bound)
  })
}
