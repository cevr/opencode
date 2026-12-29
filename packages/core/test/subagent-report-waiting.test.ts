import { describe, expect } from "bun:test"
import path from "path"
import { and, eq, like } from "drizzle-orm"
import { TestLLM } from "../../ai/test/lib/testing"
import { Agent } from "@opencode/core/agent"
import { JobTable } from "@opencode/core/job/sql"
import { KVTable } from "@opencode/core/kv/sql"
import type { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionInboxTable, SessionMessageTable } from "@opencode/core/session/sql"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { Deferred, Effect, Exit, Layer, Scope } from "effect"
import {
  boot,
  crashInbox,
  deliveredReports,
  harness,
  outputSessionID,
  prepareLocation,
  type Response,
  runningShells,
  script,
  setup,
  until,
  waitForReports,
  waitForText,
} from "./fixture/subagent-e2e"
import { testEffect } from "./lib/effect"

// A child's task is settled by the answer it gives once nothing it started still runs, and that answer reaches its
// parent once. A shell started detached is such work too: what the child says while it runs is progress.

const it = testEffect(Layer.empty)
const GIVEN = "subagent.given:"

/** A command that runs until `file` exists. */
const untilFile = (file: string) =>
  process.platform === "win32"
    ? `while (!(Test-Path -LiteralPath '${file}')) { Start-Sleep -Milliseconds 25 }; Write-Output done`
    : `while [ ! -e '${file}' ]; do sleep 0.025; done; printf done`

const detachedShell = (file: string) =>
  TestLLM.toolCall("call-shell", "shell", { command: untilFile(file), background: true, detached: true })

type App = Effect.Success<ReturnType<typeof boot>>

const synthetics = (app: App, sessionID: Session.ID) =>
  app.sessions
    .context(sessionID)
    .pipe(Effect.map((messages) => messages.flatMap((message) => (message.type === "synthetic" ? [message] : []))))

/** The progress notices `sessionID` was given: a child's words while work it started still runs. */
const progress = (app: App, sessionID: Session.ID) =>
  synthetics(app, sessionID).pipe(
    Effect.map((messages) => messages.filter((message) => message.metadata?.source === "subagent-progress")),
  )

/** Anything late shows after this: every session is idle and nothing is due. */
const settled = Effect.fnUntraced(function* (app: App, ...sessions: ReadonlyArray<Session.ID>) {
  yield* Effect.sleep("200 millis")
  for (const id of sessions) yield* app.sessions.wait(id)
})

/** Servers over one database, one after the other, as restarts of one server. */
const servers = Effect.fnUntraced(function* (replies: Record<string, ReadonlyArray<Response>>) {
  const base = yield* setup()
  const database = path.join(base.dir.path, "restarts.sqlite")
  yield* base.llm.serve(script(replies))
  let scope: Scope.Closeable | undefined
  const stop = Effect.suspend(() => (scope ? Scope.close(scope, Exit.void) : Effect.void))
  yield* Effect.addFinalizer(() => stop)
  const start = Effect.fnUntraced(function* (input?: { readonly inbox?: ReturnType<typeof crashInbox> }) {
    yield* stop
    scope = yield* Scope.make()
    const app = yield* boot(scope, { database, global: base.global, llm: base.llmContext, inbox: input?.inbox })
    yield* prepareLocation(app, base.location)
    return app
  })
  const file = path.join(base.dir.path, "release")
  return { ...base, start, stop, file, release: Effect.promise(() => Bun.write(file, "go")) }
})

/** A parent and its child, given `text` as its task by the user's prompt. */
const family = Effect.fnUntraced(function* (
  app: App,
  location: Effect.Success<ReturnType<typeof setup>>["location"],
  text = "do the task",
) {
  const parent = yield* app.sessions.create({ location, agent: Agent.ID.make("build") })
  const child = yield* app.sessions.create({ parentID: parent.id, title: "task", agent: Agent.ID.make("reviewer") })
  yield* app.sessions.prompt({ sessionID: child.id, text })
  return { parent: parent.id, child: child.id }
})

/** Takes every trace of the child's reports from its parent, as a delivery that never happened. */
const forget = Effect.fnUntraced(function* (app: App, parent: Session.ID, child: Session.ID) {
  const db = app.database.db
  yield* db
    .delete(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, parent), like(SessionMessageTable.data, `%${child}%`)))
    .run()
    .pipe(Effect.orDie)
  yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.session_id, parent)).run().pipe(Effect.orDie)
})

