export * as DatabaseOwner from "./owner.js"

import { openLock, type LockFile } from "#sqlite"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { join } from "node:path"

/**
 * One server instance on one store, as the store names it (`session_v2.owner`), and whether another one is gone.
 *
 * "Gone" is a dead process or a closed instance, never a slow one. Each instance holds the lock of a file of its own
 * beside the database for as long as it has the database open. The OS drops the lock when the process dies, however it
 * dies, and keeps it while the process is stopped or stalled. So nothing here reads a clock, a heartbeat or a pid.
 *
 * The lock is SQLite's own on an empty database file: the driver the store already needs takes it on every platform,
 * two instances in one process exclude each other, and a child process never inherits it (a `flock` would pass to one).
 */
export interface Interface {
  readonly id: string
  /** Whether other servers can have this store open: false for an in-memory or injected database. */
  readonly shared: boolean
  /**
   * Whether the instance `id` names is gone, for good. Only its free lock or its missing file says so: when the lock
   * cannot be read, the instance counts as alive.
   */
  readonly gone: (id: string) => boolean
}

/** The process an instance ID was made in, for a message to the user. Never proof that the instance lives. */
export const pid = (id: string) => Number.parseInt(id, 10)

const create = () => `${process.pid}-${randomUUID()}`

/** The instance of a store nobody else can open: any other name in it is a past one's. */
export const alone = (): Interface => {
  const id = create()
  return { id, shared: false, gone: (other) => other !== id }
}

/** The instance of a database file. Its lock is freed as the scope closes, so open the scope around the database's. */
export const make = (database: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      // By its real path: two servers that spell the path differently must look in one place.
      const directory = `${realpathSync(database)}.owners`
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      // What dead processes left. The lock is held while its file goes, so an instance that is only now being made
      // either keeps its file or sees that it lost it.
      for (const id of readdirSync(directory)) ifFree(join(directory, id), () => rmSync(join(directory, id)))
      return { directory, ...hold(directory) }
    }),
    (held) =>
      Effect.sync(() => {
        rmSync(join(held.directory, held.id), { force: true })
        held.lock.close()
      }),
  ).pipe(
    Effect.map((held): Interface => {
      // An instance that is gone stays gone: no other takes its ID.
      const known = new Set<string>()
      return {
        id: held.id,
        shared: true,
        gone: (id) => {
          if (id === held.id) return false
          if (!known.has(id) && ifFree(join(held.directory, id))) known.add(id)
          return known.has(id)
        },
      }
    }),
  )

/** How often a new instance tries for a file another server's clean-up is looking at. */
const ATTEMPTS = 10

function hold(directory: string) {
  for (let attempt = 1; ; attempt++) {
    const id = create()
    const file = join(directory, id)
    const lock = openLock(file)
    try {
      lock.exec("PRAGMA journal_mode = MEMORY")
      lock.exec("BEGIN EXCLUSIVE")
      if (existsSync(file)) return { id, lock }
      lock.close()
    } catch (error) {
      lock.close()
      if (attempt === ATTEMPTS) throw error
    }
  }
}

/**
 * Whether no instance holds the file's lock: it is free or missing. `then` runs while the lock is kept from any other.
 * It reads under a shared lock, so two servers that look at once do not take each other for the owner.
 */
function ifFree(file: string, then?: () => void) {
  if (!existsSync(file)) return true
  let lock: LockFile | undefined
  try {
    lock = openLock(file)
    lock.exec("BEGIN")
    lock.exec("SELECT count(*) FROM sqlite_master")
    then?.()
    return true
  } catch {
    // Held, or not to be read.
    return !existsSync(file)
  } finally {
    lock?.close()
  }
}
