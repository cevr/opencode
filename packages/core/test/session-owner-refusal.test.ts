import { describe, expect } from "bun:test"
import path from "node:path"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { DatabaseOwner } from "@opencode/core/database/owner"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { eq } from "drizzle-orm"
import { Effect, Exit, Scope } from "effect"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Global.node, Database.node, Bus.node, SessionProjector.node, SessionInbox.node, Session.node]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Global.node.replace(tempGlobalLayer),
      Database.node.replace(Database.configured({ path: "store.db" })),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      offlineModels,
    ],
  ),
)

describe("a session another live server drains", () => {
  it.live("refuses what would change it, stores nothing, and takes a prompt once that server is gone", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { db } = yield* Database.Service
      const { data } = yield* Global.Service
      const { id: sessionID } = yield* sessions.create({ location: { directory: AbsolutePath.make(data) } })
      const other = yield* Scope.make()
      const owner = yield* DatabaseOwner.make(path.join(data, "store.db")).pipe(Scope.provide(other))
      yield* db
        .update(SessionTable)
        .set({ time_suspended: 1, owner: owner.id })
        .where(eq(SessionTable.id, sessionID))
        .run()
      const row = db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get()
      const before = yield* row

      const model = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("other") })
      const refused = [
        yield* sessions.prompt({ sessionID, text: "hello" }).pipe(Effect.flip),
        yield* sessions.shell({ sessionID, command: "true" }).pipe(Effect.flip),
        yield* sessions.compact({ sessionID }).pipe(Effect.flip),
        yield* sessions.switchAgent({ sessionID, agent: Agent.ID.make("plan") }).pipe(Effect.flip),
        yield* sessions.switchModel({ sessionID, model }).pipe(Effect.flip),
      ]
      for (const error of refused)
        expect(error).toMatchObject({ _tag: "Session.OwnedError", sessionID, pid: DatabaseOwner.pid(owner.id) })
      expect(refused[0]!.message).toContain(sessionID)
      expect(refused[0]!.message).toContain(String(process.pid))
      expect(yield* row).toEqual(before)
      expect(yield* SessionInbox.list(db, sessionID)).toEqual([])

      yield* Scope.close(other, Exit.void)
      yield* sessions.prompt({ sessionID, text: "hello" })
      expect(yield* SessionInbox.list(db, sessionID)).toHaveLength(1)
    }),
  )
})
