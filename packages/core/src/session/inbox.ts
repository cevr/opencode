export * as SessionInbox from "./inbox.js"

import { and, asc, eq, inArray, or } from "drizzle-orm"
import { absurd, Array, Context, DateTime, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import {
  Compaction,
  CompactionPayload,
  Delivery,
  Info,
  Item,
  MediaInfo,
  MediaUser,
  MediaUserPayload,
  Move,
  MovePayload,
  Synthetic,
  SyntheticPayload,
  User,
  UserPayload,
} from "@opencode/schema/session-inbox"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { SessionDoorbell } from "./doorbell.js"
import { NotFoundError } from "./error.js"
import { SessionEvent } from "./event.js"
import { SessionBlob } from "./blob.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionStored } from "./stored.js"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "./sql.js"
import { SessionHistory } from "./history.js"
import type { PluginHooks } from "../plugin/hooks.js"

type DatabaseService = Database.Interface["db"]

export {
  Compaction,
  CompactionPayload,
  Delivery,
  Info,
  Item,
  MediaInfo,
  MediaUser,
  MediaUserPayload,
  Move,
  MovePayload,
  Synthetic,
  SyntheticPayload,
  User,
  UserPayload,
}

/**
 * Which pending input `promote` may consume: "steer" promotes steers only (a step
 * boundary mid-work), while "input" also allows one queued input when no steers are
 * waiting (the idle boundary, where the Session picks up fresh work).
 */
export type Promotable = "input" | "steer"

/**
 * How far past steers a boundary may reach into the queue: "steer" takes steers only, "control"
 * also takes a control at the queue head while queued prompts stay parked, and "input" also takes
 * a queued prompt there.
 */
export type Reach = Promotable | "control"

const decodeItem = Schema.decodeUnknownSync(Item)
const decodeMediaUser = Schema.decodeUnknownSync(MediaUserPayload)
const decodeStoredUser = Schema.decodeUnknownSync(SessionStored.UserPayload)
const encodeStoredUser = Schema.encodeSync(SessionStored.UserPayload)
const decodeSynthetic = Schema.decodeUnknownSync(SyntheticPayload)
const encodeSynthetic = Schema.encodeSync(SyntheticPayload)
// Fork (dfb48031de): a pending compaction's promotion carries its payload (the recorded reason).
const decodeCompaction = Schema.decodeUnknownSync(CompactionPayload)
const encodeCompaction = Schema.encodeSync(CompactionPayload)
const decodeMove = Schema.decodeUnknownSync(MovePayload)
const encodeMove = Schema.encodeSync(MovePayload)
type PendingRef = { readonly id: SessionMessage.ID; readonly sessionID: SessionSchema.ID }

export class LifecycleConflict extends Schema.TaggedError<LifecycleConflict>()("SessionInbox.LifecycleConflict", {
  id: SessionMessage.ID,
}) {}

function matches<Type extends Item["type"]>(
  stored: Info,
  request: PendingRef & { readonly type: Type },
): stored is Extract<Info, { readonly type: Type }> {
  return stored.sessionID === request.sessionID && stored.type === request.type
}

const fromRow = (row: typeof SessionInboxTable.$inferSelect): Info => ({
  id: row.id,
  sessionID: row.session_id,
  time: { created: DateTime.makeUnsafe(row.time_created) },
  ...decodeItem(row),
})

export const find = Effect.fn("SessionInbox.find")(function* (db: DatabaseService, id: SessionMessage.ID) {
  const row = yield* db.select().from(SessionInboxTable).where(eq(SessionInboxTable.id, id)).get().pipe(Effect.orDie)
  if (row === undefined) return undefined
  const [hydrated] = yield* SessionBlob.hydrateInbox(db, [row])
  return hydrated && fromRow(hydrated)
})

const promotedFromMessage = Effect.fn("SessionInbox.promotedFromMessage")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  id: SessionMessage.ID,
  delivery: Delivery,
) {
  const row = yield* db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, id))
    .get()
    .pipe(Effect.orDie)
  if (row === undefined) return undefined
  if (row.session_id !== sessionID || (row.type !== "user" && row.type !== "synthetic"))
    return yield* new LifecycleConflict({ id })
  const [message] = yield* SessionHistory.decodeMessageRows(db, [row]).pipe(Effect.orDie)
  if (!message) return undefined
  const base = { id, sessionID, time: { created: message.time.created }, delivery }
  if (message.type === "user")
    return User.make({
      ...base,
      type: "user",
      payload: UserPayload.make({
        text: message.text,
        files: message.files,
        agents: message.agents,
        skills: message.skills,
        metadata: message.metadata,
      }),
    })
  if (message.type === "synthetic")
    return Synthetic.make({
      ...base,
      type: "synthetic",
      payload: SyntheticPayload.make({
        text: message.text,
        description: message.description,
        metadata: message.metadata,
      }),
    })
})

export type Interface = Effect.Success<ReturnType<typeof make>>

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionInbox") {}

