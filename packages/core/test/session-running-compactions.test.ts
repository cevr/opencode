import { describe, expect, test } from "bun:test"
import { DateTime, Effect, Schema } from "effect"
import { and, desc, eq, sql } from "drizzle-orm"
import { Database } from "@opencode/core/database/database"
import { DatabaseBatch } from "@opencode/core/database/batch"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { TestDatabase } from "./lib/database"

// Each drain settles the compactions a process death left running (SessionRunner.settleStaleCompactions). Measured on
// the hosts (Dec 17): 0 rows in 0.7 to 1.3 s, because every compaction the session ever completed, each holding its
// summary or replacement window, was parsed to find none running. Its cost must not grow with the session's length.
// Generated text only: a message of a few KB, a completed compaction every 500 messages holding 200 KB.

type DB = Database.Interface["db"]
const encode = Schema.encodeSync(SessionMessage.Info)
const created = DateTime.makeUnsafe(0)
const id = (seq: number) => SessionMessage.ID.make(`msg_${String(seq).padStart(8, "0")}`)

const message = (seq: number, messages: number): SessionMessage.Info =>
  seq === 2 || seq === messages - 1
    ? SessionMessage.CompactionRunning.make({
        id: id(seq),
        type: "compaction",
        status: "running",
        reason: "auto",
        summary: "",
        time: { created },
      })
    : seq % 500 === 0
      ? SessionMessage.CompactionCompleted.make({
          id: id(seq),
          type: "compaction",
          status: "completed",
          reason: "auto",
          summary: "c".repeat(200_000),
          time: { created },
        })
      : SessionMessage.Synthetic.make({ id: id(seq), type: "synthetic", text: "s".repeat(2_000), time: { created } })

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
    const rows = Array.from({ length: messages }, (_, index) => {
      const { id, type, ...data } = encode(message(index + 1, messages))
      return { id: id as SessionMessage.ID, session_id: sessionID, type, seq: index + 1, time_created: index + 1, data }
    })
    for (const batch of DatabaseBatch.insertBatches(SessionMessageTable, rows))
      yield* db.insert(SessionMessageTable).values(batch).run()
  }).pipe(Effect.orDie)

// The read as it was before it had an index of its own, for comparing answers.
const before = (db: DB, sessionID: Session.ID) =>
  db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
        sql`json_extract(${SessionMessageTable.data}, '$.status') = 'running'`,
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)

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
  const sessionID = Session.ID.make("ses_running_compactions")
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* seed(db, sessionID, messages)
    statements.length = 0
    const found = yield* SessionHistory.runningCompactions(db, sessionID)
    const read = statements.find((statement) => statement.sql.includes("'running'"))
    if (!read) throw new Error("no read")
    const plan = (yield* rerun(db, `EXPLAIN QUERY PLAN ${read.sql}`, read.params).pipe(Effect.orDie)) as Array<{
      detail: string
    }>
    const runs: number[] = []
    for (let batch = 0; batch < 7; batch++) {
      const start = performance.now()
      for (let run = 0; run < 10; run++) yield* SessionHistory.runningCompactions(db, sessionID)
      runs.push((performance.now() - start) / 10)
    }
    return {
      ids: found.map((row) => row.id),
      old: (yield* before(db, sessionID)).map((row) => row.id),
      rows: read.rows,
      plan: plan.map((row) => row.detail).join(" | "),
      ms: median(runs),
    }
  }).pipe(Effect.provide(TestDatabase.counted(capture)), Effect.scoped, Effect.runPromise)
}

describe("a drain's running compactions", () => {
  test(
    "are found without reading the session's completed compactions: the cost does not grow with its length",
    async () => {
      const results = [await measure(200), await measure(2_000), await measure(20_000)] as const
      for (const [index, result] of results.entries())
        console.log(
          `running compactions at ${[200, 2_000, 20_000][index]}: rows ${result.rows}, ${result.ms.toFixed(3)} ms, plan ${result.plan}`,
        )
      for (const [index, result] of results.entries()) {
        // The same rows in the same order as the read before.
        expect(result.ids).toEqual(result.old)
        expect(result.ids).toEqual([id([200, 2_000, 20_000][index]! - 1), id(2)])
        expect(result.plan).toContain("session_message_session_running_compaction_idx")
      }
      expect(results[2].ms).toBeLessThanOrEqual(5 * results[0].ms + 0.2)
    },
    { timeout: 120_000 },
  )
})
