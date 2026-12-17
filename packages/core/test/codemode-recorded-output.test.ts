import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { CodeModeAgents } from "@opencode/core/codemode/agents"
import type { SessionStore } from "@opencode/core/session/store"
import { CodeModeAgentsPlugin } from "@opencode/core/tool/plugin/codemode-agents"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"

const childID = Session.ID.make("ses_recorded_output")
const output = Result.getOrThrow(
  CodeModeAgents.output({ type: "object", properties: { value: { type: "number" } }, required: ["value"] }),
)
const id = (seq: number) => SessionMessage.ID.make(`msg_${String(seq).padStart(6, "0")}`)
// An assistant step; the newest one records the output, as a child's last step does.
const step = (seq: number, recorded: boolean) =>
  ({
    id: id(seq),
    type: "assistant",
    content: recorded
      ? [
          {
            type: "tool",
            id: `call_${seq}`,
            name: CodeModeAgents.OUTPUT_TOOL,
            state: { status: "completed", input: { value: seq } },
          },
        ]
      : [{ type: "text", text: "working" }],
  }) as unknown as SessionMessage.Info

// A child's history served the way SessionStore.messages pages it (newest first, a cursor to older ones), counting
// every message it hands back.
const history = (length: number) => {
  const steps = Array.from({ length }, (_, index) => step(index + 1, index + 1 === length))
  const counted = { rows: 0 }
  const read = (input: SessionStore.MessagesInput) =>
    Effect.sync(() => {
      const newest = steps.toReversed()
      const from = input.cursor ? newest.findIndex((message) => message.id === input.cursor!.id) + 1 : 0
      const page = newest.slice(from, input.limit === undefined ? undefined : from + input.limit)
      counted.rows += page.length
      return page
    })
  return { read, counted }
}

describe("a child's recorded output", () => {
  test("reads the same few messages however long the child's history is", async () => {
    const short = history(30)
    const long = history(300)
    expect(await Effect.runPromise(CodeModeAgentsPlugin.readRecordedOutput(short.read, childID, output))).toEqual({
      value: { value: 30 },
    })
    expect(await Effect.runPromise(CodeModeAgentsPlugin.readRecordedOutput(long.read, childID, output))).toEqual({
      value: { value: 300 },
    })
    expect(long.counted.rows).toBeLessThanOrEqual(2 * short.counted.rows)
  })

  test("stops at afterID: an older turn's output is never read", async () => {
    const child = history(300)
    // The output sits in step 300; asking after step 300 finds none, and reads nothing older than it.
    expect(await Effect.runPromise(CodeModeAgentsPlugin.readRecordedOutput(child.read, childID, output, id(300)))).toBe(
      undefined,
    )
  })
})