/** Fork (synthetic-archived): a bus whose publish carries `before` in the same transaction (Bus.publishAll). */
const publishingAfter = (
  bus: Bus.Interface,
  before: readonly [Bus.PublishInput, ...Bus.PublishInput[]],
): Pick<Bus.Interface, "publish"> => ({
  publish: (definition, data, options) =>
    bus
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- the admitted input's own durable event
      .publishAll([...before, [definition, data, options] as unknown as Bus.PublishInput])
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- the last payload is that event's
      .pipe(Effect.map((events) => events.at(-1) as never)),
})

export const make = Effect.fn("SessionInbox.make")(function* () {
  const database = yield* Database.Service
  const db = database.db
  const bus = yield* Bus.Service
  const locks = KeyedMutex.makeUnsafe<SessionSchema.ID>()

  const serialized = <A, E, R>(sessionID: SessionSchema.ID, effect: Effect.Effect<A, E, R>) =>
    locks.withLock(sessionID)(effect)

  const publishMutation = <A, E, R>(input: PendingRef, effect: Effect.Effect<A, E, R>) =>
    serialized(input.sessionID, effect).pipe(
      Effect.asVoid,
      // Bus projectors abort their transaction through the defect channel.
      Effect.catchDefect((defect) => (defect instanceof LifecycleConflict ? Effect.fail(defect) : Effect.die(defect))),
    )

  /** First admission wins for matching Session and type, without preparing a new payload. */
  const reconcile = Effect.fn("SessionInbox.reconcile")(function* <Type extends Item["type"]>(request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly type: Type
    readonly delivery: Delivery
  }) {
    const existing =
      (yield* find(db, request.id)) ?? (yield* promotedFromMessage(db, request.sessionID, request.id, request.delivery))
    if (existing === undefined) return undefined
    if (existing.type === "compaction" || !matches(existing, request))
      return yield* new LifecycleConflict({ id: request.id })
    return existing
  })

  /**
   * Admits pending work. `wake` rings the doorbell atomically with the admission; a reconciled
   * duplicate never rings again, so replaying an outbox cannot revive a stopped Session.
   */
  const admit = Effect.fn("SessionInbox.admit")(function* <Type extends Item["type"]>(request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: Item & { readonly type: Type }
    /** Runs inside the admitting transaction (fork: SessionAdmission.commit). */
    readonly commit?: Bus.PublishOptions["commit"]
    /** Fork (synthetic-archived): events of the session published in the same transaction, before the input. */
    readonly before?: readonly Bus.PublishInput[]
    readonly wake?: boolean
  }) {
    const existing = yield* reconcile({ ...request, type: request.item.type, delivery: request.item.delivery })
    if (existing !== undefined) return existing
    const [first, ...rest] = request.before ?? []
    const events = first ? publishingAfter(bus, [first, ...rest]) : bus
    // Fork (synthetic-archived): the admission's own decision runs first; a refusal rolls back the ring with it.
    const ring = request.wake ? () => SessionDoorbell.ring(db, request.sessionID) : undefined
    const decide = request.commit
    const commit = decide && ring ? (seq: number) => decide(seq).pipe(Effect.andThen(ring())) : (decide ?? ring)
    const admitted = yield* events
      .publish(
        SessionEvent.InboxEnqueued,
        {
          inboxID: request.id,
          sessionID: request.sessionID,
          item: request.item,
        },
        commit ? { commit } : undefined,
      )
      .pipe(
        Effect.map((event) =>
          Info.make({
            id: request.id,
            sessionID: request.sessionID,
            time: { created: DateTime.makeUnsafe(event.created) },
            ...request.item,
          }),
        ),
        Effect.catchDefect(
          (defect): Effect.Effect<Info, LifecycleConflict | NotFoundError> =>
            defect instanceof NotFoundError
              ? Effect.fail(defect)
              : defect instanceof LifecycleConflict
                ? find(db, request.id).pipe(
                    Effect.flatMap((stored) => (stored === undefined ? Effect.fail(defect) : Effect.succeed(stored))),
                  )
                : Effect.die(defect),
        ),
      )
    if (!matches(admitted, { ...request, type: request.item.type }))
      return yield* new LifecycleConflict({ id: request.id })
    return admitted
  })

  /** Admits a compaction request, coalescing with a pending one. Every accepted request rings the doorbell. */
  const admitCompaction = Effect.fn("SessionInbox.admitCompaction")(function* (input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly delivery: Delivery
    readonly reason?: SessionMessage.CompactionReason
    readonly wake?: boolean
  }) {
    const wake = input.wake ?? true
    const coalesced = <A>(item: A) =>
      (wake ? SessionDoorbell.ring(db, input.sessionID) : Effect.void).pipe(Effect.as(item))
    return yield* serialized(
      input.sessionID,
      Effect.gen(function* () {
        const exact = yield* find(db, input.id)
        if (exact) {
          if (exact.type === "compaction" && exact.sessionID === input.sessionID) return yield* coalesced(exact)
          return yield* new LifecycleConflict({ id: input.id })
        }
        if (yield* promotedFromMessage(db, input.sessionID, input.id, input.delivery))
          return yield* new LifecycleConflict({ id: input.id })
        const pending = yield* db
          .select()
          .from(SessionInboxTable)
          .where(and(eq(SessionInboxTable.session_id, input.sessionID), eq(SessionInboxTable.type, "compaction")))
          .orderBy(asc(SessionInboxTable.enqueued_seq))
          .limit(1)
          .get()
          .pipe(Effect.orDie)
        if (pending) {
          const item = fromRow(pending)
          if (item.type === "compaction") return yield* coalesced(item)
          return yield* Effect.die(new Error(`Expected pending compaction ${pending.id}`))
        }
        return yield* admit({
          id: input.id,
          sessionID: input.sessionID,
          item: {
            type: "compaction",
            payload: input.reason ? { reason: input.reason } : {},
            delivery: input.delivery,
          },
          wake,
        })
      }),
    )
  })

  const cancel = Effect.fn("SessionInbox.cancel")((input: PendingRef) =>
    publishMutation(
      input,
      bus.publish(SessionEvent.InboxCancelled, {
        sessionID: input.sessionID,
        inboxID: input.id,
      }),
    ),
  )

  const steer = Effect.fn("SessionInbox.steer")((input: PendingRef) =>
    publishMutation(
      input,
      bus.publish(
        SessionEvent.InboxDeliveryChanged,
        {
          sessionID: input.sessionID,
          inboxID: input.id,
          delivery: "steer",
        },
        { commit: () => SessionDoorbell.ring(db, input.sessionID) },
      ),
    ),
  )

  const queue = Effect.fn("SessionInbox.queue")((input: PendingRef) =>
    publishMutation(
      input,
      bus.publish(SessionEvent.InboxDeliveryChanged, {
        sessionID: input.sessionID,
        inboxID: input.id,
        delivery: "queue",
      }),
    ),
  )

  /**
   * Promotes pending input into visible messages and returns the promoted count,
   * or undefined when the runner must first handle a pending control.
   * Steered compaction takes priority over pending prompts, without crossing a move.
   * Only the "input" scope may fall through to one queued input, which the
   * `experimental.queue.deliver` hook may merge with the queued user prompts behind it.
   */
  const promote = Effect.fn("SessionInbox.promote")(
    (
      sessionID: SessionSchema.ID,
      scope: Promotable,
      hooks?: Pick<PluginHooks.Interface, "trigger">,
      /** Fork (held notices): this promotion starts a turn, so the held notices ride with it. */
      starts?: boolean,
    ) => serialized(sessionID, promoteUnlocked(db, bus, sessionID, scope, hooks, starts)),
  )

  return {
    list: (sessionID: SessionSchema.ID) => list(db, sessionID),
    serialized,
    promote,
    reconcile,
    admit,
    admitCompaction,
    cancel,
    steer,
    queue,
  }
})