/** The store as a server before the hand-over record left it: the mark alone. */
const withoutRecord = (app: App, child: Session.ID) =>
  app.database.db
    .delete(KVTable)
    .where(eq(KVTable.key, GIVEN + child))
    .run()
    .pipe(Effect.orDie)

describe("a child waiting on a detached shell is not settled", () => {
  it.live(
    "its words are progress, and the answer it gives when the shell ends is the task's one result",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const file = path.join(h.dir.path, "release")
        yield* h.llm.serve(
          script({
            reviewer: [detachedShell(file), TestLLM.text("EARLY", "reply-1"), TestLLM.text("FINAL", "reply-2")],
          }),
        )
        const child = outputSessionID((yield* h.call("call-launch")).metadata)
        yield* until(progress(h, h.parent.id), (notices) => notices.length === 1, "the progress notice")
        yield* settled(h, child, h.parent.id)

        const [notice] = yield* progress(h, h.parent.id)
        expect(notice!.metadata).toMatchObject({ childID: child, state: "waiting" })
        expect(notice!.text).toContain("ended its turn")
        expect(notice!.text).toContain("EARLY")
        expect(notice!.text).not.toContain("<background-result")
        // Not a report: the parent has no result yet, and still sees the child running.
        expect(yield* deliveredReports(h, h.parent.id)).toEqual([])
        expect((yield* h.jobs.get(child))?.status).toBe("running")

        yield* Effect.promise(() => Bun.write(file, "go"))
        yield* waitForReports(h, h.parent.id, 1)
        yield* settled(h, child, h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.metadata).toMatchObject({ childID: child, state: "completed" })
        expect(reports[0]!.text).toContain('state="completed"')
        expect(reports[0]!.text).toContain("FINAL")
        expect(reports[0]!.text).not.toContain("EARLY")
        expect(yield* progress(h, h.parent.id)).toHaveLength(1)
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  it.live(
    "settles with the words already given when the woken turn adds nothing",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const file = path.join(h.dir.path, "release")
        yield* h.llm.serve(
          script({ reviewer: [detachedShell(file), TestLLM.text("EARLY", "reply-3"), TestLLM.text("", "reply-4")] }),
        )
        const child = outputSessionID((yield* h.call("call-launch")).metadata)
        yield* until(progress(h, h.parent.id), (notices) => notices.length === 1, "the progress notice")
        yield* Effect.promise(() => Bun.write(file, "go"))
        yield* waitForReports(h, h.parent.id, 1)
        yield* settled(h, child, h.parent.id)
        const [notice] = yield* progress(h, h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.metadata).toMatchObject({ state: "completed" })
        expect(reports[0]!.text).toContain(notice!.id)
        expect(reports[0]!.text).not.toContain("EARLY")
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  it.live(
    "settles with the words already given when the child cannot be woken",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const file = path.join(h.dir.path, "release")
        yield* h.llm.serve(
          script({
            reviewer: [detachedShell(file), TestLLM.text("EARLY", "reply-5"), TestLLM.text("NEVER", "reply-6")],
          }),
        )
        const child = outputSessionID((yield* h.call("call-launch")).metadata)
        yield* until(progress(h, h.parent.id), (notices) => notices.length === 1, "the progress notice")
        yield* settled(h, child)
        yield* h.sessions.archive(child)
        yield* Effect.promise(() => Bun.write(file, "go"))
        yield* waitForReports(h, h.parent.id, 1)
        yield* settled(h, child, h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.text).not.toContain("EARLY")
        expect(reports[0]!.text).not.toContain("NEVER")
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  it.live(
    "settles as cancelled, once, when the child is stopped",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const file = path.join(h.dir.path, "release")
        yield* h.llm.serve(
          script({
            reviewer: [detachedShell(file), TestLLM.text("EARLY", "reply-7"), TestLLM.text("NEVER", "reply-8")],
          }),
        )
        const child = outputSessionID((yield* h.call("call-launch")).metadata)
        yield* until(progress(h, h.parent.id), (notices) => notices.length === 1, "the progress notice")
        yield* settled(h, child)
        yield* h.sessions.stop(child)
        yield* waitForReports(h, h.parent.id, 1)
        yield* until(runningShells(h), (running) => running.length === 0, "the shell ending at the stop")
        yield* settled(h, child, h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports.map((report) => report.metadata?.state)).toEqual(["cancelled"])
        expect((yield* h.jobs.get(child))?.status).not.toBe("running")
      }),
    30_000,
  )

  it.live(
    "settles as cancelled, once, when the child's turn is interrupted while its shell runs",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const file = path.join(h.dir.path, "release")
        yield* h.llm.serve(
          script({
            reviewer: [
              detachedShell(file),
              TestLLM.text("EARLY", "reply-9"),
              TestLLM.text("NEVER", "reply-10"),
              TestLLM.text("LATE", "reply-11"),
            ],
          }),
        )
        const child = outputSessionID((yield* h.call("call-launch")).metadata)
        yield* until(progress(h, h.parent.id), (notices) => notices.length === 1, "the progress notice")
        yield* settled(h, child, h.parent.id)
        yield* Effect.scoped(
          Effect.gen(function* () {
            const gate = yield* h.llm.gate()
            yield* h.sessions.synthetic({ sessionID: child, text: "a note" })
            yield* gate.started
            yield* h.sessions.interrupt(child)
            yield* gate.release
          }),
        )
        yield* waitForReports(h, h.parent.id, 1)
        yield* Effect.promise(() => Bun.write(file, "go"))
        yield* until(runningShells(h), (running) => running.length === 0, "the shell's end")
        yield* settled(h, child, h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports.map((report) => report.metadata?.state)).toEqual(["cancelled"])
      }),
    30_000,
  )

  it.live(
    "leaves nothing open when the parent is gone",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const file = path.join(h.dir.path, "release")
        yield* h.llm.serve(
          script({
            reviewer: [detachedShell(file), TestLLM.text("EARLY", "reply-12"), TestLLM.text("FINAL", "reply-13")],
          }),
        )
        const child = outputSessionID((yield* h.call("call-launch")).metadata)
        yield* until(progress(h, h.parent.id), (notices) => notices.length === 1, "the progress notice")
        yield* settled(h, child, h.parent.id)
        yield* h.sessions.remove(h.parent.id)
        yield* Effect.promise(() => Bun.write(file, "go"))
        yield* Effect.sleep("200 millis")
        expect(yield* h.jobs.pendingBackground).toEqual([])
        expect((yield* h.jobs.get(child))?.status).not.toBe("running")
      }),
    30_000,
  )

  it.live(
    "a restart while the shell runs repeats no progress, and the answer after it is the one result",
    () =>
      Effect.gen(function* () {
        const s = yield* servers({})
        // The restart's own turn and the lost shell's notice each draw a reply; whichever is last, one report holds it.
        let calls = 0
        yield* s.llm.serve((request) => {
          if (request.model.id !== "reviewer") return TestLLM.text("ack", "reply-14")
          calls++
          return calls === 1
            ? detachedShell(s.file)
            : TestLLM.text(calls === 2 ? "EARLY" : `AFTER_${calls}`, `reply-${calls}`)
        })
        const one = yield* s.start()
        const { parent, child } = yield* family(one, s.location)
        yield* until(progress(one, parent), (notices) => notices.length === 1, "the progress notice")
        yield* settled(one, child, parent)
        expect(yield* deliveredReports(one, parent)).toEqual([])

        const two = yield* s.start()
        yield* two.restart.resumeSuspendedSessions
        yield* s.release
        yield* waitForReports(two, parent, 1)
        yield* settled(two, child, parent)
        expect(yield* progress(two, parent)).toHaveLength(1)
        const reports = yield* deliveredReports(two, parent)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.text).toContain("AFTER_")
        expect(reports[0]!.text).not.toContain("EARLY")

        const three = yield* s.start()
        yield* three.restart.resumeSuspendedSessions
        yield* settled(three, child, parent)
        expect(yield* deliveredReports(three, parent)).toHaveLength(1)
      }),
    30_000,
  )

  it.live(
    "a parent between hears the progress and passes its own on, so no level goes silent",
    () =>
      Effect.gen(function* () {
        const h = yield* harness({ config: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } })
        const file = path.join(h.dir.path, "release")
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.toolCall("call-grandchild", SubagentTool.name, {
                agent: "fallback",
                description: "inner",
                prompt: "start the server",
              }),
              TestLLM.text("MIDDLE_WAITS", "reply-15"),
              TestLLM.text("MIDDLE_EARLY", "reply-16"),
              TestLLM.text("MIDDLE_FINAL", "reply-17"),
            ],
            fallback: [
              detachedShell(file),
              TestLLM.text("INNER_EARLY", "reply-18"),
              TestLLM.text("INNER_FINAL", "reply-19"),
            ],
          }),
        )
        const child = outputSessionID((yield* h.call("call-launch")).metadata)
        yield* until(
          progress(h, h.parent.id),
          (notices) => notices.some((notice) => notice.text.includes("MIDDLE_EARLY")),
          "the root hearing the middle's progress",
        )
        expect(yield* deliveredReports(h, h.parent.id)).toEqual([])
        yield* Effect.promise(() => Bun.write(file, "go"))
        yield* waitForReports(h, h.parent.id, 1)
        yield* settled(h, child, h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.text).toContain("MIDDLE_FINAL")
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )
})

