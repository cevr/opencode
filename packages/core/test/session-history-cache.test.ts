import path from "node:path"
import { describe, expect, test } from "bun:test"
import { Context, DateTime, Effect, Exit, Layer, Schema } from "effect"
import { and, eq, gte } from "drizzle-orm"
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
import { InstructionStateTable, SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { TestDatabase } from "./lib/database"
import { tmpdirScoped } from "./fixture/tmpdir"

type DB = Database.Interface["db"]

const encode = Schema.encodeSync(SessionMessage.Info)
const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
const created = DateTime.makeUnsafe(0)

const row = (sessionID: Session.ID, seq: number, message: SessionMessage.Info) => {
  const { id, type, ...data } = encode(message)
  return { id: id as SessionMessage.ID, session_id: sessionID, type, seq, time_created: seq, data }
}
const synthetic = (sessionID: Session.ID, seq: number, text: string) =>
  row(
    sessionID,
    seq,
    SessionMessage.Synthetic.make({ id: SessionMessage.ID.create(), type: "synthetic", text, time: { created } }),
  )
const assistant = (sessionID: Session.ID, seq: number) =>
  row(
    sessionID,
    seq,
    SessionMessage.Assistant.make({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model,
      content: [],
      time: { created },
    }),
  )
const compaction = (sessionID: Session.ID, seq: number, summary: string) =>
  row(
    sessionID,
    seq,
    SessionMessage.CompactionCompleted.make({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "auto",
      summary,
      time: { created },
    }),
  )
const part = (sessionID: Session.ID, messageID: SessionMessage.ID, ordinal: number, text: string) => ({
  message_id: messageID,
  session_id: sessionID,
  ordinal,
  type: "text" as const,
  time_created: ordinal,
  data: SessionHistory.encodePart({ type: "text", text }),
})

const createSession = (db: DB, sessionID: Session.ID) =>
  Effect.gen(function* () {
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: sessionID,
        directory: "/project",
        title: "t",
        version: "t",
      })
      .onConflictDoNothing()
      .run()
    yield* db
      .insert(InstructionStateTable)
      .values({ session_id: sessionID, epoch_start: 0, through_seq: 0, initial_values: {}, current_values: {} })
      .onConflictDoNothing()
      .run()
  }).pipe(Effect.orDie)

const read = (db: DB, sessionID: Session.ID) =>
  SessionHistory.entriesForRunner(db, sessionID, Instructions.empty, "latest").pipe(
    Effect.map((history) => history.entries),
  )
const uncached = (db: DB, sessionID: Session.ID) =>
  read(db, sessionID).pipe(Effect.provideService(SessionHistoryCache.Disabled, true))

const insertRows = (db: DB, rows: ReadonlyArray<ReturnType<typeof row>>) =>
  Effect.forEach(
    DatabaseBatch.insertBatches(SessionMessageTable, rows),
    (batch) => db.insert(SessionMessageTable).values(batch).run(),
    {
      discard: true,
    },
  ).pipe(Effect.orDie)
const insertParts = (db: DB, parts: ReadonlyArray<typeof SessionPartTable.$inferInsert>) =>
  Effect.forEach(
    DatabaseBatch.insertBatches(SessionPartTable, parts),
    (batch) => db.insert(SessionPartTable).values(batch).run(),
    {
      discard: true,
    },
  ).pipe(Effect.orDie)

// Rows of session_message and session_part a statement returned with their `data`, the column every read decodes.
const decodedRows = (sql: string, rows: number) => {
  const select = /^select (.*?) from "session_(message|part)"/.exec(sql)
  return select && select[1]!.includes('"data"') ? rows : 0
}

