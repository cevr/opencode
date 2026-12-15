import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Integration } from "@opencode/core/integration"
import { StepReads } from "@opencode/core/step-reads"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { TestDatabase } from "./lib/database"
import { testEffect } from "./lib/effect"

let selects = 0
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Credential.node, Bus.node, Database.node]), [
    Database.node.replace(
      TestDatabase.counted((sql) => {
        if (/^select .* from "credential"/.test(sql)) selects++
      }),
    ),
  ]),
)

const counted = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    selects = 0
    const value = yield* effect
    return { value, selects }
  })

describe("StepReads", () => {
  it.effect("a Step's preparation reads the saved credentials once, and again after a write", () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const anthropic = Integration.ID.make("anthropic")
      yield* credentials.create({
        integrationID: Integration.ID.make("openai"),
        value: Credential.Key.make({ type: "key", key: "a" }),
      })
      // What a Step's model catalog asks through Integration.list, six times over, some at once.
      const prepare = Effect.all(
        Array.from({ length: 6 }, () => credentials.all()),
        { concurrency: "unbounded" },
      )
      const outside = yield* counted(prepare)
      expect(outside.selects).toBe(6)

      const memo = StepReads.make()
      const inside = yield* counted(prepare.pipe(Effect.provideService(StepReads.Current, memo)))
      expect(inside).toEqual({ value: outside.value, selects: 1 })

      // A credential saved while the Step prepares is read again, once.
      const created = yield* credentials.create({
        integrationID: anthropic,
        value: Credential.Key.make({ type: "key", key: "b" }),
      })
      const after = yield* counted(prepare.pipe(Effect.provideService(StepReads.Current, memo)))
      expect(after.selects).toBe(1)
      expect(after.value[5]).toContainEqual(created)

      // Closed with the Step: nothing it read answers a later read.
      yield* StepReads.close(memo)
      expect((yield* counted(prepare.pipe(Effect.provideService(StepReads.Current, memo)))).selects).toBe(6)
    }),
  )
})
