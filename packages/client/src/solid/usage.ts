import type { SessionMessageAssistant, SessionMessageInfo } from "../promise"

/**
 * The assistant step whose tokens fill the context window now: the latest one after the last completed
 * compaction and before the revert boundary. Every client shows context usage from this step, so the TUI
 * and the desktop app agree on it.
 */
export function lastAssistantWithUsage(messages: ReadonlyArray<SessionMessageInfo>, boundary?: string) {
  const boundaryIndex = boundary ? messages.findIndex((message) => message.id === boundary) : -1

  if (boundary && boundaryIndex === -1) return undefined
  const end = boundaryIndex === -1 ? messages.length : boundaryIndex

  // One walk back from the end, which stops at whichever comes first, so it does not read the history before it.
  const last = messages.findLast(
    (message, index) =>
      index < end && ((message.type === "compaction" && message.status === "completed") || hasTokens(message)),
  )
  return last && hasTokens(last) ? last : undefined
}

function hasTokens(
  message: SessionMessageInfo,
): message is SessionMessageAssistant & { tokens: NonNullable<SessionMessageAssistant["tokens"]> } {
  return message.type === "assistant" && message.tokens !== undefined
}