export const layer = Layer.effect(Service, make())

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Bus.node] })

export const projectAdmitted = Effect.fn("SessionInbox.projectAdmitted")(function* (
  db: DatabaseService,
  request: {
    readonly enqueuedSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: Item
    readonly timeCreated: number
  },
) {
  // Abort the publish transaction with NotFoundError (via defect channel, matching LifecycleConflict)
  // if the Session was removed concurrently, instead of dying on the session_inbox foreign-key constraint.
  const session = yield* db
    .select({ id: SessionTable.id })
    .from(SessionTable)
    .where(eq(SessionTable.id, request.sessionID))
    .get()
    .pipe(Effect.orDie)
  if (session === undefined) return yield* Effect.die(new NotFoundError({ sessionID: request.sessionID }))
  const message = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, request.id))
    .get()
    .pipe(Effect.orDie)
  if (message !== undefined) return yield* Effect.die(new LifecycleConflict({ id: request.id }))
  const payload =
    request.item.type === "user"
      ? encodeStoredUser(yield* SessionBlob.externalizePayload(request.item.payload))
      : request.item.type === "synthetic"
        ? encodeSynthetic(request.item.payload)
        : request.item.type === "compaction"
          ? encodeCompaction(request.item.payload)
          : encodeMove(request.item.payload)
  const stored = yield* db
    .insert(SessionInboxTable)
    .values({
      id: request.id,
      session_id: request.sessionID,
      type: request.item.type,
      payload,
      delivery: request.item.delivery,
      enqueued_seq: request.enqueuedSeq,
      time_created: request.timeCreated,
    })
    .onConflictDoNothing()
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!stored) return yield* Effect.die(new LifecycleConflict({ id: request.id }))
  yield* SessionBlob.recordRefs(
    db,
    { sessionID: request.sessionID, messageID: request.id, seq: request.enqueuedSeq },
    payload,
  )
})

/**
 * Consume one pending row at promotion. The row's content feeds the projected
 * message insert inside the same event transaction; the deleted row is what
 * makes the table pending-only.
 */
export const projectDelivered = Effect.fn("SessionInbox.projectDelivered")(function* (
  db: DatabaseService,
  input: PendingRef,
) {
  const deleted = yield* db
    .delete(SessionInboxTable)
    .where(and(eq(SessionInboxTable.id, input.id), eq(SessionInboxTable.session_id, input.sessionID)))
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (!deleted) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  return delivered(deleted)
})