/** Seeded writes of every kind a Session's history sees, for the generated laws below. */
const writes = (initial: number, sessions: ReadonlyArray<Session.ID>) => {
  // mulberry32: 32-bit integer steps, so no product loses its low bits to floating point.
  let seed = initial
  const random = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0
    let mixed = Math.imul(seed ^ (seed >>> 15), seed | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) % n
  }
  const pick = <A>(items: ReadonlyArray<A>) => items[random(items.length)]
  const messages = (db: DB, sessionID: Session.ID) =>
    db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, sessionID)).all().pipe(Effect.orDie)
  const nextSeq = (db: DB, sessionID: Session.ID) =>
    messages(db, sessionID).pipe(Effect.map((rows) => rows.reduce((max, row) => Math.max(max, row.seq), -1) + 1))
  const operations = {
    append: (db: DB, sessionID: Session.ID) =>
      Effect.gen(function* () {
        const seq = yield* nextSeq(db, sessionID)
        if (random(2) === 0) return yield* insertRows(db, [synthetic(sessionID, seq, `appended ${seq}`)])
        const message = assistant(sessionID, seq)
        yield* insertRows(db, [message])
        yield* insertParts(
          db,
          Array.from({ length: random(3) }, (_, ordinal) => part(sessionID, message.id, ordinal, `part ${ordinal}`)),
        )
      }),
    edit: (db: DB, sessionID: Session.ID) =>
      Effect.gen(function* () {
        const target = pick(yield* messages(db, sessionID))
        if (!target || target.type !== "synthetic") return
        yield* db
          .update(SessionMessageTable)
          .set({ data: { ...target.data, text: `edited ${random(1000)}` } as typeof target.data })
          .where(eq(SessionMessageTable.id, target.id))
          .run()
          .pipe(Effect.orDie)
      }),
    part: (db: DB, sessionID: Session.ID) =>
      Effect.gen(function* () {
        const target = pick((yield* messages(db, sessionID)).filter((message) => message.type === "assistant"))
        if (!target) return
        const parts = yield* db
          .select()
          .from(SessionPartTable)
          .where(eq(SessionPartTable.message_id, target.id))
          .all()
          .pipe(Effect.orDie)
        const existing = pick(parts)
        if (existing && random(3) === 0)
          return yield* db
            .delete(SessionPartTable)
            .where(and(eq(SessionPartTable.message_id, target.id), eq(SessionPartTable.ordinal, existing.ordinal)))
            .run()
            .pipe(Effect.orDie)
        if (existing && random(2) === 0)
          return yield* db
            .update(SessionPartTable)
            .set({ data: SessionHistory.encodePart({ type: "text", text: `changed ${random(1000)}` }) })
            .where(and(eq(SessionPartTable.message_id, target.id), eq(SessionPartTable.ordinal, existing.ordinal)))
            .run()
            .pipe(Effect.orDie)
        const ordinal = parts.reduce((max, item) => Math.max(max, item.ordinal), -1) + 1
        yield* insertParts(db, [part(sessionID, target.id, ordinal, `added ${ordinal}`)])
      }),
    revert: (db: DB, sessionID: Session.ID) =>
      Effect.gen(function* () {
        const target = pick(yield* messages(db, sessionID))
        if (!target) return
        yield* db
          .delete(SessionMessageTable)
          .where(and(eq(SessionMessageTable.session_id, sessionID), gte(SessionMessageTable.seq, target.seq)))
          .run()
          .pipe(Effect.orDie)
      }),
    compact: (db: DB, sessionID: Session.ID) =>
      Effect.gen(function* () {
        yield* insertRows(db, [compaction(sessionID, yield* nextSeq(db, sessionID), `summary ${random(1000)}`)])
      }),
    remove: (db: DB, sessionID: Session.ID) =>
      Effect.gen(function* () {
        // Deleting the session cascades to its messages and parts; it comes back empty to go on.
        yield* db.delete(SessionTable).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
        yield* createSession(db, sessionID)
      }),
    fork: (db: DB, sessionID: Session.ID) =>
      Effect.gen(function* () {
        // The other session becomes a copy of this one, as a fork's history is written.
        const target = sessions.find((id) => id !== sessionID)!
        yield* db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, target)).run().pipe(Effect.orDie)
        const source = yield* messages(db, sessionID)
        const copies = source.map((message) => ({ ...message, id: SessionMessage.ID.create(), session_id: target }))
        yield* insertRows(db, copies)
        for (const [index, message] of source.entries()) {
          const parts = yield* db
            .select()
            .from(SessionPartTable)
            .where(eq(SessionPartTable.message_id, message.id))
            .all()
            .pipe(Effect.orDie)
          yield* insertParts(
            db,
            parts.map((item) => ({ ...item, message_id: copies[index]!.id, session_id: target })),
          )
        }
      }),
  }
  const names = Object.keys(operations) as Array<keyof typeof operations>
  const weights: Record<keyof typeof operations, number> = {
    append: 8,
    edit: 3,
    part: 4,
    revert: 1,
    compact: 1,
    remove: 1,
    fork: 1,
  }
  const bag = names.flatMap((name) => Array<keyof typeof operations>(weights[name]).fill(name))
  return { random, pick, operations, bag }
}

