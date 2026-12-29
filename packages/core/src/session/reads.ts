export * as SessionReads from "./reads.js"

import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm"
import { PreparedRead } from "../database/prepared-read.js"
import { ProjectTable } from "../project/sql.js"
import { SessionSide } from "./side.js"
import { SessionMessageTable, SessionPartTable, SessionTable } from "./sql.js"

/** Fork (reads prepare once): the Session store's frequent reads, each built once per database and shape. */

type Order = "asc" | "desc"

export const session = PreparedRead.define((db, _: "id") =>
  db
    .select()
    .from(SessionTable)
    .where(eq(SessionTable.id, sql.placeholder("id"))),
)

export type ListShape = {
  readonly order: Order
  readonly directory: boolean
  readonly workspace: boolean
  readonly project: boolean
  /** `root` also matches a Session without a path in the project's own directory. */
  readonly subpath: "none" | "root" | "exact"
  readonly search: boolean
  readonly parent: "any" | "null" | "id"
  readonly archived: "any" | "yes" | "no"
  readonly anchor: boolean
  readonly limit: boolean
}

export const list = PreparedRead.define((db, shape: ListShape) => {
  const sortColumn = SessionTable.time_updated
  // A placeholder skips the column's own encoding, which paths need.
  const directory = sql.param(sql.placeholder("directory"), SessionTable.directory)
  const path = sql.param(sql.placeholder("subpath"), SessionTable.path)
  const anchorTime = sql.placeholder("anchorTime")
  const anchorID = sql.placeholder("anchorID")
  // Only forks can be side threads, so short-circuit before inspecting metadata JSON.
  const conditions: SQL[] = [
    sql`(${SessionTable.fork_session_id} IS NULL OR ${SessionTable.metadata} IS NULL OR json_type(${SessionTable.metadata}, ${SessionSide.METADATA_PATH}) IS NOT 'true')`,
  ]
  if (shape.directory) conditions.push(eq(SessionTable.directory, directory))
  if (shape.workspace) conditions.push(eq(SessionTable.workspace_id, sql.placeholder("workspaceID")))
  if (shape.project) conditions.push(eq(SessionTable.project_id, sql.placeholder("project")))
  if (shape.subpath !== "none") {
    const exact = eq(SessionTable.path, path)
    // V1 could leave path unset. Only the project's own directory proves that such a row is at the root.
    const root =
      shape.subpath === "root"
        ? db
            .select({ worktree: ProjectTable.worktree })
            .from(ProjectTable)
            .where(eq(ProjectTable.id, sql.placeholder("project")))
        : undefined
    conditions.push(root ? or(exact, and(isNull(SessionTable.path), eq(SessionTable.directory, root)))! : exact)
  }
  if (shape.search) conditions.push(sql`${SessionTable.title} GLOB ${sql.placeholder("search")}`)
  if (shape.parent !== "any")
    conditions.push(
      shape.parent === "null"
        ? isNull(SessionTable.parent_id)
        : eq(SessionTable.parent_id, sql.placeholder("parentID")),
    )
  if (shape.archived !== "any")
    conditions.push(
      shape.archived === "yes" ? isNotNull(SessionTable.time_archived) : isNull(SessionTable.time_archived),
    )
  if (shape.anchor) {
    conditions.push(
      shape.order === "asc"
        ? or(gt(sortColumn, anchorTime), and(eq(sortColumn, anchorTime), gt(SessionTable.id, anchorID)))!
        : or(lt(sortColumn, anchorTime), and(eq(sortColumn, anchorTime), lt(SessionTable.id, anchorID)))!,
    )
  }
  const query = db
    .select()
    .from(SessionTable)
    .where(and(...conditions))
    .orderBy(
      shape.order === "asc" ? asc(sortColumn) : desc(sortColumn),
      shape.order === "asc" ? asc(SessionTable.id) : desc(SessionTable.id),
    )
  return shape.limit ? query.limit(sql.placeholder("limit")) : query
})

export const message = PreparedRead.define((db, _: "id") =>
  db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, sql.placeholder("id"))),
)

export const messageSeq = PreparedRead.define((db, _: "id") =>
  db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sql.placeholder("sessionID")),
        eq(SessionMessageTable.id, sql.placeholder("id")),
      ),
    ),
)

export type MessagesShape = {
  readonly order: Order
  readonly anchor: boolean
  readonly type: boolean
  readonly limit: boolean
}

export const messages = PreparedRead.define((db, shape: MessagesShape) => {
  const anchor = sql.placeholder("anchor")
  const query = db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sql.placeholder("sessionID")),
        shape.anchor
          ? shape.order === "asc"
            ? gt(SessionMessageTable.seq, anchor)
            : lt(SessionMessageTable.seq, anchor)
          : undefined,
        shape.type ? eq(SessionMessageTable.type, sql.placeholder("type")) : undefined,
      ),
    )
    .orderBy(shape.order === "asc" ? asc(SessionMessageTable.seq) : desc(SessionMessageTable.seq))
  return shape.limit ? query.limit(sql.placeholder("limit")) : query
})

/** The parts of `count` messages, bound as `id0`, `id1` and on: see {@link partValues}. */
export const parts = PreparedRead.define((db, count: number) =>
  db
    .select()
    .from(SessionPartTable)
    .where(
      inArray(
        SessionPartTable.message_id,
        Array.from({ length: count }, (_, index) => sql.placeholder(`id${index}`)),
      ),
    )
    .orderBy(asc(SessionPartTable.message_id), asc(SessionPartTable.ordinal)),
)

export const partValues = (ids: ReadonlyArray<string>) => Object.fromEntries(ids.map((id, index) => [`id${index}`, id]))
