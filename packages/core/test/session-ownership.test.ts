// The claim of session-one-owner/OneOwner.tla under generated schedules: servers of one scratch store claim, end,
// crash, stall and exit in any order, and one's claim may land inside another's.
import { describe, expect } from "bun:test"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { Database } from "@opencode/core/database/database"
import { DatabaseOwner } from "@opencode/core/database/owner"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionDoorbell } from "@opencode/core/session/doorbell"
import { SessionOwnership } from "@opencode/core/session/ownership"
import { SessionTable } from "@opencode/core/session/sql"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/schema/session"
import { ProjectTable } from "@opencode/core/project/sql"
import { eq } from "drizzle-orm"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import fc from "fast-check"
import { tempGlobalLayer } from "./fixture/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(tempGlobalLayer)
const SERVERS = 3
const sessions = ["ses_own_a", "ses_own_b"].map((id) => Session.ID.make(id))

const step = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constantFrom("claim", "hear", "end", "ring", "watch", "boot", "crash", "exit", "stall", "wake"),
      server: fc.nat(SERVERS - 1),
      session: fc.nat(sessions.length - 1),
    }),
  },
  // The owner dies, and two servers claim: the second one's claim lands between what the first read and what it writes.
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("overtaken" as const),
      server: fc.nat(SERVERS - 1),
      session: fc.nat(sessions.length - 1),
      by: fc.nat(SERVERS - 1),
    }),
  },
)
type Step = typeof step extends fc.Arbitrary<infer A> ? A : never

const connect = Effect.fnUntraced(function* (file: string) {
  const context = yield* Layer.build(Database.layer({ path: file }))
  return Context.get(context, Database.Service).db
})

const life = Effect.fnUntraced(function* (file: string) {
  const scope = yield* Scope.make()
  const owner = yield* DatabaseOwner.make(file).pipe(Scope.provide(scope))
  return { owner, stalled: false, stop: Scope.close(scope, Exit.void) }
})

