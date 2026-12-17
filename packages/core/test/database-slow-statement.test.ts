import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect, Logger } from "effect"
import { SqlClient } from "effect/sql"
import { sqliteLayer } from "#sqlite"

// A statement's synchronous run that passes OPENCODE_DB_SLOW_MS logs one warning naming its SQL (placeholders only),
// its rows and its ms; one under it logs nothing.
const lines: Array<{ readonly level: string; readonly text: string }> = []
const logger = Logger.make(({ logLevel, message }) => {
  lines.push({ level: logLevel, text: JSON.stringify(message) })
})

const SECRET = "parameter-value-never-logged"
// About a few hundred ms of pure SQLite work on one call, whatever the machine.
const SLOW =
  "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 4000000) SELECT count(*) AS c, ? AS tag FROM n"
const FAST = "SELECT ? AS tag"

const run = (query: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    return yield* sql.unsafe(query, [SECRET])
  }).pipe(
    Effect.provide(sqliteLayer({ filename: ":memory:", disableWAL: true })),
    Effect.provide(Logger.layer([logger])),
  )

describe("slow statements", () => {
  const previous = process.env.OPENCODE_DB_SLOW_MS
  beforeEach(() => {
    lines.length = 0
    process.env.OPENCODE_DB_SLOW_MS = "100"
  })
  afterEach(() => {
    if (previous === undefined) delete process.env.OPENCODE_DB_SLOW_MS
    else process.env.OPENCODE_DB_SLOW_MS = previous
  })

  test("a statement past the threshold logs one warning with its SQL and no parameter value", async () => {
    const rows = await Effect.runPromise(run(SLOW))
    expect(rows).toHaveLength(1)
    const slow = lines.filter((line) => line.text.includes("WITH RECURSIVE n(x)"))
    expect(slow).toHaveLength(1)
    expect(slow[0]!.level).toBe("Warn")
    expect(slow[0]!.text).toContain("? AS tag")
    expect(slow[0]!.text).toMatch(/"rows":1\b/)
    expect(slow[0]!.text).toMatch(/"ms":\d+/)
    expect(lines.some((line) => line.text.includes(SECRET))).toBe(false)
  })

  test("a statement under the threshold logs nothing", async () => {
    await Effect.runPromise(run(FAST))
    expect(lines.filter((line) => line.text.includes("SELECT ? AS tag"))).toEqual([])
  })
})
