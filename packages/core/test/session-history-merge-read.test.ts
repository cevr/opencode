import { describe, expect, test } from "bun:test"
import { DateTime, Effect, Schema } from "effect"
import { eq, sql } from "drizzle-orm"
import { Database } from "@opencode/core/database/database"
import { DatabaseBatch } from "@opencode/core/database/batch"
import { Instructions } from "@opencode/core/instructions/index"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionHistoryCache } from "@opencode/core/session/history-cache"
import { SessionMessage } from "@opencode/core/session/message"
import { InstructionStateTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { TestDatabase } from "./lib/database"

// The read a Step makes after the history cache holds its session: only the rows written since are read again, by id.
// Measured on the hosts (Dec 17): 3 to 7 rows that took 7.8 to 20.8 s each, in sessions weeks long. Its cost must not
// grow with the session's length. Generated text only, at the measured shape: a stored message of a few KB, every tenth
// one tens of KB.

type DB = Database.Interface["db"]
const encode = Schema.encodeSync(SessionMessage.Info)
const created = DateTime.makeUnsafe(0)
const SMALL = 2_000
const LARGE = 20_000
const EDITED = 3

const synthetic = (sessionID: Session.ID, seq: number) => {
  const { id, type, ...data } = encode(
    SessionMessage.Synthetic.make({
      id: SessionMessage.ID.make(`msg_${String(seq).padStart(8, "0")}`),
      type: "synthetic",
      text: (seq % 10 === 0 ? "l" : "s").repeat(seq % 10 === 0 ? LARGE : SMALL),
      time: { created },
    }),
  )
  return { id: id as SessionMessage.ID, session_id: sessionID, type, seq, time_created: seq, data }
}

const seed = (db: DB, sessionID: Session.ID, messages: number) =>
  Effect.gen(function* () {
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "s",
        directory: "/project",
        title: "t",
        version: "t",
      })
      .run()
    yield* db
      .insert(InstructionStateTable)
      .values({ session_id: sessionID, epoch_start: 0, through_seq: 0, initial_values: {}, current_values: {} })
      .run()
    const rows = Array.from({ length: messages }, (_, index) => synthetic(sessionID, index + 1))
    for (const batch of DatabaseBatch.insertBatches(SessionMessageTable, rows))
      yield* db.insert(SessionMessageTable).values(batch).run()
  }).pipe(Effect.orDie)

const read = (db: DB, sessionID: Session.ID) =>
  SessionHistory.entriesForRunner(db, sessionID, Instructions.empty, "latest").pipe(
    Effect.map((history) => history.entries),
  )

// The captured statement, run again as it was sent: its text with its parameters in place of each "?".
const rerun = (db: DB, text: string, params: ReadonlyArray<unknown>) => {
  const pieces = text.split("?")
  return db.all(
    sql.join(
      pieces.map((piece, index) => (index < params.length ? sql`${sql.raw(piece)}${params[index]}` : sql.raw(piece))),
    ),
  )
}

const median = (values: ReadonlyArray<number>) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!

const measure = (messages: number) => {
  const statements: Array<{ sql: string; rows: number; params: ReadonlyArray<unknown> }> = []
  const capture: TestDatabase.Counter = (sql, rows, params) => statements.push({ sql, rows, params })
  const sessionID = Session.ID.make("ses_merge_read")
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* seed(db, sessionID, messages)
    yield* read(db, sessionID)
    // A Step's writes: three messages near the end change.
    for (let seq = messages - EDITED + 1; seq <= messages; seq++) {
      const row = synthetic(sessionID, seq)
      yield* db
        .update(SessionMessageTable)
        .set({ data: { ...row.data, text: `edited ${seq}` } as typeof row.data })
        .where(eq(SessionMessageTable.id, row.id))
        .run()
        .pipe(Effect.orDie)
    }
    statements.length = 0
    const merged = yield* read(db, sessionID)
    const merge = statements.find((statement) => /from "session_message" where .*"id" in \(/.test(statement.sql))
    if (!merge) throw new Error("no merge read")
    const plan = (yield* rerun(db, `EXPLAIN QUERY PLAN ${merge.sql}`, merge.params).pipe(Effect.orDie)) as Array<{
      detail: string
    }>
    const runs: number[] = []
    for (let batch = 0; batch < 7; batch++) {
      const start = performance.now()
      for (let run = 0; run < 20; run++) yield* rerun(db, merge.sql, merge.params).pipe(Effect.orDie)
      runs.push((performance.now() - start) / 20)
    }
    const uncached = yield* read(db, sessionID).pipe(Effect.provideService(SessionHistoryCache.Disabled, true))
    return {
      rows: merge.rows,
      plan: plan.map((row) => row.detail).join(" | "),
      ms: median(runs),
      equal: JSON.stringify(merged) === JSON.stringify(uncached),
      length: merged.length,
    }
  }).pipe(Effect.provide(TestDatabase.counted(capture)), Effect.scoped, Effect.runPromise)
}

describe("the history cache's merge read", () => {
  test(
    "reads the changed rows by id: its cost does not grow with the session's length",
    async () => {
      const small = await measure(200)
      const middle = await measure(2_000)
      const large = await measure(20_000)
      for (const [messages, result] of [
        [200, small],
        [2_000, middle],
        [20_000, large],
      ] as const)
        console.log(`merge read at ${messages}: rows ${result.rows}, ${result.ms.toFixed(3)} ms, plan ${result.plan}`)
      // The same answer as a read around the cache.
      for (const result of [small, middle, large]) expect(result.equal).toBe(true)
      expect([small.length, middle.length, large.length]).toEqual([200, 2_000, 20_000])
      for (const result of [small, middle, large]) expect(result.rows).toBe(EDITED)
      // Found through the primary key, one id at a time: never a walk of the session's index.
      for (const result of [small, middle, large]) {
        expect(result.plan).toContain("(id=?)")
        expect(result.plan).not.toContain("(session_id=?)")
      }
      expect(large.ms).toBeLessThanOrEqual(5 * small.ms + 0.2)
    },
    { timeout: 120_000 },
  )
})
