import { describe, expect, test } from "bun:test"
import { Message, ToolCallPart, ToolResultPart } from "@opencode/ai/effect"
import { SessionPairResults } from "@opencode/core/session/pair-results"
import fc from "fast-check"

const call = (id: string) => ToolCallPart.make({ id, name: "read", input: {} })
const calls = (...ids: string[]) => Message.assistant(ids.map(call))
const result = (id: string, value = id) => Message.tool(ToolResultPart.make({ id, name: "read", result: value }))
const user = Message.user

/** The request as roles and call IDs. */
const shape = (messages: ReadonlyArray<Message>) =>
  messages.map((message) =>
    [
      message.role,
      ...message.content.flatMap((part) =>
        part.type === "tool-call" || part.type === "tool-result" ? [part.id] : part.type === "text" ? [part.text] : [],
      ),
    ].join(" "),
  )

describe("pairResults", () => {
  test("leaves a request that pairs as it is", () => {
    const messages = [user("hi"), calls("a", "b"), result("b"), result("a"), user("more")]
    expect(SessionPairResults.pairResults(messages)).toBe(messages)
  })

  test("moves what sits between a call and its results behind them", () => {
    expect(
      shape(
        SessionPairResults.pairResults([
          calls("a", "b"),
          result("a"),
          user("one"),
          user("two"),
          result("b"),
          user("end"),
        ]),
      ),
    ).toEqual(["assistant a b", "tool a", "tool b", "user one", "user two", "user end"])
  })

  test("answers a call that has no result as interrupted", () => {
    const paired = SessionPairResults.pairResults([calls("a"), user("next")])
    expect(shape(paired)).toEqual(["assistant a", "tool a", "user next"])
    expect(paired[1]!.content[0]).toMatchObject({
      type: "tool-result",
      result: { type: "error", value: { error: { message: "Tool execution interrupted: read" } } },
    })
  })

  test("gives an ID used again in a later turn each its own result", () => {
    const paired = SessionPairResults.pairResults([
      calls("a"),
      result("a", "old"),
      user("next"),
      calls("a"),
      user("x"),
      result("a", "new"),
    ])
    expect(shape(paired)).toEqual(["assistant a", "tool a", "user next", "assistant a", "tool a", "user x"])
    expect(paired[4]!.content[0]).toMatchObject({ result: { value: "new" } })
  })

  test("any mix of messages ends with every call answered at once and nothing else lost", () => {
    const message = fc.oneof(
      fc.uniqueArray(fc.constantFrom("a", "b", "c"), { minLength: 1 }).map((ids) => calls(...ids)),
      fc.constantFrom("a", "b", "c").map((id) => result(id)),
      fc.string({ minLength: 1 }).map((text) => user(text)),
    )
    fc.assert(
      fc.property(fc.array(message), (messages) => {
        const paired = SessionPairResults.pairResults(messages)
        const open = new Set<string>()
        for (const message of paired) {
          for (const part of message.content) if (part.type === "tool-result") expect(open.delete(part.id)).toBe(true)
          if (message.role === "tool") continue
          expect(open.size).toBe(0)
          for (const part of message.content) if (part.type === "tool-call") open.add(part.id)
        }
        expect(open.size).toBe(0)
        const others = (all: ReadonlyArray<Message>) => all.filter((message) => message.role !== "tool")
        expect(others(paired)).toEqual(others(messages))
      }),
    )
  })
})