describe("session history cache", () => {
  test("rows read per Step do not grow with the history", async () => {
    const perStep = new Map<number, number>()
    for (const size of [50, 500, 5000]) {
      let rows = 0
      const layer = TestDatabase.counted((sql, count) => void (rows += decodedRows(sql, count)))
      await Effect.gen(function* () {
        const { db } = yield* Database.Service
        const sessionID = Session.ID.make(`ses_history_count_${size}`)
        yield* createSession(db, sessionID)
        // Half assistants with a part each, as a working Session's history is.
        const history = Array.from({ length: size }, (_, seq) =>
          seq % 2 === 0 ? synthetic(sessionID, seq, `tool result ${seq}`) : assistant(sessionID, seq),
        )
        yield* insertRows(db, history)
        yield* insertParts(
          db,
          history.flatMap((message, seq) =>
            message.type === "assistant" ? [part(sessionID, message.id, 0, `text ${seq}`)] : [],
          ),
        )
        yield* read(db, sessionID)
        const steps = 3
        let total = 0
        let seq = size
        let previous = history.at(-1)!
        for (let step = 0; step < steps; step++) {
          // A Step: its assistant and part are written, an earlier part changes (a tool settles), the next Step reads.
          const next = assistant(sessionID, seq++)
          yield* insertRows(db, [next, synthetic(sessionID, seq++, `result ${step}`)])
          yield* insertParts(db, [part(sessionID, next.id, 0, `step ${step}`)])
          if (previous.type === "assistant")
            yield* db
              .update(SessionPartTable)
              .set({ data: SessionHistory.encodePart({ type: "text", text: `settled ${step}` }) })
              .where(eq(SessionPartTable.message_id, previous.id))
              .run()
              .pipe(Effect.orDie)
          previous = next
          rows = 0
          const entries = yield* read(db, sessionID)
          total += rows
          expect(entries).toEqual(yield* uncached(db, sessionID))
        }
        perStep.set(size, total / steps)
      }).pipe(Effect.provide(layer), Effect.runPromise)
    }
    // The new assistant, its part, the result and the settled assistant with its part: the same few rows at any length.
    const at50 = perStep.get(50)!
    expect({ 50: at50, 500: perStep.get(500), 5000: perStep.get(5000) }).toEqual({ 50: at50, 500: at50, 5000: at50 })
    expect(at50).toBeLessThanOrEqual(8)
  }, 60_000)

  test("cached history equals the uncached one across appends, edits, reverts, compactions, deletes, forks and another connection's writes", async () => {
    await Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const filename = path.join(dir.path, "history.db")
      // The first connection migrates the file; the second is another process on the same database.
      const own = Context.get(yield* Layer.build(TestDatabase.file(filename)), Database.Service).db
      const other = Context.get(yield* Layer.build(TestDatabase.file(filename)), Database.Service).db
      const sessions = [Session.ID.make("ses_history_model_a"), Session.ID.make("ses_history_model_b")]
      for (const sessionID of sessions) yield* createSession(own, sessionID)
      const { random, pick, operations, bag } = writes(20261214, sessions)
      for (let step = 0; step < 400; step++) {
        const name = pick(bag)!
        // Most writes are this connection's; one in four is another process's.
        const writer = random(4) === 0 ? other : own
        yield* operations[name](writer, pick(sessions)!)
        for (const sessionID of sessions)
          for (const db of [own, other]) {
            const cached = yield* read(db, sessionID)
            expect({ step, name, sessionID, entries: cached }).toEqual({
              step,
              name,
              sessionID,
              entries: yield* uncached(db, sessionID),
            })
          }
      }
    }).pipe(Effect.scoped, Effect.runPromise)
  }, 120_000)

  test("a history read that fails or rolls back at any statement leaves every later read right", async () => {
    // One statement, chosen at random, fails as a busy database would; the transaction around it rolls back.
    let statements = 0
    let failAt: number | undefined
    let failed: string | undefined
    let rows = 0
    const layer = TestDatabase.counted((sql, count) => {
      rows += decodedRows(sql, count)
      // The counter runs once a statement ran; a BEGIN, COMMIT or SAVEPOINT that ran and then failed would leave SQLite
      // in a transaction the client thinks it never opened, which no real failure does.
      if (/^(begin|commit|rollback|savepoint|release)\b/i.test(sql)) return
      statements++
      if (statements !== failAt) return
      failAt = undefined
      failed = sql
      throw new Error("SQLITE_BUSY: database is locked (injected)")
    })
    await Effect.gen(function* () {
      const { db } = yield* Database.Service
      const sessions = [Session.ID.make("ses_history_fail_a"), Session.ID.make("ses_history_fail_b")]
      for (const sessionID of sessions) yield* createSession(db, sessionID)
      const { random, pick, operations, bag } = writes(20261215, sessions)
      for (const sessionID of sessions) yield* operations.append(db, sessionID)
      const rollback = new Error("rolled back on purpose")
      const failing = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.suspend(() => {
          failAt = statements + 1 + random(30)
          return Effect.exit(effect).pipe(Effect.ensuring(Effect.sync(() => (failAt = undefined))))
        })
      // The ways a read does not finish: a statement fails in the runner's read, or in a transaction around reads and
      // writes, or the transaction around a read rolls back.
      const broken = {
        fails: (sessionID: Session.ID) =>
          Effect.gen(function* () {
            failed = undefined
            const exit = yield* failing(read(db, sessionID))
            // A statement of the cache's own that fails costs that read the cache, never the read.
            if (failed && /history_cache|sqlite_master/.test(failed))
              expect(exit).toEqual(Exit.succeed(yield* uncached(db, sessionID)))
          }),
        failsAround: (sessionID: Session.ID) =>
          failing(
            db.transaction(() =>
              Effect.gen(function* () {
                yield* read(db, sessionID)
                yield* operations[pick(bag)!](db, sessionID)
                yield* read(db, pick(sessions)!)
              }),
            ),
          ),
        rolledBack: (sessionID: Session.ID) =>
          Effect.exit(db.transaction(() => read(db, sessionID).pipe(Effect.andThen(Effect.fail(rollback))))),
      }
      const kinds = Object.keys(broken) as Array<keyof typeof broken>
      const check = Effect.fnUntraced(function* (step: number) {
        for (const sessionID of sessions) {
          const cached = yield* read(db, sessionID)
          expect({ step, sessionID, entries: cached }).toEqual({
            step,
            sessionID,
            entries: yield* uncached(db, sessionID),
          })
        }
      })
      // The connection's first read fails, as the first Step after a start can.
      yield* broken.fails(sessions[0]!)
      for (let step = 0; step < 300; step++) {
        const kind = random(5)
        if (kind < 2) yield* operations[pick(bag)!](db, pick(sessions)!)
        else yield* broken[pick(kinds)!](pick(sessions)!)
        // Not after every step, so failures also follow failures with no good read between.
        if (random(2) === 0) yield* check(step)
      }
      yield* check(300)
      // Still a cache: a Step after all that decodes only what it wrote.
      for (let index = 0; index < 20; index++) yield* operations.append(db, sessions[0]!)
      yield* read(db, sessions[0]!)
      yield* operations.append(db, sessions[0]!)
      rows = 0
      yield* read(db, sessions[0]!)
      expect(rows).toBeLessThanOrEqual(4)
    }).pipe(Effect.provide(layer), Effect.runPromise)
  }, 120_000)

  test("cached history follows only what commits, across writes, reads, commits and rollbacks", async () => {
    await Effect.gen(function* () {
      const { db } = yield* Database.Service
      const sessions = [Session.ID.make("ses_history_tx_a"), Session.ID.make("ses_history_tx_b")]
      for (const sessionID of sessions) yield* createSession(db, sessionID)
      const { random, pick, operations, bag } = writes(20261216, sessions)
      const rollback = new Error("rolled back on purpose")
      const same = Effect.fnUntraced(function* (step: number, where: string) {
        for (const sessionID of sessions) {
          const cached = yield* read(db, sessionID)
          expect({ step, where, sessionID, entries: cached }).toEqual({
            step,
            where,
            sessionID,
            entries: yield* uncached(db, sessionID),
          })
        }
      })
      // A transaction of writes and reads, with transactions nested in it, that commits or rolls back.
      const transaction = (step: number, depth: number): Effect.Effect<void, Error> =>
        db.transaction(() =>
          Effect.gen(function* () {
            for (let index = 1 + random(5); index > 0; index--) {
              const kind = random(5)
              if (kind < 3) yield* operations[pick(bag)!](db, pick(sessions)!)
              else if (kind === 3 || depth >= 2) yield* same(step, `inside at depth ${depth}`)
              else yield* Effect.exit(transaction(step, depth + 1))
            }
            if (random(3) === 0) return yield* Effect.fail(rollback)
          }),
        )
      for (let step = 0; step < 300; step++) {
        if (random(4) === 0) yield* operations[pick(bag)!](db, pick(sessions)!)
        else yield* Effect.exit(transaction(step, 0))
        yield* same(step, "after")
      }
    }).pipe(Effect.provide(TestDatabase.layer), Effect.runPromise)
  }, 120_000)
})
