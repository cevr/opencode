import { expect, test } from "bun:test"
import path from "path"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { Effect, Exit } from "effect"
import { DatabaseMigration } from "@opencode/core/database/migration"
import { Global } from "@opencode/util/global"

// The managed service reports each migration its start runs (the client waits for it while it does), so the observer
// is told around exactly the pending ones, and told it ended when one fails.
const run = <A, E>(effect: Effect.Effect<A, E, Global.Service | import("effect/sql").SqlClient.SqlClient>) =>
  Effect.runPromiseExit(
    effect.pipe(
      Effect.provideService(Global.Service, Global.make({ data: path.join(process.cwd(), ".test-data") })),
      Effect.provide(SqliteClient.layer({ filename: ":memory:", disableWAL: true })),
      Effect.scoped,
    ),
  )

test("the migration observer is told around each pending migration, and when one fails", async () => {
  const events: string[] = []
  const observer: DatabaseMigration.Observer = {
    started: (id) => events.push(`started ${id}`),
    ended: (id) => events.push(`ended ${id}`),
  }
  const one = { id: "1_one", statements: ["CREATE TABLE one (id INTEGER)"] }
  const two = { id: "2_two", statements: ["CREATE TABLE two (id INTEGER)"] }
  const broken = { id: "3_broken", statements: ["CREATE TABLE one (id INTEGER)"] }
  const exit = await run(
    Effect.gen(function* () {
      const db = yield* EffectDrizzleSqlite.makeWithDefaults()
      yield* DatabaseMigration.applyOnly(db, [one])
      events.push("restart")
      yield* DatabaseMigration.applyOnly(db, [one, two, broken]).pipe(
        Effect.provideService(DatabaseMigration.Observer, observer),
      )
    }),
  )
  expect(Exit.isFailure(exit)).toBe(true)
  expect(events).toEqual(["restart", "started 2_two", "ended 2_two", "started 3_broken", "ended 3_broken"])
})
