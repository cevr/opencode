// Fork feature (shell-restart-wake): the restart sweep judges a command's end as one the restart found only until the
// server is ready, and ServerProcess.start is what says so. A command that ends after that wakes its session, a root
// idle on a later task too, as any command's end does.
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Job } from "@opencode/core/job"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Location } from "@opencode/core/location"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Shell } from "@opencode/core/shell"
import { Context, Effect } from "effect"
import { HttpServer } from "effect/http"
import { fakeDaemon } from "../../core/test/fixture/persistent-pty-daemon"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { eventually, waitUntil } from "../../core/test/lib/eventually"
import { ServerFetch } from "../src/fetch"
import { ServerProcess } from "../src/process"

it.live(
  "a command that ends after the server is ready wakes a root idle on a later task",
  () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      const root = (yield* tmpdirScoped("opencode-server-restart-ready-")).path
      const directory = path.join(root, "project")
      yield* Effect.promise(() => fs.mkdir(directory))
      const options = {
        app: { version: "test" },
        database: { path: path.join(root, "opencode.db") },
        config: { directory, project: false },
        models: { fetch: false },
        fs: { filewatcher: false },
        pty: daemon.options,
        // A woken session's model request stays off the network.
        fetch: () => Promise.resolve(new Response(null, { status: 400 })),
      }

      const seeded = yield* Effect.scoped(
        Effect.gen(function* () {
          const { handler, context } = yield* ServerFetch.makeWithContext(options)
          const client = OpenCode.make({
            baseUrl: "http://opencode.local",
            fetch: Object.assign(
              (input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)),
              { preconnect: fetch.preconnect },
            ),
          })
          const jobs = Context.get(context, Job.Service)
          const create = Effect.promise(() => client.session.create({ location: { directory } })).pipe(
            Effect.map((session) => Session.ID.make(session.id)),
          )
          const row = (sessionID: Session.ID, shellID: string, run: Effect.Effect<string>) =>
            jobs.start({
              id: shellID,
              type: "shell",
              recovery: { kind: "shell", sessionID, shellID, command: "sleep 600" },
              background: true,
              run,
            })

          // A root whose earlier task left a command running.
          const idle = yield* create
          const command = yield* Shell.Service.use((shell) =>
            shell.create({ command: "sleep 600", metadata: { sessionID: idle, background: true } }),
          ).pipe(
            Effect.provide(
              Context.get(context, LocationServiceMap.Service).get(
                Location.Ref.make({ directory: AbsolutePath.make(directory) }),
              ),
            ),
          )
          yield* row(idle, command.id, Effect.never)
          yield* Effect.sleep(5)
          yield* Effect.promise(() => client.session.prompt({ sessionID: idle, text: "another task" }))
          yield* eventually(
            Effect.promise(() => client.message.list({ sessionID: idle })),
            (messages) => messages.data.some((message) => message.type === "user"),
          )
          yield* Effect.promise(() => client.session.wait({ sessionID: idle }))

          // One whose command had ended untold: the sweep wakes it as its last step.
          const swept = yield* create
          yield* row(swept, "sh_ended", Effect.succeed("done"))
          expect(yield* Context.get(context, PersistentPty.Service).handoff()).not.toBeNull()
          return { idle, swept }
        }),
      )
      const command = daemon.processes[0]!
      expect(command.lifecycle.status).toBe("running")

      const server = yield* ServerProcess.start<never, never>(
        { ...options, hostname: "127.0.0.1", port: 0, password: "secret" },
        { onListen: () => Effect.succeed(Effect.void) },
      )
      const api = OpenCode.make({
        baseUrl: HttpServer.formatAddress(server.address),
        headers: { authorization: `Basic ${btoa("opencode:secret")}` },
      })
      // A turn moves a notice from the inbox into the messages; one that starts no turn stays in the inbox.
      const told = (sessionID: Session.ID) =>
        Effect.promise(async () =>
          (await api.message.list({ sessionID })).data.filter(
            (message) => message.type === "synthetic" && message.text.includes("<background-result"),
          ),
        )
      yield* waitUntil(told(seeded.swept).pipe(Effect.map((notices) => notices.length === 1)))
      yield* Effect.sleep(200)
      expect(daemon.waiters(command.id)).toBeGreaterThan(0)
      expect(yield* told(seeded.idle)).toEqual([])

      daemon.exit(command.id, 0)
      const notices = yield* eventually(told(seeded.idle), (messages) => messages.length > 0)
      expect(notices).toHaveLength(1)
      expect(notices).toMatchObject([{ text: expect.stringContaining('state="completed"') }])
    }),
  30_000,
)
