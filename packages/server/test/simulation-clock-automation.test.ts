import { expect } from "bun:test"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { ConfigProvider, Effect, Schedule } from "effect"
import { HttpServer } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { availableEndpoint, connect } from "../../simulation/test/fixture/websocket"
import { ServerProcess } from "../src/process"

// Fork: a Drive-mode server's automation scheduler runs on the simulation's clock, as its routes do, so an automation
// due in simulated time fires once the driver advances past it (process.ts runs the scheduler in the routes' context).

const HOUR = 3_600_000

/** A Drive instance of the test's own: its manifest names a free backend endpoint, and the config points at it. */
const driveInstance = Effect.fnUntraced(function* () {
  const registry = yield* tmpdirScoped()
  const backend = availableEndpoint()
  writeFileSync(
    path.join(registry.path, "automation-clock-test.json"),
    JSON.stringify({ endpoints: { ui: availableEndpoint(), backend } }),
  )
  const config = ConfigProvider.layerAdd(
    ConfigProvider.fromUnknown({ OPENCODE_DRIVE: "automation-clock-test", DRIVE_REGISTRY_DIR: registry.path }),
  )
  return { backend, config }
})

/** The driver's side: a backend handshake that needs `clock.advance`, then one advance; answers the new time. */
const advance = (backend: string, ms: number) =>
  Effect.gen(function* () {
    const socket = yield* connect(backend)
    const replies: Array<unknown> = []
    socket.addEventListener("message", (event) => void replies.push(JSON.parse(String(event.data))))
    const reply = (id: number) =>
      Effect.sync(() => replies.find((message) => (message as { readonly id?: unknown }).id === id)).pipe(
        Effect.flatMap((message) =>
          message === undefined ? Effect.fail(new Error(`no reply ${id}`)) : Effect.succeed(message),
        ),
        Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 500 }),
      )
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "simulation.handshake",
        params: {
          client: { name: "test", version: "test" },
          expectedRole: "backend",
          offeredVersions: [1],
          requiredCapabilities: ["clock.advance"],
          optionalCapabilities: [],
        },
      }),
    )
    expect(yield* reply(0)).toHaveProperty("result")
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "clock.advance", params: { ms } }))
    const advanced = (yield* reply(1)) as { readonly result?: { readonly now?: unknown } }
    if (typeof advanced.result?.now !== "number") throw new Error(`clock.advance failed: ${JSON.stringify(advanced)}`)
    return advanced.result.now
  }).pipe(Effect.scoped)

it.live(
  "a served Drive server's automation due in simulated time fires after the driver advances past it",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const drive = yield* driveInstance()
      const server = yield* ServerProcess.start<never, never>({
        simulation: true,
        database: { path: ":memory:" },
        models: { fetch: false },
        config: { directory: directory.path, project: false, content: JSON.stringify({ automations: true }) },
        fs: { filewatcher: false },
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
      }).pipe(Effect.provide(drive.config))
      const api = OpenCode.make({
        baseUrl: HttpServer.formatAddress(server.address),
        headers: { authorization: `Basic ${btoa("opencode:secret")}` },
      })
      const created = yield* Effect.promise(async () => {
        const session = await api.session.create({ location: { directory: directory.path } })
        return api.experimental.automation.create({
          sessionID: session.id,
          name: "hourly",
          trigger: { type: "every", every: "1 hour" },
          action: { type: "prompt", prompt: "check in" },
        })
      })
      const runs = Effect.promise(() => api.experimental.automation.get({ automationID: created.id })).pipe(
        Effect.map((automation) => automation.runCount),
      )
      // Not due yet: an hour of simulated time has not passed, however long the real wait.
      yield* Effect.sleep("300 millis")
      expect(yield* runs).toBe(0)
      yield* advance(drive.backend, HOUR + 60_000)
      const fired = yield* runs.pipe(
        Effect.filterOrFail(
          (count) => count >= 1,
          () => new Error("the automation did not fire after the simulated clock passed its due time"),
        ),
        Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 200 }),
      )
      expect(fired).toBeGreaterThanOrEqual(1)
    }),
  30_000,
)
