import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { KVTable } from "@opencode/core/kv/sql"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { Shell } from "@opencode/schema/shell"
import { SessionSearch } from "@opencode/core/session/search"
import { SessionSearchIndex } from "@opencode/core/session/search-index"
import { SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, SessionSearch.node])))

const encode = Schema.encodeSync(SessionMessage.Info)
const encodePart = Schema.encodeSync(SessionMessage.AssistantContent)
const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }
const msg = (value: string) => SessionMessage.ID.make(`msg_${value}`)
const ses = (value: string) => Session.ID.make(`ses_${value}`)

const DAY = 86_400_000
const NOW = Date.parse("2026-11-20T12:00:00Z")

const user = (value: string, text: string, created = NOW) =>
  SessionMessage.User.make({ id: msg(value), type: "user", text, time: { created: DateTime.makeUnsafe(created) } })

const assistant = (value: string, content: SessionMessage.AssistantContent[], created = NOW) =>
  SessionMessage.Assistant.make({
    id: msg(value),
    type: "assistant",
    agent: Agent.defaultID,
    model,
    content,
    time: { created: DateTime.makeUnsafe(created), completed: DateTime.makeUnsafe(created) },
  })

const textPart = (value: string) => SessionMessage.AssistantText.make({ type: "text", text: value })

const toolPart = (id: string, name: string, input: Record<string, unknown>, output: string, isError = false) =>
  SessionMessage.AssistantTool.make({
    type: "tool",
    id,
    name,
    state: isError
      ? SessionMessage.ToolStateError.make({
          status: "error",
          input,
          error: { type: "unknown", message: output },
        })
      : SessionMessage.ToolStateCompleted.make({
          status: "completed",
          input,
          content: [{ type: "text", text: output }],
        }),
    time: { created: DateTime.makeUnsafe(NOW) },
  })

const setup = Effect.gen(function* () {
  yield* TestClock.setTime(NOW)
  const db = (yield* Database.Service).db
  const search = yield* SessionSearch.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
    .pipe(Effect.orDie)

  const addSession = (input: {
    id: string
    title?: string | null
    directory?: string
    parentID?: string
    created?: number
    updated?: number
  }) =>
    db
      .insert(SessionTable)
      .values({
        id: ses(input.id),
        project_id: Project.ID.global,
        parent_id: input.parentID ? ses(input.parentID) : null,
        slug: input.id,
        directory: input.directory ?? "/project",
        title: input.title === undefined ? null : input.title,
        version: "test",
        time_created: input.created ?? NOW,
        time_updated: input.updated ?? input.created ?? NOW,
      })
      .run()
      .pipe(Effect.orDie)

  const addMessages = (sessionID: string, messages: SessionMessage.Info[], from = 1) =>
    Effect.forEach(messages, (message, index) => {
      const { id: _, type, ...data } = encode(message)
      const created = DateTime.toEpochMillis(message.time.created)
      return db
        .insert(SessionMessageTable)
        .values({
          id: message.id,
          session_id: ses(sessionID),
          type,
          seq: from + index,
          time_created: created,
          time_updated: created,
          data,
        })
        .run()
        .pipe(Effect.orDie)
    })

  const addParts = (sessionID: string, messageID: string, parts: SessionMessage.AssistantContent[]) =>
    db
      .insert(SessionPartTable)
      .values(
        parts.map((part, ordinal) => ({
          message_id: msg(messageID),
          session_id: ses(sessionID),
          ordinal,
          type: part.type,
          call_id: part.type === "tool" ? part.id : null,
          time_created: NOW,
          time_updated: NOW,
          data: encodePart(part),
        })),
      )
      .run()
      .pipe(Effect.orDie)

  const buildIndex = Effect.gen(function* () {
    yield* SessionSearchIndex.ensure(db)
    while (!(yield* SessionSearchIndex.buildChunk(db)).done) {}
  })

  return { db, search, addSession, addMessages, addParts, buildIndex }
})