/** A consumed row with its payload as stored, so user file refs reach the message without their blobs. */
export type Delivered =
  | { readonly id: SessionMessage.ID; readonly type: "user"; readonly payload: SessionStored.UserPayload }
  | { readonly id: SessionMessage.ID; readonly type: "synthetic"; readonly payload: SyntheticPayload }
  | { readonly id: SessionMessage.ID; readonly type: "compaction" | "move" }

const delivered = (row: typeof SessionInboxTable.$inferSelect): Delivered => {
  if (row.type === "user") return { id: row.id, type: "user", payload: decodeStoredUser(row.payload) }
  if (row.type === "synthetic") return { id: row.id, type: "synthetic", payload: decodeSynthetic(row.payload) }
  return { id: row.id, type: row.type }
}

export const projectCancelled = Effect.fn("SessionInbox.projectCancelled")(function* (
  db: DatabaseService,
  input: PendingRef,
) {
  const deleted = yield* db
    .delete(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.id, input.id),
        eq(SessionInboxTable.session_id, input.sessionID),
        or(eq(SessionInboxTable.delivery, "queue"), eq(SessionInboxTable.delivery, "steer")),
      ),
    )
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!deleted) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  yield* SessionBlob.releaseMessage(db, input.sessionID, input.id)
})

export const projectDeliveryChanged = Effect.fn("SessionInbox.projectDeliveryChanged")(function* (
  db: DatabaseService,
  input: PendingRef & { readonly delivery: Delivery },
) {
  const updated = yield* db
    .update(SessionInboxTable)
    .set({ delivery: input.delivery })
    .where(
      and(
        eq(SessionInboxTable.id, input.id),
        eq(SessionInboxTable.session_id, input.sessionID),
        eq(SessionInboxTable.delivery, input.delivery === "steer" ? "queue" : "steer"),
      ),
    )
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!updated) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

const listRows = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  db
    .select()
    .from(SessionInboxTable)
    .where(eq(SessionInboxTable.session_id, sessionID))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)

export const list = Effect.fn("SessionInbox.list")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return (yield* SessionBlob.hydrateInbox(db, yield* listRows(db, sessionID))).map(fromRow)
})

/** Promotable inbox rows across Sessions, oldest first by admission order; held input ({@link holding}) is none. */
export const listPromotable = Effect.fn("SessionInbox.listPromotable")(function* (
  db: DatabaseService,
  sessionIDs: ReadonlyArray<SessionSchema.ID>,
) {
  if (sessionIDs.length === 0) return []
  const rows = yield* db
    .select({
      sessionID: SessionInboxTable.session_id,
      type: SessionInboxTable.type,
      delivery: SessionInboxTable.delivery,
      id: SessionInboxTable.id,
      payload: SessionInboxTable.payload,
      owed: SessionDoorbell.owed,
    })
    .from(SessionInboxTable)
    .innerJoin(SessionTable, eq(SessionTable.id, SessionInboxTable.session_id))
    .where(
      and(inArray(SessionInboxTable.session_id, sessionIDs), inArray(SessionInboxTable.type, ["user", "synthetic"])),
    )
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)
  return rows.flatMap((row) => {
    if (row.type !== "user" && row.type !== "synthetic") return []
    if (row.delivery !== "steer" && row.delivery !== "queue") return []
    if (isHeld(promotion(row))) return []
    return [{ sessionID: row.sessionID, type: row.type, delivery: row.delivery, owed: row.owed === 1 }]
  })
})

/** {@link list} for clients that fetch media themselves: files stored in `blob` stay `media:` refs. */
export const listWithRefs = Effect.fn("SessionInbox.listWithRefs")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const kept = yield* SessionBlob.keepInboxRefs(db, yield* listRows(db, sessionID))
  return kept.rows.map((row): MediaInfo => {
    if (row.type !== "user") return fromRow(row)
    const payload = decodeMediaUser(row.payload)
    return MediaUser.make({
      id: row.id,
      sessionID: row.session_id,
      time: { created: DateTime.makeUnsafe(row.time_created) },
      type: "user",
      payload: payload.files ? { ...payload, files: SessionBlob.describe(payload.files, kept.meta) } : payload,
      delivery: row.delivery,
    })
  })
})

export const moveIDs = Effect.fn("SessionInbox.moveIDs")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(and(eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.type, "move")))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)
})

/** A pending prompt, promoted by id. */
export type Prompt = {
  readonly id: SessionMessage.ID
  readonly type: "user" | "synthetic"
  readonly delivery: Delivery
  /**
   * Fork (held notices): set on held input ({@link holding}), which wakes nothing: the child a waiting notice is of (only
   * a child's latest is delivered), else the input's own ID, as each held report or plugin's input is delivered.
   */
  readonly held?: string
  /**
   * Fork (held notices): the child whose news this input is (its metadata's `childID`), which drops that child's held
   * notice. Never set on a plugin's held input.
   */
  readonly child?: string
}

