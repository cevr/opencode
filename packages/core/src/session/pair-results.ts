export * as SessionPairResults from "./pair-results.js"

import { Message, ToolResultPart, type ToolCallPart } from "@opencode/ai/effect"

/**
 * Puts each local tool call's result directly after the message that called it, which providers require: a request with
 * a result apart from its call, or a call without one, is refused, and so is every later request of the session.
 *
 * A session's own messages always pair. A plugin's hook can put one between a call and its results, and two servers
 * that once drained one session at the same time left histories where such a message stays there for good. What sits
 * between moves after the results; a call with none is answered as interrupted. A result no earlier message called, or
 * a second one for the same call, has no place in a request and is left out. Nothing stored changes.
 */
export const pairResults = (messages: ReadonlyArray<Message>): ReadonlyArray<Message> => {
  if (isPaired(messages)) return messages
  const answers = new Map<Message, { readonly calls: ReadonlyArray<ToolCallPart>; readonly results: Message[] }>()
  // The last message that called an ID and has no result for it yet: providers use an ID again in a later turn.
  const waiting = new Map<string, Message>()
  for (const message of messages) {
    const calls = localCalls(message)
    if (calls.length > 0) {
      answers.set(message, { calls, results: [] })
      for (const call of calls) waiting.set(call.id, message)
    }
    if (message.role !== "tool") continue
    const byCaller = new Map<Message, ToolResultPart[]>()
    for (const part of message.content) {
      if (part.type !== "tool-result") continue
      const caller = waiting.get(part.id)
      if (!caller) continue
      waiting.delete(part.id)
      byCaller.set(caller, [...(byCaller.get(caller) ?? []), part])
    }
    for (const [caller, results] of byCaller)
      answers
        .get(caller)!
        .results.push(
          results.length === message.content.length ? message : Message.make({ ...message, content: results }),
        )
  }
  return messages.flatMap((message) => {
    if (message.role === "tool") return []
    const answer = answers.get(message)
    if (!answer) return [message]
    const answered = new Set(answer.results.flatMap((result) => result.content.flatMap(resultID)))
    const interrupted = answer.calls
      .filter((call) => !answered.has(call.id))
      .map((call) =>
        Message.tool(
          ToolResultPart.make({
            id: call.id,
            name: call.name,
            resultType: "error",
            result: {
              error: { type: "aborted", message: `Tool execution interrupted: ${call.name}` },
              content: [],
            },
          }),
        ),
      )
    return [message, ...answer.results, ...interrupted]
  })
}

const localCalls = (message: Message) =>
  message.role === "assistant"
    ? message.content.filter((part) => part.type === "tool-call").filter((part) => part.providerExecuted !== true)
    : []

const resultID = (part: Message["content"][number]) => (part.type === "tool-result" ? [part.id] : [])

/** Whether every local call has its one result in the tool messages directly after it, as almost every request does. */
const isPaired = (messages: ReadonlyArray<Message>) => {
  const waiting = new Set<string>()
  for (const message of messages) {
    if (message.role === "tool") {
      if (
        !message.content.every(
          (part) => part.type === "tool-result" && (part.providerExecuted || waiting.delete(part.id)),
        )
      )
        return false
      continue
    }
    if (waiting.size > 0) return false
    for (const call of localCalls(message)) waiting.add(call.id)
  }
  return waiting.size === 0
}
