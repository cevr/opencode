// expect: Property 'raed' does not exist
// A misspelled field of the step-usage event: the stub declares `SessionStepUsage` as one of `V2Event`'s members, with
// its cost and token fields, so the checker refuses `cache.raed`. Were the event missing, the error would name the
// import instead.
import type { SessionStepUsage, V2Event } from "opencode:plugin"

export function cacheReads(event: SessionStepUsage): number {
  const member: V2Event = event
  return member === event ? event.data.tokens.cache.raed : event.data.cost
}