/**
 * Fork (held notices): the source of a child's notice that it ended its turn still waiting on its own background work
 * (execution/subagent-report.ts `tellWaiting`). Such a notice gives its parent nothing to act on, so it is held: no
 * boundary plans it, it starts no turn and steers no running one, and it is delivered with the parent's next turn
 * that other input starts, oldest first and at most the latest one per child. Any other input of that child (its
 * report, failure, cancellation, or a question that names it) drops it when promoted. The rule mirrors mods'
 * subagents/child-wake.ts: `delivery` (waiting holds, every other kind wakes), `fold` and `release`.
 */
export const HELD_SOURCE = "subagent-waiting"

/**
 * Fork (waiting report): the source of a child's progress notice: what it said while work it started still runs
 * (execution/subagent-report.ts `tellProgress`). It wakes the parent as a report does, and a plugin may hold it as one,
 * but it settles nothing: the child's task is still open.
 */
export const PROGRESS_SOURCE = "subagent-progress"

/** Fork (waiting report): whether a synthetic message says that its child still waits on work, so is no result of it. */
export const saysWaiting = (metadata: { readonly [key: string]: unknown } | undefined) =>
  metadata?.source === HELD_SOURCE || metadata?.source === PROGRESS_SOURCE

/**
 * Fork (plugin holds): whether a synthetic message is held input, and what it is: `waiting`, a child's waiting notice
 * ({@link HELD_SOURCE}); `report`, a child's report or progress a plugin answered "held" for (`experimental.subagent.report`); or
 * `plugin`, any other message a sender marked `metadata.held: true` under a `metadata.source` of its own. All three
 * start no turn and steer none, wait in the inbox (a restart included) and are delivered once with the next turn's
 * start. Only the first two are about a child: a reader that looks for a child's news skips `plugin`.
 */
export const holding = (
  metadata: { readonly [key: string]: unknown } | undefined,
): "waiting" | "report" | "plugin" | undefined => {
  const source = metadata?.source
  if (source === HELD_SOURCE) return typeof metadata?.childID === "string" ? "waiting" : undefined
  if (metadata?.held !== true || typeof source !== "string" || source === "") return undefined
  return (source === "subagent" || source === PROGRESS_SOURCE) && typeof metadata.childID === "string"
    ? "report"
    : "plugin"
}

/** Fork (plugin holds): {@link holding} of a pending item: input that keeps no session working and that nobody waits for. */
export const isHeldItem = (item: { readonly type: string; readonly payload?: unknown }) => {
  if (item.type !== "synthetic" || typeof item.payload !== "object" || item.payload === null) return false
  const metadata = "metadata" in item.payload ? item.payload.metadata : undefined
  return typeof metadata === "object" && metadata !== null && holding({ ...metadata }) !== undefined
}

/** A pending control the runner handles itself; only a compaction's (its recorded reason) or a move's payload is read. */
export type Control =
  | {
      readonly id: SessionMessage.ID
      readonly type: "compaction"
      readonly delivery: Delivery
      readonly payload: CompactionPayload
    }
  | {
      readonly id: SessionMessage.ID
      readonly type: "move"
      readonly delivery: Delivery
      readonly payload: MovePayload
    }

/** What a boundary decides on. */
export type Promotion = Prompt | Control

/**
 * What one boundary does with the pending inbox: handle a control first, promote prompts, or
 * nothing, either because every pending item is parked in the queue or because none is pending.
 */
export type Boundary =
  | { readonly _tag: "Control"; readonly item: Control }
  | { readonly _tag: "Promote"; readonly items: Array.NonEmptyReadonlyArray<Prompt> }
  | { readonly _tag: "Parked" }
  | { readonly _tag: "Empty" }

/**
 * Plans one boundary over the pending items in admission order. Steers go first: a steered
 * compaction ahead of every steered prompt before the first steered move, otherwise the steered
 * prompts up to the first steered control. With no steers, the queue head goes alone, if the
 * reach allows its kind.
 */
export function plan(all: ReadonlyArray<Promotion>, reach: Reach): Boundary {
  // Fork (held notices): a held notice is never this boundary's work; it rides with a turn's start (`promote`).
  const pending = all.filter((item) => !isHeld(item))
  const steers = pending.filter((item) => item.delivery === "steer")
  const prompts = Array.takeWhile(steers, isPrompt)
  const control = steers.find(isControl)
  // A move changes the context's Location: never pull compaction across it. Within that boundary,
  // compact before promoting even earlier steers so their text stays verbatim after the checkpoint,
  // not inside its summary.
  if (control && (prompts.length === 0 || control.type === "compaction")) return { _tag: "Control", item: control }
  if (Array.isReadonlyArrayNonEmpty(prompts)) return { _tag: "Promote", items: prompts }
  const queued = pending.find((item) => item.delivery === "queue")
  if (!queued) return { _tag: "Empty" }
  if (isPrompt(queued)) return reach === "input" ? { _tag: "Promote", items: [queued] } : { _tag: "Parked" }
  return reach === "steer" ? { _tag: "Parked" } : { _tag: "Control", item: queued }
}

/** Whether a drain has work at this boundary. */
export const drainable = (boundary: Boundary) => boundary._tag === "Control" || boundary._tag === "Promote"

/** The item this boundary handles first, if any. */
export const head = (boundary: Boundary): Promotion | undefined =>
  boundary._tag === "Control" ? boundary.item : boundary._tag === "Promote" ? boundary.items[0] : undefined

