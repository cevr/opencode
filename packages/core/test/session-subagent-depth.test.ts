import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Config } from "@opencode/core/config"
import { SubagentDepth } from "@opencode/core/session/subagent-depth"
import type { SessionSchema } from "@opencode/core/session/schema"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"

const document = (experimental: ConstructorParameters<typeof ConfigExperimental.Info>[0]) =>
  new Document({ type: "document", info: new Info({ experimental: new ConfigExperimental.Info(experimental) }) })

/** The limit `reached` reports for a child of the deepest session in a chain `levels` long. */
const reached = (levels: number, documents: Document[]) => {
  const chain = Array.from(
    { length: levels },
    (_, index) =>
      ({ id: `s${index}`, parentID: index === 0 ? undefined : `s${index - 1}` }) as unknown as SessionSchema.Info,
  )
  const sessions = { get: (id: SessionSchema.ID) => Effect.succeed(chain.find((session) => session.id === id)) }
  const config = { entries: () => Effect.succeed(documents) } as unknown as Config.Interface
  return Effect.runSync(SubagentDepth.reached(chain.at(-1)!, sessions, config))
}

describe("SubagentDepth.reached", () => {
  test("keeps the numeric limits and the default of 2", () => {
    expect([1, 2, 3].map((levels) => reached(levels, []))).toEqual([undefined, undefined, 2])
    expect([1, 2].map((levels) => reached(levels, [document({ subagent_depth: 1 })]))).toEqual([undefined, 1])
    expect(reached(1, [document({ subagent_depth: 0 })])).toBe(0)
  })

  test("never refuses under unbounded or the largest safe integer", () => {
    for (const subagent_depth of ["unbounded", Number.MAX_SAFE_INTEGER] as const)
      expect([1, 6, 50].map((levels) => reached(levels, [document({ subagent_depth })]))).toEqual([
        undefined,
        undefined,
        undefined,
      ])
  })

  test("a project experimental block without subagent_depth keeps the global depth", () => {
    const global = document({ subagent_depth: "unbounded" })
    expect(reached(6, [global, document({ part_rows: false })])).toBeUndefined()
    expect(reached(6, [global, document({ subagent_depth: 3 })])).toBe(3)
  })
})