describe("a finished child's answer its parent never got is delivered once", () => {
  const twiceMore = Effect.fnUntraced(function* (
    s: Effect.Success<ReturnType<typeof servers>>,
    parent: Session.ID,
    child: Session.ID,
  ) {
    for (const _ of [1, 2]) {
      const app = yield* s.start()
      yield* app.restart.resumeSuspendedSessions
      yield* settled(app, child, parent)
      expect(yield* deliveredReports(app, parent)).toHaveLength(1)
    }
  })

  it.live(
    "at start, after the sweep and not when the layer is built: the mark moved and the parent holds nothing",
    () =>
      Effect.gen(function* () {
        const s = yield* servers({ reviewer: [TestLLM.text("LOST", "reply-20")] })
        const one = yield* s.start()
        const { parent, child } = yield* family(one, s.location)
        yield* waitForReports(one, parent, 1)
        yield* settled(one, child, parent)
        yield* forget(one, parent, child)
        yield* withoutRecord(one, child)

        const two = yield* s.start()
        yield* settled(two, child, parent)
        expect(yield* deliveredReports(two, parent)).toEqual([])
        yield* two.restart.resumeSuspendedSessions
        yield* waitForReports(two, parent, 1)
        yield* settled(two, child, parent)
        const reports = yield* deliveredReports(two, parent)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.text).toContain("LOST")
        yield* twiceMore(s, parent, child)
      }),
    30_000,
  )

  it.live(
    "at start: the report's outbox row is gone before its delivery",
    () =>
      Effect.gen(function* () {
        const s = yield* servers({ reviewer: [TestLLM.text("LOST", "reply-21")] })
        const crashed = yield* Deferred.make<void>()
        const one = yield* s.start({ inbox: crashInbox(crashed) })
        const { parent, child } = yield* family(one, s.location)
        yield* Deferred.await(crashed)
        yield* one.sessions.wait(child)
        const db = one.database.db
        const rows = yield* db.select().from(JobTable).all().pipe(Effect.orDie)
        expect(rows).toHaveLength(1)
        yield* db.delete(JobTable).run().pipe(Effect.orDie)

        const two = yield* s.start()
        yield* two.restart.resumeSuspendedSessions
        yield* waitForReports(two, parent, 1)
        yield* settled(two, child, parent)
        const reports = yield* deliveredReports(two, parent)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.text).toContain("LOST")
        // The same report: its own ID, so nothing can admit it beside itself.
        expect(reports[0]!.id).toBe(rows[0]!.notification_id)
        yield* twiceMore(s, parent, child)
      }),
    30_000,
  )

  it.live(
    "at the child's next end, before what that end reports",
    () =>
      Effect.gen(function* () {
        const s = yield* servers({ reviewer: [TestLLM.text("LOST", "reply-22"), TestLLM.text("SECOND", "reply-23")] })
        const app = yield* s.start()
        const { parent, child } = yield* family(app, s.location)
        yield* waitForReports(app, parent, 1)
        yield* settled(app, child, parent)
        yield* forget(app, parent, child)
        yield* withoutRecord(app, child)
        yield* app.sessions.prompt({ sessionID: child, text: "and another" })
        yield* waitForReports(app, parent, 2)
        yield* settled(app, child, parent)
        const reports = yield* deliveredReports(app, parent)
        expect(reports).toHaveLength(2)
        expect(reports[0]!.text).toContain("LOST")
        expect(reports[0]!.text).not.toContain("SECOND")
        expect(reports[1]!.text).toContain("SECOND")
        expect(reports[1]!.text).not.toContain("LOST")
      }),
    30_000,
  )

  it.live(
    "a final answer an older server settled past, its parent holding only the report that listed running work",
    () =>
      Effect.gen(function* () {
        const s = yield* servers({ reviewer: [TestLLM.text("EARLY", "reply-24"), TestLLM.text("FINAL", "reply-25")] })
        const app = yield* s.start()
        const { parent, child } = yield* family(app, s.location)
        yield* waitForReports(app, parent, 1)
        yield* settled(app, child, parent)
        // As the older server left it: the early report says state="running", and only the mark says it was given.
        const db = app.database.db
        const [report] = yield* deliveredReports(app, parent)
        const row = yield* db
          .select()
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.id, report!.id))
          .get()
          .pipe(Effect.orDie)
        yield* db
          .update(SessionMessageTable)
          .set({ data: JSON.parse(JSON.stringify(row!.data).replace('state=\\"completed\\"', 'state=\\"running\\"')) })
          .where(eq(SessionMessageTable.id, report!.id))
          .run()
          .pipe(Effect.orDie)
        yield* withoutRecord(app, child)
        yield* app.sessions.synthetic({ sessionID: child, text: "the shell ended" })
        yield* waitForReports(app, parent, 2)
        yield* settled(app, child, parent)
        const reports = yield* deliveredReports(app, parent)
        expect(reports).toHaveLength(2)
        expect(reports[1]!.text).toContain("FINAL")
        expect(reports[1]!.text).not.toContain("EARLY")
        const next = yield* s.start()
        yield* next.restart.resumeSuspendedSessions
        yield* settled(next, child, parent)
        expect(yield* deliveredReports(next, parent)).toHaveLength(2)
      }),
    30_000,
  )

  it.live(
    "an answer the parent holds is not sent again for want of the record",
    () =>
      Effect.gen(function* () {
        const s = yield* servers({ reviewer: [TestLLM.text("HELD", "reply-26")] })
        const one = yield* s.start()
        const { parent, child } = yield* family(one, s.location)
        yield* waitForReports(one, parent, 1)
        yield* settled(one, child, parent)
        yield* withoutRecord(one, child)
        yield* twiceMore(s, parent, child)
      }),
    30_000,
  )
})

