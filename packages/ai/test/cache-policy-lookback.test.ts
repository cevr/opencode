import { describe, expect, test } from "bun:test"
import { ai, Message, ToolCallPart, ToolResultPart } from "../src/effect.js"
import { applyCachePolicy, gatewayCache } from "../src/cache-policy.js"
import { anthropic } from "../src/providers/anthropic.js"
import type { TextRequest } from "../src/schema/messages.js"
import { languageModel } from "./lib/model.js"

/** How many content blocks back from a breakpoint Anthropic looks for an earlier cache entry. */
const LOOKBACK = 20
const CAP = 4
const MAX_APPENDED = 200
const SEEDS = 5

const model = anthropic({ apiKey: "test" }).model("claude-sonnet-4-5")

const random = (seed: number) => {
  let state = seed
  return (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * below)
  }
}
type Random = ReturnType<typeof random>

const letter = (next: Random, id: string) =>
  next(4) === 0
    ? Message.user([
        { type: "text", text: `${id} first` },
        { type: "text", text: `${id} second` },
      ])
    : Message.user(id)

/** A reply, with the results of the tools it called. */
const reply = (next: Random, id: string): ReadonlyArray<Message> => {
  const calls = Array.from({ length: next(4) }, (_, index) => `${id}_${index}`)
  return [
    Message.assistant([
      { type: "text", text: `${id} says` },
      ...calls.map((call) => ToolCallPart.make({ id: call, name: "lookup", input: {} })),
    ]),
    ...calls.map((call) => Message.tool(ToolResultPart.make({ id: call, name: "lookup", result: "found" }))),
  ]
}

const effort = () => Message.system([{ type: "effort", effort: "high" }])

const conversation = (next: Random): ReadonlyArray<Message> => [
  Message.user("start"),
  ...Array.from({ length: next(4) }, (_, turn) => [...reply(next, `r${turn}`), letter(next, `u${turn}`)]).flat(),
  ...(next(3) === 0 ? [effort()] : []),
]

const request = (messages: ReadonlyArray<Message>, systems = 2) =>
  ai.request({
    model,
    system: Array.from({ length: systems }, (_, index) => ({ type: "text" as const, text: `system ${index}` })),
    tools: [{ name: "lookup", description: "Look up", inputSchema: { type: "object", properties: {} } }],
    messages: [...messages],
  })

const blocks = (applied: TextRequest) => applied.messages.flatMap((message) => message.content)

const letters = (length: number) => Array.from({ length }, (_, index) => Message.user(`letter ${index}`))

/** The block positions of the conversation's breakpoints. */
const marked = (applied: TextRequest) =>
  blocks(applied).flatMap((part, index) => ("cache" in part && part.cache !== undefined ? [index] : []))

const count = (applied: TextRequest) =>
  applied.tools.filter((tool) => tool.type === "tool" && tool.cache !== undefined).length +
  applied.system.filter((part) => part.cache !== undefined).length +
  marked(applied).length

describe("cache lookback", () => {
  test("a request reaches a breakpoint of the previous request however many messages arrived since", () => {
    const missed: Array<string> = []
    let checked = 0
    for (let appended = 1; appended <= MAX_APPENDED; appended++)
      for (let seed = 0; seed < SEEDS; seed++) {
        const next = random(appended * 1000 + seed)
        const before = conversation(next)
        const systems = 1 + next(3)
        const previous = applyCachePolicy(request(before, systems))
        const added = Array.from({ length: appended }, (_, index) => letter(next, `l${index}`))
        const current = applyCachePolicy(request([...before, ...reply(next, "latest"), ...added], systems))
        const entries = marked(previous)
        const reached = marked(current).some((at) => entries.some((entry) => entry <= at && at - entry < LOOKBACK))
        checked++
        if (!reached || count(current) > CAP || count(previous) > CAP) missed.push(`${appended} appended, seed ${seed}`)
      }
    expect({ checked, missed: missed.length, first: missed[0] }).toEqual({
      checked: MAX_APPENDED * SEEDS,
      missed: 0,
      first: undefined,
    })
  })

  test("a request with no earlier reply keeps tools, both system parts and the tail", () => {
    const applied = applyCachePolicy(request([Message.user("one"), Message.user("two")]))
    expect(applied.tools.map((tool) => tool.type === "tool" && tool.cache !== undefined)).toEqual([true])
    expect(applied.system.map((part) => part.cache !== undefined)).toEqual([true, true])
    expect(marked(applied)).toEqual([1])
  })

  test("a short turn keeps both system parts and marks only the tail", () => {
    const applied = applyCachePolicy(request([Message.user("one"), Message.assistant("reply"), ...letters(8)]))
    expect(applied.system.map((part) => part.cache !== undefined)).toEqual([true, true])
    expect(marked(applied)).toEqual([9])
  })

  test("a long turn takes the first system part's breakpoint only when there is no free slot", () => {
    const messages = [Message.user("one"), Message.assistant("reply"), ...letters(30)]
    const full = applyCachePolicy(request(messages))
    expect(full.tools.map((tool) => tool.type === "tool" && tool.cache !== undefined)).toEqual([true])
    expect(full.system.map((part) => part.cache !== undefined)).toEqual([false, true])
    expect(marked(full)).toEqual([0, 31])

    const free = applyCachePolicy({ ...request(messages), tools: [] })
    expect(free.system.map((part) => part.cache !== undefined)).toEqual([true, true])
    expect(marked(free)).toEqual([0, 31])
  })

  test("the previous tail is found past effort markers and before a last-step prompt", () => {
    const applied = applyCachePolicy(
      request([
        Message.user("one"),
        effort(),
        Message.assistant("reply"),
        ...letters(30),
        Message.assistant("This is your last step."),
      ]),
    )
    expect(marked(applied)).toEqual([0, 33])
  })

  test("an explicit tail and Qwen keep one conversation breakpoint", () => {
    const messages = [Message.user("one"), Message.assistant("reply"), ...letters(30)]
    expect(marked(applyCachePolicy({ ...request(messages), cache: { messages: { tail: 1 } } }))).toEqual([31])

    const explicit = gatewayCache("qwen/qwen3.8-max")
    const qwen = applyCachePolicy({
      ...request(messages),
      model: languageModel({ id: "qwen", provider: "test", api: model.api, capabilities: { cache: { explicit } } }),
    })
    expect(qwen.system.map((part) => part.cache !== undefined)).toEqual([true, true])
    expect(marked(qwen)).toEqual([31])
  })
})
