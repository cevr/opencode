import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Global } from "@opencode/util/global"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tempGlobalLayer } from "./fixture/global"
import { recordedSql } from "./fixture/recorded-sql"
import { testEffect } from "./lib/effect"

// Every statement the store runs, so the test can ask SQLite how it plans the outline's part reads.
const recorded = recordedSql()
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, SessionStore.node]), [
    Global.node.replace(tempGlobalLayer),
    Database.node.replace(Database.layerFromClient.pipe(Layer.provide(recorded.layer), Layer.provide(tempGlobalLayer))),
  ]),
)

// A long session's measured shape (a 7.5 GB store, Dec 2026): assistant steps whose parts are tool calls, texts
// and thoughts, a stored part about 5.6 KB. Generated text only.
const MESSAGES = 120
const PARTS: ReadonlyArray<"reasoning" | "tool" | "text"> = ["reasoning", "tool", "text", "tool", "tool", "text"]
const PART_BYTES = 5_600

const seed = (sessionID: Session.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const directory = AbsolutePath.make("/project")
    yield* db.insert(ProjectTable).values({ id: Project.ID.global, worktree: directory, sandboxes: [] }).run()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "s",
        directory,
        version: "test",
        time_created: 0,
        time_updated: 0,
      })
      .run()
    for (let seq = 1; seq <= MESSAGES; seq++) {
      const id = SessionMessage.ID.make(`msg_${String(seq).padStart(6, "0")}`)
      yield* db
        .insert(SessionMessageTable)
        .values({
          id,
          session_id: sessionID,
          seq,
          type: "assistant",
          time_created: seq,
          time_updated: seq,
          data: { agent: "build", content: [], time: { created: seq, completed: seq + 1 } } as never,
        })
        .run()
      yield* db
        .insert(SessionPartTable)
        .values(
          PARTS.map((type, ordinal) => ({
            message_id: id,
            session_id: sessionID,
            ordinal,
            type,
            call_id: type === "tool" ? `call_${seq}_${ordinal}` : null,
            time_created: seq,
            time_updated: seq,
            data: (type === "tool"
              ? {
                  type,
                  id: `call_${seq}_${ordinal}`,
                  name: "shell",
                  state: { status: "completed", input: {}, content: [{ type: "text", text: "x".repeat(PART_BYTES) }] },
                  time: { created: seq },
                }
              : { type, text: "y".repeat(PART_BYTES) }) as never,
          })),
        )
        .run()
    }
  })

describe("session part reads", () => {
  it.effect("the outline reads each step's parts by type: its tool count from the index alone", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_part_reads")
      yield* seed(sessionID)
      const store = yield* SessionStore.Service
      const client = (yield* Database.Service).db.$client!
      recorded.statements.length = 0
      const outline = yield* store.outline({ sessionID })
      expect(outline?.length).toBe(MESSAGES)
      expect(outline?.[0]).toMatchObject({ tools: 3, thoughts: 1 })

      const statement = recorded.statements.find((each) => /json_each/.test(each.query))
      expect(statement).toBeDefined()
      const plan = (yield* client.unsafe<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${statement!.query}`,
        statement!.params,
      )).map((row) => row.detail)
      const partReads = plan.filter((detail) => /session_part/.test(detail))
      // Three part reads per step: its last text, its tool count and its thought count.
      expect(partReads).toHaveLength(3)
      // None reads every part of the step to find the ones of one type: a long session's parts are spread over a
      // multi-GB table, so each row read is a page read, on the event loop.
      for (const detail of partReads) expect(detail).toMatch(/\(message_id=\? AND type=\?\)/)
      // The tool count needs no part row at all.
      expect(partReads.filter((detail) => /COVERING INDEX/.test(detail))).toHaveLength(1)
    }),
  )
})