const kind = (type: Item["type"]): "prompt" | "control" => {
  switch (type) {
    case "user":
    case "synthetic":
      return "prompt"
    case "compaction":
    case "move":
      return "control"
    default:
      return absurd(type)
  }
}

const isPrompt = (item: Promotion): item is Prompt => kind(item.type) === "prompt"

const isHeld = (item: Promotion): item is Prompt & { readonly held: string } =>
  "held" in item && item.held !== undefined

/**
 * Fork (held notices): what a promotion of `promoted` (real input) does with the held notices among `pending`: those
 * superseded (an older one of the same child, or one of a child the promoted input or a later held report is news of)
 * are dropped, and the rest ride along when the promotion starts a turn, oldest first. A held report and a plugin's
 * held input are never superseded.
 */
export function held(pending: ReadonlyArray<Promotion>, promoted: ReadonlyArray<Prompt>, starts: boolean) {
  const notices = pending.filter(isHeld)
  const news = new Set(promoted.flatMap((item) => (item.child === undefined ? [] : [item.child])))
  const latest = new Map(notices.map((item) => [item.held, item.id]))
  // A held report is pending news of its child: it supersedes the notices before it, as the report it is would.
  const reported = new Map(notices.flatMap((item, index) => (item.child === undefined ? [] : [[item.child, index]])))
  const live = (item: (typeof notices)[number], index: number) =>
    !news.has(item.held) && latest.get(item.held) === item.id && (reported.get(item.held) ?? -1) < index
  return {
    drop: notices.filter((item, index) => !live(item, index)),
    ride: starts ? notices.filter(live) : [],
  }
}

const isControl = (item: Promotion): item is Control => kind(item.type) === "control"

/** Reads the pending inbox and plans its next boundary. */
export const boundary = Effect.fn("SessionInbox.boundary")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  reach: Reach,
) {
  return plan(yield* pending(db, sessionID), reach)
})

/** Which pending rows count: "input" means any item in either delivery mode. */
export type Scope = "input" | Delivery

export const has = Effect.fn("SessionInbox.has")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  scope: Scope,
) {
  // Fork (held notices): a held notice is no pending input: it keeps no Session working.
  return (yield* pending(db, sessionID)).some(
    (item) =>
      !isHeld(item) &&
      (scope === "input" ? item.delivery === "steer" || item.delivery === "queue" : item.delivery === scope),
  )
})

const publish = Effect.fn("SessionInbox.publish")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  items: ReadonlyArray<Prompt>,
) {
  yield* Effect.forEach(
    items,
    (item) =>
      bus
        .publish(SessionEvent.InboxDelivered, {
          sessionID,
          inboxID: item.id,
        })
        .pipe(
          Effect.catchDefect((defect) =>
            defect instanceof LifecycleConflict
              ? promotedFromMessage(db, sessionID, item.id, item.delivery).pipe(
                  Effect.flatMap((stored) => (stored !== undefined ? Effect.void : Effect.die(defect))),
                  Effect.orDie,
                )
              : Effect.die(defect),
          ),
        ),
    { discard: true },
  )
  return items.length
})

const promoteUnlocked = (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  scope: Promotable,
  hooks?: Pick<PluginHooks.Interface, "trigger">,
  starts = false,
) =>
  Effect.gen(function* () {
    const rows = yield* pending(db, sessionID)
    const next = plan(rows, scope)
    if (next._tag === "Control") return undefined
    if (next._tag !== "Promote") {
      // Fork (plugin holds): a turn started without input (an explicit resume) reads what a plugin held.
      const kept = starts ? held(rows, [], true).ride.filter((item) => item.held === item.id) : []
      return kept.length === 0 ? 0 : yield* publish(db, bus, sessionID, kept)
    }
    // Fork (held notices): the held notices this promotion supersedes go; the rest ride with a turn's start, first.
    const notices = held(rows, next.items, starts)
    yield* Effect.forEach(notices.drop, (item) => dropHeld(bus, sessionID, item.id), { discard: true })
    const riding = notices.ride.length === 0 ? 0 : yield* publish(db, bus, sessionID, notices.ride)
    if (next.items[0].delivery === "steer") return riding + (yield* publish(db, bus, sessionID, next.items))
    const promoted =
      riding + (yield* publish(db, bus, sessionID, [yield* mergeQueued(db, bus, hooks, sessionID, next.items[0])]))
    // Admission does not take the inbox lock: steers admitted while the queued prompt was
    // published join it at this boundary.
    const joined = plan(yield* pending(db, sessionID), "steer")
    return promoted + (joined._tag === "Promote" ? yield* publish(db, bus, sessionID, joined.items) : 0)
  })

/** Fork (held notices): a superseded held notice leaves the inbox; one already taken is gone already. */
const dropHeld = (bus: Bus.Interface, sessionID: SessionSchema.ID, inboxID: SessionMessage.ID) =>
  bus.publish(SessionEvent.InboxCancelled, { sessionID, inboxID }).pipe(
    Effect.asVoid,
    Effect.catchDefect((defect) => (defect instanceof LifecycleConflict ? Effect.void : Effect.die(defect))),
  )