describe("SessionSearch", () => {
  it.effect("fails with IndexUnavailableError when searching before the index exists, while listing still works", () =>
    Effect.gen(function* () {
      const { search, addSession } = yield* setup
      yield* addSession({ id: "a", title: "Alpha" })

      const listed = yield* search.search()
      expect(listed.items.map((item) => item.sessionID)).toEqual([ses("a")])
      expect(listed.next).toBeNull()
      expect(listed.partial).toBeUndefined()
      expect(Object.keys(listed)).toEqual(["next", "items"])

      const failed = yield* search.search({ query: "alpha" }).pipe(Effect.flip)
      expect(failed._tag).toBe("SessionSearch.IndexUnavailableError")
    }),
  )

  it.effect(
    "matches all words by default, caps 3 hits per session, and quotes operators and punctuation safely",
    () =>
      Effect.gen(function* () {
        const { search, addSession, addMessages, buildIndex } = yield* setup
        yield* addSession({ id: "a", title: "Walrus migration plan" })
        yield* addSession({ id: "b", title: "General notes" })
        yield* addMessages("a", [
          user("a1", "first walrus note"),
          user("a2", "second walrus note"),
          user("a3", "third walrus note"),
          user("a4", "fourth walrus note"),
        ])
        yield* addMessages("b", [
          user("b1", "mentions GLM-5.3 and decodeMessageRow rows once"),
          assistant("b2", [textPart("only walrus here")]),
          user("b3", "SQLite NOT NULL constraint failed on INSERT OR REPLACE for foo-bar"),
        ])
        yield* buildIndex

        // Plain multi-word queries require all terms in the same title or message.
        const allWords = yield* search.search({ query: "walrus migration" })
        expect(allWords.items.map((r) => r.sessionID)).toEqual([ses("a")])
        expect(allWords.items[0]?.matches).toHaveLength(1)
        expect(allWords.items[0]?.matches?.[0]).toMatchObject({ type: "title" })
        expect(allWords.items[0]?.matches?.[0]?.messageID).toBeUndefined()
        expect(allWords.items[0]?.created).toBeDefined()
        expect(allWords.next).toBeUndefined()
        expect(yield* search.search({ query: "walrus nonexistent" })).toEqual({ items: [] })

        // Ranks title first and caps 3 hits per session.
        const ranked = yield* search.search({ query: "walrus" })
        expect(ranked.items.map((r) => r.sessionID)).toEqual([ses("a"), ses("b")])
        expect(ranked.items[0]?.matches?.length).toBe(3)
        expect(ranked.items[0]?.matches?.[0]).toMatchObject({ type: "title" })

        // Explicit phrase & prefix syntax work.
        const phrase = yield* search.search({ query: '"walrus migration"' })
        expect(phrase.items.map((r) => r.sessionID)).toEqual([ses("a")])
        const prefix = yield* search.search({ query: "migrat*" })
        expect(prefix.items.map((r) => r.sessionID)).toEqual([ses("a")])
        expect((yield* search.search({ query: '"migrat"*' })).items.map((r) => r.sessionID)).toEqual([ses("a")])

        // Uppercase AND, OR, and NOT match as ordinary words instead of FTS5 operators.
        expect(yield* search.search({ query: "walrus OR migration" })).toEqual({ items: [] })
        expect(yield* search.search({ query: "walrus AND migration" })).toEqual({ items: [] })
        expect((yield* search.search({ query: "GLM-5.3 AND rows" })).items.map((r) => r.sessionID)).toEqual([ses("b")])
        expect((yield* search.search({ query: "NOT NULL" })).items.map((r) => r.sessionID)).toEqual([ses("b")])
        expect((yield* search.search({ query: "INSERT OR REPLACE" })).items.map((r) => r.sessionID)).toEqual([
          ses("b"),
        ])

        // Unclosed quotes and malformed FTS syntax neither throw nor widen into an OR match.
        expect((yield* search.search({ query: 'GLM-5.3 "rows' })).items.map((r) => r.sessionID)).toEqual([ses("b")])
        expect(yield* search.search({ query: '"unterminated AND (' })).toEqual({ items: [] })
        expect(yield* search.search({ query: 'GLM-5.3 OR "rows" NEAR(' })).toEqual({ items: [] })

        // Punctuated identifiers and stray wildcards are quoted safely.
        for (const query of ["GLM-5.3", "foo-bar", "foo*bar", "*foo", "foo**"]) {
          expect((yield* search.search({ query })).items.map((r) => r.sessionID)).toEqual([ses("b")])
        }

        // Punctuation-only, empty-quote, and wildcard-only queries return empty without error.
        expect(yield* search.search({ query: "  --  " })).toEqual({ items: [] })
        expect(yield* search.search({ query: '""' })).toEqual({ items: [] })
        expect(yield* search.search({ query: "***" })).toEqual({ items: [] })

        // NUL bytes act as separators instead of truncating FTS5 MATCH mid-quote.
        const nulPlain = yield* search.search({ query: "walrus\0migration" })
        expect(nulPlain.items.map((r) => r.sessionID)).toEqual([ses("a")])
        const nulQuoted = yield* search.search({ query: '"walrus\0"' })
        expect(nulQuoted.items.map((r) => r.sessionID)).toEqual([ses("a"), ses("b")])
        expect(yield* search.search({ query: "\0" })).toEqual({ items: [] })
      }),
  )

  it.effect(
    "folds accents on query and centers snippets on accented and stemmed matches while preserving original text",
    () =>
      Effect.gen(function* () {
        const { search, addSession, addMessages, buildIndex } = yield* setup
        const padding = "filler word ".repeat(60)
        yield* addSession({ id: "a", title: "Hóa đơn tháng này" })
        yield* addMessages("a", [
          user("a1", `${padding}Check Łódź Straße and hóa đơn details here.`),
          user("a2", `${padding}The worker runs every evening automatically.`),
        ])
        yield* buildIndex

        const viet = yield* search.search({ query: "hoa don" })
        const msgMatch = viet.items[0]?.matches?.find((m) => m.messageID === msg("a1"))
        expect(msgMatch?.snippet).toContain("hóa đơn")
        expect(msgMatch?.snippet.startsWith("…")).toBe(true)

        const german = yield* search.search({ query: "strasse" })
        expect(german.items[0]?.matches?.[0]?.snippet).toContain("Straße")

        // Query "running" matches "runs" via Porter stemmer and snippet centers on "runs".
        const stemmed = yield* search.search({ query: "running" })
        expect(stemmed.items[0]?.matches?.[0]?.messageID).toBe(msg("a2"))
        expect(stemmed.items[0]?.matches?.[0]?.snippet).toContain("runs every evening")
      }),
  )

  it.effect("filters by directory prefix, sessionID and subagents, and pages listings", () =>
    Effect.gen(function* () {
      const { search, addSession, addMessages, buildIndex } = yield* setup
      yield* addSession({
        id: "old",
        title: "Old narwhal",
        directory: "/work/app",
        created: NOW - 20 * DAY,
        updated: NOW - 15 * DAY,
      })
      yield* addSession({
        id: "sub",
        title: "Sub narwhal",
        directory: "/work/app/pkg",
        created: NOW - 3 * DAY,
        updated: NOW - 2 * DAY,
      })
      yield* addSession({
        id: "other",
        title: "Other narwhal",
        directory: "/work/app_2",
        created: NOW - DAY,
        updated: NOW - DAY,
      })
      yield* addSession({
        id: "child",
        title: "Child narwhal",
        directory: "/work/app",
        parentID: "sub",
        created: NOW - DAY,
        updated: NOW,
      })
      yield* addMessages("sub", [user("s1", "narwhal body", NOW - 2 * DAY)])
      yield* buildIndex

      // Listing excludes children by default and matches directory + subdirectory without matching app_2.
      const dirList = yield* search.search({ directory: "/work/app/" })
      expect(dirList.items.map((s) => s.sessionID)).toEqual([ses("sub"), ses("old")])
      expect(dirList.items[0]?.matches).toBeUndefined()

      // Listing pagination works.
      const page1 = yield* search.search({ limit: 2, offset: 0 })
      expect(page1.items.map((s) => s.sessionID)).toEqual([ses("other"), ses("sub")])
      expect(page1.next).toBe(2)
      const page2 = yield* search.search({ limit: 2, offset: 2 })
      expect(page2.items.map((s) => s.sessionID)).toEqual([ses("old")])
      expect(page2.next).toBeNull()

      // Search includes subagent sessions by default; subagents: false hides them.
      const withChildren = yield* search.search({ query: "narwhal", directory: "/work/app" })
      expect(withChildren.items.map((r) => r.sessionID).toSorted()).toEqual([ses("child"), ses("old"), ses("sub")])
      const noChildren = yield* search.search({ query: "narwhal", directory: "/work/app", subagents: false })
      expect(noChildren.items.map((r) => r.sessionID).toSorted()).toEqual([ses("old"), ses("sub")])

      // sessionID restricts to one session (even a child).
      const scoped = yield* search.search({ query: "narwhal", sessionID: ses("child") })
      expect(scoped.items.map((r) => r.sessionID)).toEqual([ses("child")])
    }),
  )

  it.effect("matches exact directories and descendants across POSIX, Unicode, long, and Windows paths", () =>
    Effect.gen(function* () {
      const { search, addSession, buildIndex } = yield* setup
      // 79 bytes, well past Durable Objects SQLite's 50-byte LIKE pattern limit.
      const longDir = "/home/dev/.local/share/opencode/worktree/abc123/feature-directory-prefix-search"
      const posix = [
        { id: "root", directory: "/" },
        { id: "app", directory: "/work/app" },
        { id: "app-sub", directory: "/work/app/pkg" },
        { id: "app-dash", directory: "/work/app-2" },
        { id: "app-dot", directory: "/work/app.bak" },
        { id: "app-zero", directory: "/work/app0" },
        { id: "app-under", directory: "/work/app_2" },
        { id: "app-upper", directory: "/Work/App" },
        { id: "app-upper-sub", directory: "/Work/App/pkg" },
        { id: "wild", directory: "/work/my_app%1" },
        { id: "wild-sub", directory: "/work/my_app%1/pkg" },
        { id: "wild-other", directory: "/work/myXappY1/pkg" },
        { id: "unicode-sub", directory: "/work/café/🚀/pkg" },
        { id: "unicode-sib", directory: "/work/café/🚀0" },
        { id: "long", directory: longDir },
        { id: "long-sub", directory: `${longDir}/packages/core` },
        { id: "long-sib", directory: `${longDir}-2` },
      ]
      // directoryColumn stores Windows paths with forward slashes.
      const winDrives = [
        { id: "win-root", directory: "C:/" },
        { id: "win-app", directory: "C:/Users/dev/app" },
        { id: "win-sub", directory: "C:/Users/dev/app/pkg" },
        { id: "win-sib", directory: "C:/Users/dev/app0" },
        { id: "win-other", directory: "D:/other" },
      ]
      const unc = [
        { id: "unc-sub", directory: "//server/share/repo/pkg" },
        { id: "unc-sib", directory: "//server/share/repo0" },
      ]
      yield* Effect.forEach([...posix, ...winDrives, ...unc], (entry) =>
        addSession({ id: entry.id, title: "Narwhal", directory: entry.directory }),
      )
      yield* buildIndex

      const expectMatches = (directory: string, expected: string[]) =>
        Effect.gen(function* () {
          const want = expected.map(ses).toSorted()
          const listed = yield* search.search({ directory, limit: 100 })
          expect(listed.items.map((item) => item.sessionID).toSorted()).toEqual(want)
          const found = yield* search.search({ query: "narwhal", directory, limit: 20 })
          expect(found.items.map((item) => item.sessionID).toSorted()).toEqual(want)
        })

      yield* expectMatches("/work/app", ["app", "app-sub"])
      yield* expectMatches("/work/app/", ["app", "app-sub"])
      yield* expectMatches("/work/my_app%1", ["wild", "wild-sub"])
      yield* expectMatches("/work/café/🚀", ["unicode-sub"])
      yield* expectMatches(longDir, ["long", "long-sub"])
      yield* expectMatches("C:\\Users\\dev\\app\\", ["win-app", "win-sub"])
      yield* expectMatches("C:\\", ["win-root", "win-app", "win-sub", "win-sib"])
      yield* expectMatches("\\\\server\\share\\repo", ["unc-sub"])

      const posixIDs = posix.map((entry) => ses(entry.id))
      for (const directory of ["/", "///"]) {
        const listed = (yield* search.search({ directory, limit: 100 })).items.map((item) => item.sessionID)
        const found = (yield* search.search({ query: "narwhal", directory, limit: 20 })).items.map(
          (item) => item.sessionID,
        )
        for (const ids of [listed, found]) {
          expect(ids).toEqual(expect.arrayContaining(posixIDs))
          for (const entry of winDrives) expect(ids).not.toContain(ses(entry.id))
        }
      }
    }),
  )

  it.effect("limits results to one project unless sessionID or directory is set", () =>
    Effect.gen(function* () {
      const { db, search, addSession, buildIndex } = yield* setup
      const other = Project.ID.make("prj_other")
      yield* db
        .insert(ProjectTable)
        .values({ id: other, worktree: AbsolutePath.make("/other"), sandboxes: [] })
        .run()
        .pipe(Effect.orDie)
      yield* addSession({ id: "here", title: "Narwhal here" })
      yield* addSession({ id: "there", title: "Narwhal there", directory: "/other" })
      yield* db
        .update(SessionTable)
        .set({ project_id: other })
        .where(eq(SessionTable.id, ses("there")))
        .run()
        .pipe(Effect.orDie)
      yield* buildIndex

      const scoped = yield* search.search({ query: "narwhal", projectID: Project.ID.global })
      expect(scoped.items.map((r) => r.sessionID)).toEqual([ses("here")])
      const listed = yield* search.search({ projectID: Project.ID.global })
      expect(listed.items.map((s) => s.sessionID)).toEqual([ses("here")])
      const all = yield* search.search({ query: "narwhal" })
      expect(all.items.map((r) => r.sessionID).toSorted()).toEqual([ses("here"), ses("there")])
      const direct = yield* search.search({ query: "narwhal", projectID: Project.ID.global, sessionID: ses("there") })
      expect(direct.items.map((r) => r.sessionID)).toEqual([ses("there")])
      const byDirSearch = yield* search.search({ query: "narwhal", projectID: Project.ID.global, directory: "/other" })
      expect(byDirSearch.items.map((r) => r.sessionID)).toEqual([ses("there")])
      const byDirList = yield* search.search({ projectID: Project.ID.global, directory: "/other" })
      expect(byDirList.items.map((s) => s.sessionID)).toEqual([ses("there")])
    }),
  )

  it.effect("sorts by newest matching message time and uses session time_created for title hits", () =>
    Effect.gen(function* () {
      const { search, addSession, addMessages, buildIndex } = yield* setup
      yield* addSession({ id: "bumped", title: "Unrelated", created: NOW - 10 * DAY, updated: NOW })
      yield* addMessages("bumped", [user("m1", "pelican old hit", NOW - 10 * DAY)])
      yield* addSession({ id: "title", title: "Pelican title", created: NOW - 5 * DAY, updated: NOW - DAY })
      yield* addSession({ id: "fresh", title: "Notes", created: NOW - 8 * DAY, updated: NOW - 2 * DAY })
      yield* addMessages("fresh", [
        user("m2", "pelican earlier", NOW - 7 * DAY),
        user("m3", "pelican latest", NOW - 2 * DAY),
      ])
      yield* buildIndex

      const recent = yield* search.search({ query: "pelican", sort: "recent" })
      expect(recent.items.map((r) => r.sessionID)).toEqual([ses("fresh"), ses("title"), ses("bumped")])
      expect(recent.items[0]?.matches?.map((m) => m.messageID)).toEqual([msg("m3"), msg("m2")])

      const relevant = yield* search.search({ query: "pelican" })
      expect(relevant.items[0]?.sessionID).toBe(ses("title"))

      // Listing ignores sort and always orders by newest time_updated first.
      const listed = yield* search.search({ sort: "relevance" })
      expect(listed.items.map((s) => s.sessionID)).toEqual([ses("bumped"), ses("title"), ses("fresh")])
    }),
  )

  it.effect("filters search by match time and listing by time_updated with since and until", () =>
    Effect.gen(function* () {
      const { search, addSession, addMessages, buildIndex } = yield* setup
      yield* addSession({
        id: "early",
        title: "Early",
        created: Date.parse("2026-11-01T00:00:00Z"),
        updated: Date.parse("2026-11-01T10:00:00Z"),
      })
      yield* addMessages("early", [user("e1", "kestrel note", Date.parse("2026-11-01T08:00:00Z"))])
      yield* addSession({
        id: "day-end",
        title: "Day end",
        created: Date.parse("2026-11-02T00:00:00Z"),
        updated: Date.parse("2026-11-02T23:59:59.999Z"),
      })
      yield* addMessages("day-end", [user("d1", "kestrel note", Date.parse("2026-11-02T23:59:59.999Z"))])
      yield* addSession({
        id: "title-mid",
        title: "Kestrel roadmap",
        created: Date.parse("2026-11-02T12:00:00Z"),
        updated: Date.parse("2026-11-10T12:00:00Z"),
      })
      yield* addSession({
        id: "late",
        title: "Late",
        created: Date.parse("2026-11-03T00:00:00Z"),
        updated: Date.parse("2026-11-03T00:00:00Z"),
      })
      yield* addMessages("late", [user("l1", "kestrel note", Date.parse("2026-11-03T00:00:00Z"))])
      yield* buildIndex

      // Date-only until includes the full UTC day; title hit uses time_created, not time_updated.
      const day = yield* search.search({ query: "kestrel", since: "2026-11-02", until: "2026-11-02", sort: "recent" })
      expect(day.items.map((r) => r.sessionID)).toEqual([ses("day-end"), ses("title-mid")])

      // Full ISO timestamps, bare UTC timestamps, and explicit offsets.
      const exact = yield* search.search({
        query: "kestrel",
        since: "2026-11-02T12:00:00Z",
        until: "2026-11-02T23:59:59.000Z",
      })
      expect(exact.items.map((r) => r.sessionID)).toEqual([ses("title-mid")])
      const offset = yield* search.search({
        query: "kestrel",
        since: "2026-11-02T14:00:00+02:00",
        until: "2026-11-02T23:59:59",
      })
      expect(offset.items.map((r) => r.sessionID)).toEqual([ses("title-mid")])
      expect(
        (yield* search.search({ query: "kestrel", since: "2026-11-03T00:00:00Z" })).items.map((r) => r.sessionID),
      ).toEqual([ses("late")])
      expect((yield* search.search({ query: "kestrel", until: "2026-11-01" })).items.map((r) => r.sessionID)).toEqual([
        ses("early"),
      ])

      // Listing filters session time_updated.
      const listedDay = yield* search.search({ since: "2026-11-02", until: "2026-11-02" })
      expect(listedDay.items.map((s) => s.sessionID)).toEqual([ses("day-end")])
      const listedAfter = yield* search.search({ since: "2026-11-03T00:00:00Z" })
      expect(listedAfter.items.map((s) => s.sessionID)).toEqual([ses("title-mid"), ses("late")])
    }),
  )

  it.effect("rejects invalid since and until dates and inverted ranges", () =>
    Effect.gen(function* () {
      const { search } = yield* setup
      for (const value of [
        "yesterday",
        "2026-02-30",
        "1764000000000",
        "2026-11-01T25:00:00Z",
        "2026-11-01T12:00:00+25:00",
      ]) {
        const badSince = yield* search.search({ since: value }).pipe(Effect.flip)
        expect(badSince._tag).toBe("SessionSearch.InvalidDateError")
        const badUntil = yield* search.search({ query: "alpha", until: value }).pipe(Effect.flip)
        expect(badUntil._tag).toBe("SessionSearch.InvalidDateError")
      }
      const message = (yield* search.search({ since: "yesterday" }).pipe(Effect.flip)).message
      expect(message).toBe(
        'Invalid since date "yesterday". Use UTC ISO 8601 (e.g. 2026-11-01 or 2026-11-01T12:00:00Z).',
      )

      const inverted = yield* search.search({ since: "2026-11-02", until: "2026-11-01" }).pipe(Effect.flip)
      expect(inverted._tag).toBe("SessionSearch.InvalidDateError")
      const invertedSearch = yield* search
        .search({ query: "alpha", since: "2026-11-01T12:00:01Z", until: "2026-11-01T12:00:00Z" })
        .pipe(Effect.flip)
      expect(invertedSearch._tag).toBe("SessionSearch.InvalidDateError")
    }),
  )

  it.effect("sets partial only while the current index version is building or failed", () =>
    Effect.gen(function* () {
      const { db, search, addSession, addMessages } = yield* setup
      yield* addSession({ id: "a", title: "Otter notes" })
      yield* addMessages("a", [user("m1", "otter body")])
      yield* SessionSearchIndex.ensure(db)

      const empty = yield* search.search({ query: "otter" })
      expect(empty).toMatchObject({ partial: true, items: [] })
      expect(Object.keys(empty)).toEqual(["partial", "index", "items"])
      expect(yield* search.search({ query: "--" })).toEqual({ items: [] })

      expect(yield* SessionSearchIndex.buildChunk(db, { limit: 1 })).toEqual({ done: false })
      const building = yield* search.search({ query: "otter" })
      expect(building.partial).toBe(true)
      expect(Object.keys(building)).toEqual(["partial", "index", "items"])
      expect(building.items.map((r) => r.sessionID)).toEqual([ses("a")])

      const listed = yield* search.search()
      expect(listed.partial).toBeUndefined()
      expect("partial" in listed).toBe(false)

      yield* SessionSearchIndex.fail(db, "disk full")
      expect((yield* search.search({ query: "otter" })).partial).toBe(true)
      expect(yield* search.search({ query: "missing" })).toMatchObject({
        partial: true,
        index: { status: "failed" },
        items: [],
      })

      yield* SessionSearchIndex.retry(db)
      while (!(yield* SessionSearchIndex.buildChunk(db)).done) {}
      const done = yield* search.search({ query: "otter" })
      expect(done.partial).toBeUndefined()
      expect("partial" in done).toBe(false)
      expect(yield* search.search({ query: "missing" })).toEqual({ items: [] })

      yield* db
        .update(KVTable)
        .set({ value: { version: SessionSearchIndex.Version + 1, status: "building" } })
        .where(eq(KVTable.key, "session.search"))
        .run()
        .pipe(Effect.orDie)
      const newer = yield* search.search({ query: "otter" })
      expect(newer.partial).toBeUndefined()
      expect("partial" in newer).toBe(false)
    }),
  )

  it.effect(
    "reads windows around messageID, from start/end, across compactions, with cursors and tool detail toggle",
    () =>
      Effect.gen(function* () {
        const { search, addSession, addMessages, addParts } = yield* setup
        yield* addSession({ id: "a", title: "Deep session" })
        const compaction = SessionMessage.CompactionCompleted.make({
          id: msg("03"),
          type: "compaction",
          status: "completed",
          reason: "auto",
          summary: "Earlier summary before compaction",
          time: { created: DateTime.makeUnsafe(NOW - 4_000) },
        })
        const sys = SessionMessage.System.make({
          id: msg("04"),
          type: "system",
          text: "Internal system update",
          time: { created: DateTime.makeUnsafe(NOW - 3_000) },
        })
        const idle = SessionMessage.Idle.make({
          id: msg("05"),
          type: "idle",
          outcome: "succeeded",
          time: { created: DateTime.makeUnsafe(NOW - 2_000) },
        })
        yield* addMessages("a", [
          user("01", "before compaction prompt", NOW - 6_000),
          assistant("02", [textPart("before compaction answer")], NOW - 5_000),
          compaction,
          sys,
          idle,
          user("06", "after compaction prompt", NOW - 1_000),
          assistant("07", [], NOW),
        ])
        yield* addParts("a", "07", [
          toolPart("call_1", "read", { path: "src/foo.ts" }, "file body here"),
          toolPart("call_2", "shell", { command: "false" }, "exit code 1", true),
          textPart("answer from part row"),
        ])

        // Reading forward from the start includes pre-compaction messages and skips idle + system by default.
        const startPage = yield* search.read({ sessionID: ses("a"), direction: "after", limit: 2 })
        expect(startPage.session.title).toBe("Deep session")
        expect(startPage.messages.map((m) => m.messageID)).toEqual([msg("01"), msg("02")])
        expect(startPage.older).toBeUndefined()
        expect(startPage.newer).toBe(msg("02"))
        expect(Object.keys(startPage)).toEqual(["session", "newer", "messages"])

        // Passing a cursor back in the same direction never repeats a message.
        const nextPage = yield* search.read({ sessionID: ses("a"), messageID: msg("02"), direction: "after", limit: 2 })
        expect(nextPage.messages.map((m) => m.messageID)).toEqual([msg("03"), msg("06")])
        expect(nextPage.newer).toBe(msg("06"))

        // Around the compaction message, split evenly.
        const middle = yield* search.read({ sessionID: ses("a"), messageID: msg("03"), limit: 3 })
        expect(middle.messages.map((m) => m.messageID)).toEqual([msg("02"), msg("03"), msg("06")])
        expect(middle.older).toBe(msg("02"))
        expect(middle.newer).toBe(msg("06"))
        const earlier = yield* search.read({ sessionID: ses("a"), messageID: msg("02"), direction: "before" })
        expect(earlier.messages.map((m) => m.messageID)).toEqual([msg("01")])
        expect(earlier.older).toBeUndefined()

        // Default read (newest) shows compact one-line tool summaries and part text.
        const latest = yield* search.read({ sessionID: ses("a"), limit: 1 })
        expect(latest.messages).toHaveLength(1)
        expect(latest.messages[0]).toMatchObject({
          messageID: msg("07"),
          type: "assistant",
          text: "answer from part row",
          calls: ['read({"path":"src/foo.ts"})', 'shell({"command":"false"}) → error'],
        })
        expect(latest.older).toBe(msg("07"))
        expect(latest.newer).toBeUndefined()

        // Text comes back whole, and a limit over 50 is clamped instead of rejected.
        expect((yield* search.read({ sessionID: ses("a"), limit: 500 })).messages).toHaveLength(5)

        // full: true expands each tool call's input, output and error, and includes system messages.
        const detailed = yield* search.read({ sessionID: ses("a"), messageID: msg("07"), limit: 5, full: true })
        expect(detailed.messages.map((m) => m.messageID)).toEqual([msg("04"), msg("06"), msg("07")])
        expect(detailed.messages[2]?.calls).toEqual([
          { name: "read", status: "completed", input: '{"path":"src/foo.ts"}', output: "file body here" },
          { name: "shell", status: "error", input: '{"command":"false"}', error: "exit code 1" },
        ])

        // Missing session or message produces typed errors.
        const missingSession = yield* search.read({ sessionID: ses("missing") }).pipe(Effect.flip)
        expect(missingSession._tag).toBe("SessionSearch.SessionNotFoundError")
        const missingMessage = yield* search.read({ sessionID: ses("a"), messageID: msg("missing") }).pipe(Effect.flip)
        expect(missingMessage._tag).toBe("SessionSearch.MessageNotFoundError")
      }),
  )

  it.effect(
    "preserves snippet offsets across backticks, carets, ligatures, and emoji, and handles title-only hits",
    () =>
      Effect.gen(function* () {
        const { search, addSession, addMessages, buildIndex } = yield* setup
        const prefix = "log `code` ^2 😀 ß æ œ ".repeat(25)
        yield* addSession({ id: "title-only", title: "Zeppelin roadmap" })
        yield* addSession({ id: "mixed", title: "Mixed notes" })
        yield* addMessages("mixed", [user("m1", `${prefix}targetneedle after unicode prefix`)])
        yield* buildIndex

        const titleHit = yield* search.search({ query: "zeppelin" })
        expect(titleHit.items[0]?.matches).toHaveLength(1)
        expect(titleHit.items[0]?.matches?.[0]).toMatchObject({ type: "title", snippet: "Zeppelin roadmap" })

        const mixedHit = yield* search.search({ query: "targetneedle" })
        expect(mixedHit.items[0]?.matches?.[0]?.snippet).toContain("targetneedle after unicode prefix")

        expect(SessionSearchIndex.foldText("plain ASCII 123")).toBe("plain ASCII 123")
        expect(SessionSearchIndex.foldText("Łódź Straße æon œil þorn đĐ")).toBe("Lódź Strasse aeon oeil thorn dD")
      }),
  )

  it.effect("skips corrupt message rows when batch window decode falls back to per-row decoding", () =>
    Effect.gen(function* () {
      const { db, search, addSession, addMessages } = yield* setup
      yield* addSession({ id: "a", title: "Partial corrupt" })
      yield* addMessages("a", [user("01", "first valid"), user("02", "will corrupt"), user("03", "last valid")])
      yield* db
        .update(SessionMessageTable)
        .set({ data: { broken: true } as unknown as (typeof SessionMessageTable.$inferInsert)["data"] })
        .where(eq(SessionMessageTable.id, msg("02")))
        .run()
        .pipe(Effect.orDie)

      const page = yield* search.read({ sessionID: ses("a"), direction: "after", limit: 5 })
      expect(page.messages.map((m) => m.messageID)).toEqual([msg("01"), msg("03")])
    }),
  )

  it.effect("finds a turn by a string only in its tool calls or a shell turn, with its message id", () =>
    Effect.gen(function* () {
      const { search, addSession, addMessages, addParts, buildIndex } = yield* setup
      const filler = "plain output line\n".repeat(400)
      const base64 = Buffer.from(Array.from({ length: 600 }, (_, i) => (i * 37) % 251)).toString("base64")
      yield* addSession({ id: "t", title: "Tools" })
      yield* addMessages("t", [
        user("t1", "run the checks"),
        // A kernel cell's code, inline in the message.
        assistant("t2", [toolPart("c1", "kernel", { code: "const cell = 'kernelcellmarker'" }, "done")]),
        // A shell command, the head of an output and an error, in part rows.
        assistant("t3", []),
        assistant("t4", []),
        assistant("t5", []),
        // Past the indexed head of a long output, a binary output and a base64 payload.
        assistant("t6", []),
        SessionMessage.Shell.make({
          id: msg("t7"),
          type: "shell",
          shellID: Shell.ID.make("sh_law"),
          command: "git log --grep shellturnmarker",
          status: "exited",
          exit: 0,
          output: { output: "commit abc shelloutputmarker", cursor: 28, size: 28, truncated: false },
          time: { created: DateTime.makeUnsafe(NOW), completed: DateTime.makeUnsafe(NOW) },
        }),
      ])
      yield* addParts("t", "t3", [toolPart("c2", "shell", { command: "rg -n commandmarker src" }, "no matches")])
      yield* addParts("t", "t4", [toolPart("c3", "read", { path: "a.ts" }, `outputheadmarker\n${filler}`)])
      yield* addParts("t", "t5", [toolPart("c4", "shell", { command: "bun test" }, "errormarker: exit code 1", true)])
      yield* addParts("t", "t6", [
        toolPart("c5", "read", { path: "b.ts" }, `${filler}beyondheadmarker`),
        toolPart("c6", "read", { path: "c.bin" }, "\u0000ELF\u0001 binarymarker"),
        toolPart("c7", "read", { path: "d.png" }, base64),
      ])
      yield* buildIndex

      const found = (query: string) =>
        search.search({ query }).pipe(Effect.map((out) => out.items.flatMap((r) => (r.matches ?? []).map((m) => m.messageID))))
      expect(yield* found("kernelcellmarker")).toEqual([msg("t2")])
      expect(yield* found("commandmarker")).toEqual([msg("t3")])
      expect(yield* found("outputheadmarker")).toEqual([msg("t4")])
      expect(yield* found("errormarker")).toEqual([msg("t5")])
      expect(yield* found("shellturnmarker")).toEqual([msg("t7")])
      expect(yield* found("shelloutputmarker")).toEqual([msg("t7")])
      // The snippet shows the call it matched.
      const snippet = (yield* search.search({ query: "commandmarker" })).items[0]?.matches?.[0]?.snippet
      expect(snippet).toContain("rg -n commandmarker src")
      // The bound holds, and binary or base64 payloads are skipped.
      expect(yield* found("beyondheadmarker")).toEqual([])
      expect(yield* found("binarymarker")).toEqual([])
      expect(yield* found(base64.slice(0, 200))).toEqual([])
    }),
  )

  it.effect("lists sessions with their message and compaction counts", () =>
    Effect.gen(function* () {
      const { search, addSession, addMessages } = yield* setup
      yield* addSession({ id: "c", title: "Counted" })
      yield* addMessages("c", [
        user("c1", "one"),
        SessionMessage.CompactionCompleted.make({
          id: msg("c2"),
          type: "compaction",
          reason: "auto",
          status: "completed",
          summary: "summary",
          time: { created: DateTime.makeUnsafe(NOW) },
        }),
        user("c3", "three"),
      ])
      const listed = yield* search.search()
      expect(listed.items[0]).toMatchObject({ sessionID: ses("c"), messageCount: 3, compactionCount: 1 })
    }),
  )
  it.effect("reports the index's progress with the results so far while it builds", () =>
    Effect.gen(function* () {
      const { db, search, addSession, addMessages } = yield* setup
      yield* addSession({ id: "p", title: "Progress" })
      yield* addMessages("p", [user("p1", "older puffin note"), user("p2", "newer puffin note")])
      yield* SessionSearchIndex.ensure(db)
      // Titles, then the newest message only.
      yield* SessionSearchIndex.buildChunk(db)
      yield* SessionSearchIndex.buildChunk(db, { limit: 1 })

      const partial = yield* search.search({ query: "puffin" })
      expect(partial.items.flatMap((r) => (r.matches ?? []).map((m) => m.messageID))).toEqual([msg("p2")])
      expect(partial.index).toEqual({ status: "building", processed: 2, total: 3 })

      while (!(yield* SessionSearchIndex.buildChunk(db)).done) {}
      const full = yield* search.search({ query: "puffin" })
      expect(full.items[0]?.matches).toHaveLength(2)
      expect(full.index).toBeUndefined()
    }),
  )

  it.effect("cuts snippets and call summaries between tokens, never inside one", () =>
    Effect.gen(function* () {
      const { search, addSession, addMessages, buildIndex } = yield* setup
      const tokens = (text: string) => new Set(text.split(/\s+/).filter(Boolean))
      const secret = `sk-${"a1b2c3".repeat(12)}`
      const tail = `ghp_${"z9".repeat(120)}`
      // The snippet's window starts inside the secret and ends inside the tail.
      const text = `${"word ".repeat(28)}${secret} ${"word ".repeat(10)}gannetmarker ${"word ".repeat(10)}${tail} end`
      const input = { command: `curl -H "Authorization: Bearer ${secret}" ${"https://example.test/path ".repeat(3)}` }
      yield* addSession({ id: "k", title: "Tokens" })
      yield* addMessages("k", [user("k1", text), assistant("k2", [toolPart("c1", "shell", input, "ok")])])
      yield* buildIndex

      const snippet = (yield* search.search({ query: "gannetmarker" })).items[0]?.matches?.[0]?.snippet ?? ""
      expect(snippet).toContain("gannetmarker")
      const whole = tokens(text)
      for (const token of tokens(snippet.replaceAll("…", " "))) expect(whole.has(token)).toBe(true)

      const call = (yield* search.read({ sessionID: ses("k"), messageID: msg("k2"), limit: 1 })).messages[0]?.calls?.[0]
      expect(typeof call).toBe("string")
      const args = String(call).replace(/^shell\(/, "").replace(/… \[\d+ more chars\]\)$/, "")
      expect(args.length).toBeGreaterThan(0)
      const inputTokens = tokens(JSON.stringify(input))
      for (const token of tokens(args)) expect(inputTokens.has(token)).toBe(true)
    }),
  )
  it.effect("pages every ranked session and every match of a session exactly once, for any page size", () =>
    Effect.gen(function* () {
      const { search, addSession, addMessages, buildIndex } = yield* setup
      let seed = 7
      const random = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n)
      const expected = new Map<string, string[]>()
      for (let s = 0; s < 47; s++) {
        const id = `p${String(s).padStart(2, "0")}`
        yield* addSession({ id, title: s % 5 === 0 ? "walrus colony" : `session ${s}` })
        const count = 1 + random(7)
        const messages = Array.from({ length: count }, (_, m) =>
          user(`${id}m${m}`, `${"walrus ".repeat(1 + random(4))}${"filler ".repeat(random(30))}note ${s} ${m}`),
        )
        yield* addMessages(id, messages)
        expected.set(ses(id), [...(s % 5 === 0 ? [ses(id)] : []), ...messages.map((message) => message.id)])
      }
      yield* buildIndex

      for (const round of [0, 1, 2]) {
        const seen: string[] = []
        let offset: number | undefined = undefined
        let pages = 0
        do {
          const limit = 1 + random(round === 0 ? 3 : 20)
          const page: SessionSearch.SearchOutput = yield* search.search({ query: "walrus", limit, offset })
          seen.push(...page.items.map((result) => result.sessionID))
          expect(page.items.length).toBeLessThanOrEqual(limit)
          offset = page.next ?? undefined
          pages++
        } while (offset !== undefined && pages < 100)
        expect(seen.length).toBe(new Set(seen).size)
        expect(seen.toSorted()).toEqual([...expected.keys()].toSorted())
      }

      // A session's matches past its best 3, by paging with sessionID.
      for (const [sessionID, sources] of [...expected].filter(([, list]) => list.length > 3).slice(0, 4)) {
        const seen: string[] = []
        let offset: number | undefined = undefined
        do {
          const page: SessionSearch.SearchOutput = yield* search.search({
            query: "walrus",
            sessionID: sessionID as Session.ID,
            limit: 1 + random(3),
            offset,
          })
          seen.push(...(page.items[0]?.matches ?? []).map((match) => match.messageID ?? sessionID))
          offset = page.next ?? undefined
        } while (offset !== undefined)
        expect(seen.length).toBe(new Set(seen).size)
        expect(seen.toSorted()).toEqual(sources.toSorted())
      }

      // The same query pages the same way, and an offset past the end is empty with no next.
      const first = yield* search.search({ query: "walrus", limit: 7 })
      expect(yield* search.search({ query: "walrus", limit: 7, offset: 0 })).toEqual(first)
      expect(first.next).toBe(7)
      expect(first.items.every((result) => (result.matches ?? []).length <= 3)).toBe(true)
      const past = yield* search.search({ query: "walrus", limit: 5, offset: 47 })
      expect(past.items).toEqual([])
      expect(past.next).toBeUndefined()
      const scopedPast = yield* search.search({ query: "walrus", sessionID: ses("p00"), offset: 50 })
      expect(scopedPast.items).toEqual([])
      expect(scopedPast.next).toBeUndefined()
    }),
  )

  it.effect("returns uncut tool and message metadata on full reads, including before compaction and across sessions", () =>
    Effect.gen(function* () {
      const { db, search, addSession, addMessages, addParts } = yield* setup
      const body = "M".repeat(12_000)
      const otherProject = Project.ID.make("prj_other")
      yield* db
        .insert(ProjectTable)
        .values({ id: otherProject, worktree: AbsolutePath.make("/other"), sandboxes: [] })
        .run()
        .pipe(Effect.orDie)
      yield* addSession({ id: "caller", title: "Caller" })
      yield* addMessages("caller", [user("c0", "caller turn")])
      yield* db
        .insert(SessionTable)
        .values({
          id: ses("other"),
          project_id: otherProject,
          parent_id: null,
          slug: "other",
          directory: "/other",
          title: "Other session",
          version: "test",
          time_created: NOW,
          time_updated: NOW,
        })
        .run()
        .pipe(Effect.orDie)
      yield* addMessages("other", [
        user("m1", "start"),
        assistant("m2", []),
        SessionMessage.Synthetic.make({
          id: msg("m3"),
          type: "synthetic",
          text: "subagent finished",
          metadata: { source: "subagent", childID: "ses_child", payload: body },
          time: { created: DateTime.makeUnsafe(NOW) },
        }),
        SessionMessage.CompactionCompleted.make({
          id: msg("m4"),
          type: "compaction",
          status: "completed",
          reason: "manual",
          summary: "compacted",
          time: { created: DateTime.makeUnsafe(NOW) },
        }),
        SessionMessage.Synthetic.make({
          id: msg("m5"),
          type: "synthetic",
          text: "dismissed",
          metadata: { source: "questions", action: "dismiss", id: "q1" },
          time: { created: DateTime.makeUnsafe(NOW) },
        }),
        SessionMessage.Synthetic.make({
          id: msg("m6"),
          type: "synthetic",
          text: "empty synthetic meta",
          metadata: {},
          time: { created: DateTime.makeUnsafe(NOW) },
        }),
      ])
      yield* addParts("other", "m2", [
        SessionMessage.AssistantTool.make({
          type: "tool",
          id: "c1",
          name: "kernel",
          state: SessionMessage.ToolStateCompleted.make({
            status: "completed",
            input: { code: "tools.orchestrate({ action: 'lane' })" },
            content: [{ type: "text", text: "ok" }],
            metadata: { operations: [{ tool: "orchestrate", payload: body }] },
          }),
          time: { created: DateTime.makeUnsafe(NOW) },
        }),
        SessionMessage.AssistantTool.make({
          type: "tool",
          id: "c2",
          name: "read",
          state: SessionMessage.ToolStateCompleted.make({
            status: "completed",
            input: { path: "a.ts" },
            content: [{ type: "text", text: "empty meta" }],
            metadata: {},
          }),
          time: { created: DateTime.makeUnsafe(NOW) },
        }),
        SessionMessage.AssistantTool.make({
          type: "tool",
          id: "c3",
          name: "shell",
          state: SessionMessage.ToolStateError.make({
            status: "error",
            input: { command: "bun test" },
            error: { type: "unknown", message: "boom" },
            content: [{ type: "text", text: "stderr" }],
            metadata: { exitCode: 2, payload: body },
          }),
          time: { created: DateTime.makeUnsafe(NOW) },
        }),
        SessionMessage.AssistantTool.make({
          type: "tool",
          id: "c4",
          name: "monitor",
          state: SessionMessage.ToolStateRunning.make({
            status: "running",
            input: { target: "job-1" },
            metadata: { progress: "halfway", payload: body },
          }),
          time: { created: DateTime.makeUnsafe(NOW) },
        }),
        SessionMessage.AssistantTool.make({
          type: "tool",
          id: "c5",
          name: "write",
          state: SessionMessage.ToolStateStreaming.make({
            status: "streaming",
            input: '{"path":"b.ts"',
          }),
          time: { created: DateTime.makeUnsafe(NOW) },
        }),
      ])

      const summary = yield* search.read({ sessionID: ses("other"), direction: "after", limit: 10 })
      expect(summary.messages[1]?.calls?.[0]).toBeTypeOf("string")
      expect(summary.messages[2]?.metadata).toBeUndefined()
      expect(summary.messages[4]?.metadata).toBeUndefined()

      const detailed = yield* search.read({ sessionID: ses("other"), direction: "after", limit: 10, full: true })
      const calls = detailed.messages[1]?.calls ?? []
      expect(calls[0]).toEqual({
        name: "kernel",
        status: "completed",
        input: JSON.stringify({ code: "tools.orchestrate({ action: 'lane' })" }),
        output: "ok",
        metadata: { operations: [{ tool: "orchestrate", payload: body }] },
      })
      expect(calls[1]).toEqual({
        name: "read",
        status: "completed",
        input: '{"path":"a.ts"}',
        output: "empty meta",
      })
      expect("metadata" in (calls[1] as object)).toBe(false)
      expect(calls[2]).toEqual({
        name: "shell",
        status: "error",
        input: '{"command":"bun test"}',
        error: "boom",
        output: "stderr",
        metadata: { exitCode: 2, payload: body },
      })
      expect(calls[3]).toEqual({
        name: "monitor",
        status: "running",
        input: '{"target":"job-1"}',
        metadata: { progress: "halfway", payload: body },
      })
      expect(calls[4]).toEqual({
        name: "write",
        status: "streaming",
        input: '{"path":"b.ts"',
      })
      expect("metadata" in (calls[4] as object)).toBe(false)
      expect(detailed.messages[2]?.metadata).toEqual({ source: "subagent", childID: "ses_child", payload: body })
      expect(detailed.messages[4]?.metadata).toEqual({ source: "questions", action: "dismiss", id: "q1" })
      expect("metadata" in (detailed.messages[5] as object)).toBe(false)

      const encoded = Schema.encodeSync(SessionSearch.ReadOutput)(detailed)
      expect(encoded.messages[1]?.calls?.[0]).toEqual(calls[0])
      expect(encoded.messages[2]?.metadata).toEqual({ source: "subagent", childID: "ses_child", payload: body })
    }),
  )

  it.effect("keeps non-full session reads and model-facing history reads byte-identical with or without metadata", () =>
    Effect.gen(function* () {
      const { db, search, addSession, addMessages, addParts } = yield* setup
      const body = "META_PAYLOAD_" + "X".repeat(12_000)

      const seedSession = (id: string, withMetadata: boolean) =>
        Effect.gen(function* () {
          yield* addSession({ id, title: "Shared title" })
          yield* addMessages(id, [
            user(`${id}_1`, "before compaction"),
            assistant(`${id}_2`, []),
            SessionMessage.Synthetic.make({
              id: msg(`${id}_3`),
              type: "synthetic",
              text: "pre-compaction synthetic",
              ...(withMetadata ? { metadata: { source: "subagent", payload: body } } : {}),
              time: { created: DateTime.makeUnsafe(NOW) },
            }),
            SessionMessage.CompactionCompleted.make({
              id: msg(`${id}_4`),
              type: "compaction",
              status: "completed",
              reason: "manual",
              summary: "compacted summary",
              time: { created: DateTime.makeUnsafe(NOW) },
            }),
            assistant(`${id}_5`, []),
            SessionMessage.Synthetic.make({
              id: msg(`${id}_6`),
              type: "synthetic",
              text: "post-compaction synthetic",
              ...(withMetadata ? { metadata: { source: "questions", action: "dismiss", payload: body } } : {}),
              time: { created: DateTime.makeUnsafe(NOW) },
            }),
          ])
          yield* addParts(id, `${id}_2`, [
            SessionMessage.AssistantTool.make({
              type: "tool",
              id: "pre_call_1",
              name: "kernel",
              state: SessionMessage.ToolStateCompleted.make({
                status: "completed",
                input: { code: "return 1" },
                content: [{ type: "text", text: "1" }],
                ...(withMetadata ? { metadata: { operations: [{ tool: "orchestrate", payload: body }] } } : {}),
              }),
              time: { created: DateTime.makeUnsafe(NOW) },
            }),
          ])
          yield* addParts(id, `${id}_5`, [
            SessionMessage.AssistantTool.make({
              type: "tool",
              id: "post_call_1",
              name: "kernel",
              state: SessionMessage.ToolStateCompleted.make({
                status: "completed",
                input: { code: "return 2" },
                content: [{ type: "text", text: "2" }],
                ...(withMetadata ? { metadata: { operations: [{ tool: "orchestrate", payload: body }] } } : {}),
              }),
              time: { created: DateTime.makeUnsafe(NOW) },
            }),
            SessionMessage.AssistantTool.make({
              type: "tool",
              id: "post_call_2",
              name: "shell",
              state: SessionMessage.ToolStateError.make({
                status: "error",
                input: { command: "false" },
                error: { type: "unknown", message: "failed" },
                content: [{ type: "text", text: "err" }],
                ...(withMetadata ? { metadata: { exitCode: 1, payload: body } } : {}),
              }),
              time: { created: DateTime.makeUnsafe(NOW) },
            }),
          ])
        })

      yield* seedSession("plain", false)
      yield* seedSession("meta", true)

      const normalize = (value: unknown) =>
        JSON.stringify(value).replaceAll("ses_meta", "ses_plain").replaceAll("msg_meta_", "msg_plain_")

      // 1. Non-full session read (default & explicit full: false) is byte-identical with or without metadata.
      const plainSummary = yield* search.read({ sessionID: ses("plain"), direction: "after", limit: 20 })
      const metaSummary = yield* search.read({ sessionID: ses("meta"), direction: "after", limit: 20 })
      const metaSummaryFalse = yield* search.read({
        sessionID: ses("meta"),
        direction: "after",
        limit: 20,
        full: false,
      })
      const rawMetaSummary = JSON.stringify(metaSummary)
      expect(rawMetaSummary).not.toContain("META_PAYLOAD_")
      expect(JSON.stringify(metaSummaryFalse)).toBe(rawMetaSummary)
      expect(normalize(metaSummary)).toBe(JSON.stringify(plainSummary))

      // 2. Model-facing history read + LLM lowering is byte-identical with or without metadata,
      //    and remains bounded by the latest compaction.
      const plainHistory = yield* SessionHistory.load(db, ses("plain"), "latest")
      const metaHistory = yield* SessionHistory.load(db, ses("meta"), "latest")
      expect(metaHistory.map((m) => m.id)).toEqual([msg("meta_4"), msg("meta_5"), msg("meta_6")])
      const plainLLM = toLLMMessages(plainHistory, model, "provider")
      const metaLLM = toLLMMessages(metaHistory, model, "provider")
      const rawMetaLLM = JSON.stringify(metaLLM)
      expect(rawMetaLLM).not.toContain("META_PAYLOAD_")
      expect(rawMetaLLM).not.toContain("operations")
      expect(rawMetaLLM).not.toContain("dismiss")
      expect(normalize(metaLLM)).toBe(JSON.stringify(plainLLM))

      // 3. Meanwhile, full: true on ses_meta reads both pre- and post-compaction metadata intact.
      const metaFull = yield* search.read({ sessionID: ses("meta"), direction: "after", limit: 20, full: true })
      expect(metaFull.messages[1]?.calls?.[0]).toMatchObject({
        name: "kernel",
        metadata: { operations: [{ tool: "orchestrate", payload: body }] },
      })
      expect(metaFull.messages[2]?.metadata).toEqual({ source: "subagent", payload: body })
      expect(metaFull.messages[4]?.calls?.[0]).toMatchObject({
        name: "kernel",
        metadata: { operations: [{ tool: "orchestrate", payload: body }] },
      })
      expect(metaFull.messages[4]?.calls?.[1]).toMatchObject({
        name: "shell",
        metadata: { exitCode: 1, payload: body },
      })
      expect(metaFull.messages[5]?.metadata).toEqual({ source: "questions", action: "dismiss", payload: body })
    }),
  )
})