describe("SessionOwnership", () => {
  it.live(
    "one server drains a session at a time, by its name, and a session outlives its owner",
    () =>
      Effect.gen(function* () {
        const { path: directory } = yield* tmpdirScoped()
        const file = path.join(directory, "store.db")
        const connections = yield* Effect.forEach(Array.from({ length: SERVERS }), () => connect(file))
        const db = connections[0]!
        const project = Project.ID.make("prj_own")
        yield* db
          .insert(ProjectTable)
          .values({
            id: project,
            worktree: AbsolutePath.make(directory),
            sandboxes: [],
            time_created: 1,
            time_updated: 1,
          })
          .run()
        yield* db
          .insert(SessionTable)
          .values(
            sessions.map((id) => ({
              id,
              project_id: project,
              slug: id,
              directory: AbsolutePath.make(directory),
              title: id,
              version: "test",
              time_created: 1,
              time_updated: 1,
            })),
          )
          .run()
        const row = (id: Session.ID) =>
          db
            .select({
              claimed: SessionTable.time_suspended,
              owner: SessionTable.owner,
              doorbell: SessionTable.doorbell,
              updated: SessionTable.time_updated,
            })
            .from(SessionTable)
            .where(eq(SessionTable.id, id))
            .get()

        const run = Effect.fnUntraced(function* (steps: ReadonlyArray<Step>) {
          yield* db
            .update(SessionTable)
            .set({ time_suspended: null, owner: null, doorbell: false, time_updated: 1 })
            .run()
          const servers = yield* Effect.forEach(connections, () => life(file))
          // Who runs a drain, as the servers themselves know it: the store must say the same.
          const drains = new Map<Session.ID, string>()
          const store = (index: number, between?: () => void) => {
            const { owner } = servers[index]!
            const gone = (id: string) => {
              const answer = owner.gone(id)
              between?.()
              return answer
            }
            return { db: connections[index]!, owner: { ...owner, gone } }
          }
          const claim = Effect.fnUntraced(function* (index: number, id: Session.ID, between?: () => void, bell?: true) {
            const me = servers[index]!.owner.id
            const taken = yield* SessionOwnership.take(store(index, between), id, bell && { bell }).pipe(
              Effect.catchTag("Session.OwnedError", (error) =>
                Effect.gen(function* () {
                  const holder = (yield* row(id))?.owner
                  expect(holder).not.toBe(me)
                  expect(servers.some((server) => server.owner.id === holder)).toBe(true)
                  expect(error.pid).toBe(process.pid)
                  return false
                }),
              ),
            )
            if (!taken) return
            const before = drains.get(id)
            expect(before === undefined || before === me).toBe(true)
            drains.set(id, me)
          })
          const replace = Effect.fnUntraced(function* (index: number, crashed: boolean) {
            const { owner, stop } = servers[index]!
            for (const [id, drainer] of drains) {
              if (drainer !== owner.id) continue
              if (!crashed) yield* SessionOwnership.release(store(index), id)
              drains.delete(id)
            }
            yield* stop
            // A killed process leaves its file behind, with nobody at its lock.
            if (crashed) yield* Effect.promise(() => writeFile(path.join(file + ".owners", owner.id), ""))
            servers[index] = yield* life(file)
          })
          const watch = Effect.fnUntraced(function* (index: number, unnamed?: true) {
            for (const id of yield* SessionOwnership.takeGone(store(index), unnamed && { unnamed })) {
              expect(drains.has(id)).toBe(false)
              drains.set(id, servers[index]!.owner.id)
            }
            for (const id of yield* SessionDoorbell.listRinging(connections[index]!))
              yield* claim(index, id, undefined, true)
          })

          for (const step of steps) {
            const server = servers[step.server]!
            const id = sessions[step.session]!
            if (server.stalled && !["wake", "crash", "ring"].includes(step.kind)) continue
            if (step.kind === "claim") yield* claim(step.server, id)
            if (step.kind === "hear") yield* claim(step.server, id, undefined, true)
            if (step.kind === "ring") yield* SessionDoorbell.ring(server.stalled ? db : connections[step.server]!, id)
            // A server ends a turn it no longer has as well: a late end must not give another's claim up.
            if (step.kind === "end") {
              yield* SessionOwnership.release(store(step.server), id)
              if (drains.get(id) === server.owner.id) drains.delete(id)
            }
            if (step.kind === "watch") yield* watch(step.server)
            if (step.kind === "boot") yield* watch(step.server, true)
            if (step.kind === "stall") server.stalled = true
            if (step.kind === "wake") server.stalled = false
            if (step.kind === "crash") yield* replace(step.server, true)
            if (step.kind === "exit") yield* replace(step.server, false)
            if (step.kind === "overtaken" && step.by !== step.server && !servers[step.by]!.stalled) {
              // A dead owner's session, which both of them may take.
              const holder = servers.findIndex((other) => other.owner.id === drains.get(id))
              if (holder >= 0) yield* replace(holder, true)
              let once = true
              yield* claim(step.server, id, () => {
                if (once) Effect.runSync(Effect.suspend(() => ((once = false), claim(step.by, id))))
              })
            }
            for (const session of sessions) {
              const now = yield* row(session)
              const drainer = drains.get(session)
              if (drainer !== undefined) expect(now).toMatchObject({ claimed: expect.any(Number), owner: drainer })
              expect(now?.updated).toBe(1)
            }
          }

          // Whoever is left behind by the rest finds every session that has work and no live owner.
          for (let index = 1; index < SERVERS; index++) yield* replace(index, true)
          servers[0]!.stalled = false
          yield* watch(0)
          for (const session of sessions) {
            const now = yield* row(session)
            if (now!.claimed !== null || now!.doorbell) expect(now!.owner).toBe(servers[0]!.owner.id)
            if (now!.claimed !== null) expect(drains.get(session)).toBe(servers[0]!.owner.id)
          }
          yield* Effect.forEach(servers, (server) => server.stop)
        })

        const context = yield* Effect.context<never>()
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 30 }), (steps) =>
              Effect.runPromiseWith(context)(run(steps).pipe(Effect.orDie)),
            ),
            { numRuns: 150 },
          ),
        )
      }),
    60_000,
  )
})