/**
 * Promotes pending input into visible messages and returns the promoted count,
 * or undefined when the runner must first handle a pending control.
 * Steered compaction takes priority over pending prompts, without crossing a move.
 * Only the "input" scope may fall through to one queued input, which the
 * `experimental.queue.deliver` hook may merge with the queued user prompts behind it.
 * Fork (held notices): `starts` is a turn's start, which the held notices ride with.
 */
export const promote = Effect.fn("SessionInbox.promote")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  scope: Promotable,
  hooks?: Pick<PluginHooks.Interface, "trigger">,
  starts?: boolean,
) {
  const inbox = yield* Service
  return yield* inbox.serialized(sessionID, promoteUnlocked(db, bus, sessionID, scope, hooks, starts))
})

const pending = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  db
    .select({
      id: SessionInboxTable.id,
      type: SessionInboxTable.type,
      delivery: SessionInboxTable.delivery,
      payload: SessionInboxTable.payload,
    })
    .from(SessionInboxTable)
    .where(eq(SessionInboxTable.session_id, sessionID))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie, Effect.map(Array.map(promotion)))

const promotion = (
  row: Pick<typeof SessionInboxTable.$inferSelect, "id" | "type" | "delivery" | "payload">,
): Promotion => {
  if (row.type === "move") return { id: row.id, type: "move", delivery: row.delivery, payload: decodeMove(row.payload) }
  if (row.type === "compaction")
    return { id: row.id, type: "compaction", delivery: row.delivery, payload: decodeCompaction(row.payload) }
  if (row.type === "user") return { id: row.id, type: row.type, delivery: row.delivery }
  // Fork (held notices): a child's held waiting notice, and the child other input is news of.
  const metadata = decodeSynthetic(row.payload).metadata
  const child = typeof metadata?.childID === "string" ? metadata.childID : undefined
  const base = { id: row.id, type: row.type, delivery: row.delivery }
  const hold = holding(metadata)
  if (hold === "waiting") return { ...base, held: child }
  if (hold === "plugin") return { ...base, held: row.id }
  return { ...base, ...(hold === "report" ? { held: row.id } : {}), ...(child === undefined ? {} : { child }) }
}

/**
 * The queued prompts of `type` from the oldest queued row, oldest first, up to the first queued row of another type.
 * Fork (background digest): of synthetic rows, a child's held notice is passed over (it rides with a turn's start).
 */
const queuedRun = (db: DatabaseService, sessionID: SessionSchema.ID, type: "user" | "synthetic") =>
  db
    .select()
    .from(SessionInboxTable)
    .where(and(eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.delivery, "queue")))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((all) => {
        const rows = all.filter((row) => !isHeld(promotion(row)))
        const end = rows.findIndex((row) => row.type !== type)
        return end === -1 ? rows : rows.slice(0, end)
      }),
    )

type Mention = { readonly start: number; readonly end: number; readonly text: string }
const shifted = <T extends { readonly mention?: Mention }>(items: ReadonlyArray<T> | undefined, by: number) =>
  (items ?? []).map((item) =>
    item.mention
      ? { ...item, mention: { ...item.mention, start: item.mention.start + by, end: item.mention.end + by } }
      : item,
  )

/** One user payload of `payloads` in order: the texts joined by `separator`, each attachment's mention moved with its text. */
export const mergePayloads = (payloads: ReadonlyArray<UserPayload>, separator: string): UserPayload => {
  let text = ""
  const files: NonNullable<UserPayload["files"]>[number][] = []
  const agents: NonNullable<UserPayload["agents"]>[number][] = []
  const skills: NonNullable<UserPayload["skills"]>[number][] = []
  payloads.forEach((payload, index) => {
    if (index > 0) text += separator
    const at = text.length
    text += payload.text
    files.push(...shifted(payload.files, at))
    agents.push(...shifted(payload.agents, at))
    skills.push(...shifted(payload.skills, at))
  })
  return UserPayload.make({
    text,
    files: files.length ? files : undefined,
    agents: agents.length ? agents : undefined,
    skills: skills.length ? skills : undefined,
    metadata: payloads[0]?.metadata,
  })
}

/**
 * Fork (queue merge): the prompt an idle boundary delivers: the queue head, or, when the
 * `experimental.queue.deliver` hook takes two or more of the queued user prompts, one new queued
 * prompt that merges them. The merged row is admitted before the prompts it merges are cancelled,
 * so a failure between the two leaves every text in the inbox. Runs inside the session's inbox lock.
 */