describe("what works today stays", () => {
  it.live(
    "a normal end reports once, and a later quiet end that owes nothing reports nothing",
    () =>
      Effect.gen(function* () {
        const s = yield* servers({ reviewer: [TestLLM.text("ANSWER", "reply-27"), TestLLM.text("NOTED", "reply-28")] })
        const app = yield* s.start()
        const { parent, child } = yield* family(app, s.location)
        yield* waitForReports(app, parent, 1)
        yield* app.sessions.synthetic({ sessionID: child, text: "a stray notice" })
        yield* waitForText(app, child, "NOTED")
        yield* settled(app, child, parent)
        const reports = yield* deliveredReports(app, parent)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.text).toContain("ANSWER")
        const next = yield* s.start()
        yield* next.restart.resumeSuspendedSessions
        yield* settled(next, child, parent)
        expect(yield* deliveredReports(next, parent)).toHaveLength(1)
      }),
    30_000,
  )

  it.live(
    "a restart between the report and its delivery delivers once",
    () =>
      Effect.gen(function* () {
        const s = yield* servers({ reviewer: [TestLLM.text("ANSWER", "reply-29")] })
        const crashed = yield* Deferred.make<void>()
        const one = yield* s.start({ inbox: crashInbox(crashed) })
        const { parent, child } = yield* family(one, s.location)
        yield* Deferred.await(crashed)
        yield* one.sessions.wait(child)
        expect(yield* SessionInbox.list(one.database.db, parent)).toEqual([])
        for (const _ of [1, 2]) {
          const app = yield* s.start()
          yield* app.restart.resumeSuspendedSessions
          yield* waitForReports(app, parent, 1)
          yield* settled(app, child, parent)
          expect(yield* deliveredReports(app, parent)).toHaveLength(1)
        }
      }),
    30_000,
  )
})
