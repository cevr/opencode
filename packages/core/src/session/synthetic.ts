export * as SessionSynthetic from "./synthetic.js"

import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "../database/database.js"
import { SessionAdmission } from "./admission.js"
import { NotFoundError, SyntheticConflictError } from "./error.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { SessionInboxTable } from "./sql.js"
import { SessionStore } from "./store.js"

export const make = Effect.fnUntraced(function* (wake: (id: SessionSchema.ID) => Effect.Effect<void>) {
  const db = (yield* Database.Service).db
  const store = yield* SessionStore.Service
  const inbox = yield* SessionInbox.Service
  return Effect.fn("Session.synthetic")(function* (input: {
    sessionID: SessionSchema.ID
    id?: SessionMessage.ID
    text: string
    description?: string
    metadata?: Record<string, unknown>
    delivery?: SessionInbox.Delivery
    resume?: boolean
    /** Fork (synthetic-archived): who admits it, which decides an archived session's answer (SessionAdmission). */
    source?: SessionAdmission.Source
    /** Fork (synthetic-archived): told the ring's decision for the committed input (the restart sweep's wakes). */
    decided?: (decision: SessionAdmission.Decision) => Effect.Effect<void>
  }) {
    const sessionID = input.sessionID
    const session = yield* store.get(sessionID)
    if (!session) return yield* new NotFoundError({ sessionID })
    // Early refusal; the admitting transaction decides again, atomically with the write.
    const rule = SessionAdmission.rule(input.source)
    if (session.time.archived && rule === "refuse")
      return yield* Effect.die(new SessionAdmission.Refused(sessionID, "archived"))
    const id = input.id ?? SessionMessage.ID.create()
    const resume = input.resume !== false
    const markWake = (sessionID: SessionSchema.ID) =>
      db
        .update(SessionInboxTable)
        .set({ wake_on_restart: true })
        .where(
          and(
            eq(SessionInboxTable.id, id),
            eq(SessionInboxTable.session_id, sessionID),
            eq(SessionInboxTable.type, "synthetic"),
          ),
        )
        .run()
        .pipe(Effect.orDie)
    const decide = SessionAdmission.commit({ db, store, sessionID, inputID: id, rule })
    const admitted = yield* SessionAdmission.refused(
      store,
      sessionID,
      inbox.admit({
        id,
        sessionID,
        item: {
          type: "synthetic",
          // Fork (root turn stays short): a background result waits for a root's turn to end (SessionInbox.backgroundDelivery).
          delivery:
            input.delivery ??
            (SessionInbox.isBackground(input.source, input.metadata) ? SessionInbox.backgroundDelivery(session) : "steer"),
          payload: SessionInbox.SyntheticPayload.make({
            text: input.text,
            description: input.description,
            metadata: input.metadata,
          }),
        },
        // Decided inside the admitting transaction: refused (no row) or held.
        commit: decide,
      }),
    ).pipe(
      Effect.catchTag("SessionInbox.LifecycleConflict", () => new SyntheticConflictError({ sessionID, inputID: id })),
    )
    // The user's own input (no source: an automation's standing instruction, upstream kept) wakes as upstream's does,
    // after the admission and outside any transaction, so a slow wake holds no write lock; as prompt's sourceless path.
    if (rule === "user" && !input.decided) {
      if (!resume || (yield* store.get(sessionID))?.revert) return admitted
      yield* markWake(sessionID)
      yield* wake(sessionID)
      return admitted
    }
    // Rung only now, for the committed row (a retry of the same ID included), in its own transaction under the same
    // rule: a rolled-back admission threw above and rings nothing; a held input rings nothing.
    if (resume || input.decided)
      yield* SessionAdmission.ring({
        db,
        store,
        sessionID,
        inputID: id,
        rule,
        // Marked inside the ring's transaction, only when it wakes: a wake lost to a shutdown or crash is replayed by
        // the next boot until a turn delivers the notice; a held or quiet input is never marked.
        wake: resume ? (id) => markWake(id).pipe(Effect.andThen(wake(id))) : undefined,
        decided: input.decided,
      })
    return admitted
  }, Effect.uninterruptible)
})