const mergeQueued = Effect.fn("SessionInbox.mergeQueued")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  hooks: Pick<PluginHooks.Interface, "trigger"> | undefined,
  sessionID: SessionSchema.ID,
  queued: Prompt,
) {
  if (hooks === undefined) return queued
  if (queued.type === "synthetic") return yield* digestQueued(db, bus, hooks, sessionID, queued)
  if (queued.type !== "user") return queued
  const rows = yield* queuedRun(db, sessionID, "user")
  if (rows.length < 2 || rows[0]?.id !== queued.id) return queued
  const hydrated = (yield* SessionBlob.hydrateInbox(db, rows)).map(fromRow)
  const users = hydrated.filter((item): item is User => item.type === "user")
  const event = yield* hooks.trigger("session", "experimental.queue.deliver", {
    sessionID,
    kind: "user",
    prompts: users.map((item) => ({ id: item.id, text: item.payload.text })),
    take: 1,
    separator: "\n",
  })
  const take = Math.min(Math.floor(event.take), users.length)
  if (!(take >= 2)) return queued
  const merging = users.slice(0, take)
  const id = SessionMessage.ID.create()
  yield* bus.publish(SessionEvent.InboxEnqueued, {
    inboxID: id,
    sessionID,
    item: {
      type: "user",
      payload: mergePayloads(
        merging.map((item) => item.payload),
        event.separator,
      ),
      delivery: "queue",
    },
  })
  for (const item of merging) yield* bus.publish(SessionEvent.InboxCancelled, { sessionID, inboxID: item.id })
  const merged = yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(eq(SessionInboxTable.id, id))
    .get()
    .pipe(Effect.orDie)
  if (merged === undefined) return yield* Effect.die(new LifecycleConflict({ id }))
  return { id, type: "user", delivery: "queue" } satisfies Prompt
})

/**
 * Fork (background digest): the queued background results an idle boundary delivers: the queue head alone, or, when the
 * `experimental.queue.deliver` hook takes two or more of the queued synthetic messages, one new queued synthetic message
 * (the hook's `text`, else their texts joined by `separator`) that names them in its metadata (`digest`). As with
 * prompts, the digest is admitted before the messages it replaces are cancelled, inside the session's inbox lock, and
 * only the rows it names are cancelled: a result admitted meanwhile stays queued. A result the hook leaves out (past
 * its cap) stays queued for the next turn, and keeps its wake.
 */
const digestQueued = Effect.fn("SessionInbox.digestQueued")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  hooks: Pick<PluginHooks.Interface, "trigger">,
  sessionID: SessionSchema.ID,
  queued: Prompt,
) {
  const rows = yield* queuedRun(db, sessionID, "synthetic")
  if (rows.length < 2 || rows[0]?.id !== queued.id) return queued
  const hydrated = (yield* SessionBlob.hydrateInbox(db, rows)).map(fromRow)
  const results = hydrated.filter((item): item is Synthetic => item.type === "synthetic")
  const event = yield* hooks.trigger("session", "experimental.queue.deliver", {
    sessionID,
    kind: "synthetic",
    prompts: results.map((item) => ({
      id: item.id,
      text: item.payload.text,
      description: item.payload.description,
      metadata: item.payload.metadata,
    })),
    take: 1,
    separator: "\n",
  })
  const take = Math.min(Math.floor(event.take), results.length)
  if (!(take >= 2)) return queued
  const merging = results.slice(0, take)
  const id = SessionMessage.ID.create()
  yield* bus.publish(SessionEvent.InboxEnqueued, {
    inboxID: id,
    sessionID,
    item: {
      type: "synthetic",
      payload: SyntheticPayload.make({
        text: event.text ?? merging.map((item) => item.payload.text).join(event.separator),
        description: event.description ?? `${take} background results`,
        metadata: {
          digest: merging.map((item) => item.id),
          // Each result's notice as it was before the digest folded it (kind, description, state), for the TUI.
          results: merging.map((item) => ({
            id: item.id,
            description: item.payload.description,
            metadata: item.payload.metadata,
          })),
        },
      }),
      delivery: "queue",
    },
  })
  for (const item of merging) yield* bus.publish(SessionEvent.InboxCancelled, { sessionID, inboxID: item.id })
  const merged = yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(eq(SessionInboxTable.id, id))
    .get()
    .pipe(Effect.orDie)
  if (merged === undefined) return yield* Effect.die(new LifecycleConflict({ id }))
  return { id, type: "synthetic", delivery: "queue" } satisfies Prompt
})

/**
 * Fork (root turn stays short): THE seam that decides root-ness for background results. A background result (a shell's,
 * a job's or a media request's end, a subagent's report, a watch's events, a plugin's notice marked
 * `metadata.background`) admitted to a root session (no parent) waits for the running turn to end and starts the next
 * one (`queue`); admitted to a subagent it steers into its running turn, as before. An answer a session is blocked on
 * is no background result: its sender steers it.
 */
export const backgroundDelivery = (session: { readonly parentID?: unknown }): Delivery =>
  session.parentID ? "steer" : "queue"

/**
 * Fork (root turn stays short): whether a message is a background result: a shell's, a job's or a media request's end
 * (by its source), or a plugin's notice marked `metadata.background`. A predicate, not a module-level collection
 * (test/session-admission-memory.test.ts).
 */
export const isBackground = (source: string | undefined, metadata: Record<string, unknown> | undefined) =>
  source === "shell" || source === "job" || source === "media" || metadata?.background === true

/** Fork (user first): how many inputs other than the user's prompts wait, a held notice not counted. */
export const waitingInputs = Effect.fn("SessionInbox.waitingInputs")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  return (yield* pending(db, sessionID)).filter((item) => !isHeld(item) && isPrompt(item) && item.type !== "user")
    .length
})
