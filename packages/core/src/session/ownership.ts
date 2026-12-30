export * as SessionOwnership from "./ownership.js"

import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database.js"
import { DatabaseOwner } from "../database/owner.js"
import { OwnedError } from "./error.js"
import type { SessionSchema } from "./schema.js"
import { SessionTable } from "./sql.js"
import { SessionStepRoute } from "./step-route.js"

/**
 * The law of one owner (test/session-one-owner/OneOwner.tla): a Session is drained only by the server instance its row
 * names, `(time_suspended, owner)`. The name passes on only when that instance gave the claim up or is gone
 * (DatabaseOwner), never because it is slow to answer or was told to stop.
 *
 * Every write here is one update whose condition carries the owner it may replace. An instance that is gone never comes
 * back, so reading that before the update is no race: another server that took the Session meanwhile changed the name,
 * and the update matches nothing. A claim that names nobody is one a server from before the column wrote.
 */

type Store = Pick<Database.Interface, "db" | "owner">

const pinned = { time_updated: sql`${SessionTable.time_updated}` }

/** The row's claim is not another live server's: there is none, or its owner is this one, unnamed or gone. */
const free = Effect.fnUntraced(function* (store: Store, sessionID: SessionSchema.ID) {
  const holder = yield* heldBy(store, sessionID, { gone: true })
  return or(
    isNull(SessionTable.time_suspended),
    isNull(SessionTable.owner),
    inArray(SessionTable.owner, holder && store.owner.gone(holder) ? [store.owner.id, holder] : [store.owner.id]),
  )
})

/** The other instance that holds the Session's claim; only a live one, unless `gone` asks for any. */
export const heldBy = Effect.fnUntraced(function* (
  store: Store,
  sessionID: SessionSchema.ID,
  options?: { readonly gone: true },
) {
  const row = yield* store.db
    .select({ owner: SessionTable.owner })
    .from(SessionTable)
    .where(and(eq(SessionTable.id, sessionID), isNotNull(SessionTable.time_suspended)))
    .get()
    .pipe(Effect.orDie)
  if (!row?.owner || row.owner === store.owner.id) return undefined
  return options?.gone || !store.owner.gone(row.owner) ? row.owner : undefined
})

const owned = (sessionID: SessionSchema.ID, holder: string) =>
  new OwnedError({ sessionID, pid: DatabaseOwner.pid(holder) })

/** Fails when another live server holds the Session: for what must not be written into its history. */
export const check = (store: Store, sessionID: SessionSchema.ID) =>
  heldBy(store, sessionID).pipe(
    Effect.flatMap((holder) => (holder === undefined ? Effect.void : Effect.fail(owned(sessionID, holder)))),
  )

/**
 * Takes the Session for this server, or keeps it: the claim and its owner in one update. With `bell`, only a Session
 * whose doorbell rings, taking the doorbell too; answers whether it took one. Fails when another live server holds it.
 * Runs inside the write transaction of `Execution.Started`, before the drain settles or writes anything.
 */
export const take = Effect.fnUntraced(function* (
  store: Store,
  sessionID: SessionSchema.ID,
  options?: { readonly bell: true },
) {
  const taken = yield* store.db
    .update(SessionTable)
    .set({
      time_suspended: sql`coalesce(${SessionTable.time_suspended}, ${Date.now()})`,
      owner: store.owner.id,
      ...(options?.bell ? { doorbell: false } : {}),
      ...pinned,
    })
    .where(
      and(
        eq(SessionTable.id, sessionID),
        yield* free(store, sessionID),
        options?.bell ? and(sql`${SessionTable.doorbell} = 1`, isNull(SessionTable.revert)) : undefined,
      ),
    )
    .returning({ id: SessionTable.id })
    .get()
    .pipe(Effect.orDie)
  if (taken) return true
  yield* check(store, sessionID)
  return false
})

/** Gives the claim up with its owner. A claim another live server holds is not this one's to give up. */
export const release = Effect.fnUntraced(function* (store: Store, sessionID: SessionSchema.ID) {
  const released = yield* store.db
    .update(SessionTable)
    .set({ time_suspended: null, owner: null, resume_attempts: 0, ...pinned })
    .where(and(eq(SessionTable.id, sessionID), yield* free(store, sessionID)))
    .returning({ id: SessionTable.id })
    .get()
    .pipe(Effect.orDie)
  if (released) yield* SessionStepRoute.clear(store.db, [sessionID])
})

/** The instances other than this one that hold claims. */
const holders = (store: Store) =>
  store.db
    .selectDistinct({ owner: SessionTable.owner })
    .from(SessionTable)
    .where(isNotNull(SessionTable.time_suspended))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.flatMap((row) => (row.owner && row.owner !== store.owner.id ? [row.owner] : []))),
    )

/**
 * Takes every claimed Session whose owner is gone, and answers which. `unnamed` takes the claims that name nobody
 * too: right at a server's start, when the one before it is dead, and wrong later, when a server from before the column
 * may be the one that drains them.
 */
export const takeGone = Effect.fnUntraced(function* (store: Store, options?: { readonly unnamed: true }) {
  const gone = (yield* holders(store)).filter(store.owner.gone)
  if (gone.length === 0 && !options?.unnamed) return []
  const taken = yield* store.db
    .update(SessionTable)
    .set({ owner: store.owner.id, ...pinned })
    .where(
      and(
        isNotNull(SessionTable.time_suspended),
        or(inArray(SessionTable.owner, gone), options?.unnamed ? isNull(SessionTable.owner) : undefined),
      ),
    )
    .returning({ id: SessionTable.id })
    .all()
    .pipe(Effect.orDie)
  return taken.map((row) => row.id)
})

/** The claimed Sessions, split by whether another live server holds them. */
export const listClaimed = Effect.fnUntraced(function* (store: Store) {
  const rows = yield* store.db
    .select({ id: SessionTable.id, owner: SessionTable.owner })
    .from(SessionTable)
    .where(isNotNull(SessionTable.time_suspended))
    .all()
    .pipe(Effect.orDie)
  const elsewhere = (owner: string | null) => owner !== null && owner !== store.owner.id && !store.owner.gone(owner)
  return {
    free: rows.filter((row) => !elsewhere(row.owner)).map((row) => row.id),
    elsewhere: rows.filter((row) => elsewhere(row.owner)).map((row) => row.id),
  }
})
