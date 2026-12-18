import { readFile } from "node:fs/promises"
import type { Info } from "./service.js"

// Shared by the Effect and Promise clients and written by the server; free of Effect like service-probe.ts.

/**
 * A migration blocks the server's only thread: a CREATE INDEX over a long session table holds its event loop for
 * minutes, so its /api/info cannot answer. While each pending migration runs, the service keeps this file beside its
 * registration fresh from another thread, and `ensure()` waits for it instead of judging it dead.
 */
export type MigrationStatus = {
  /** The service process running the migration: the file is trusted only for the registered pid. */
  readonly pid: number
  /** The migration's id, e.g. `20261217234249_session_message_running_compaction`. */
  readonly migration: string
  /** Epoch ms the migration started. */
  readonly started: number
  /** Epoch ms of the last heartbeat. */
  readonly heartbeat: number
  /** Size of the database file, which bounds how long a migration may take. */
  readonly bytes: number
}

/** The status file of the service registered at `registration`. */
export const migrationFile = (registration: string) => registration + ".migration"

/** Milliseconds between heartbeats. A wait fails once none came for the client's whole start timeout. */
export const migrationHeartbeatInterval = 1_000

/**
 * Seconds a migration may take per GB of store (a store counts as at least 1 GB), past the start timeout, however
 * often it beats: the bound for a migration that keeps beating without ending. A partial index over session_message
 * measured (Dec 2026) about 4 s per GB of store with its file not cached; about fifteen times that leaves room for a
 * loaded host (Dec 17: 63 s on a 12.8 GB store, about 5 s/GB).
 */
export const migrationSecondsPerGB = 60

/** The status of `info`'s process, when it is migrating; anything else (no file, another pid, unreadable) is none. */
export async function migrationStatus(registration: string, info: Info): Promise<MigrationStatus | undefined> {
  const text = await readFile(migrationFile(registration), "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  try {
    const status = JSON.parse(text) as Partial<MigrationStatus>
    if (
      status.pid !== info.pid ||
      typeof status.migration !== "string" ||
      typeof status.started !== "number" ||
      typeof status.heartbeat !== "number" ||
      typeof status.bytes !== "number"
    )
      return undefined
    return status as MigrationStatus
  } catch {
    return undefined
  }
}

/**
 * How long a client may wait for a migrating service: a start timeout past its last heartbeat, never past the start
 * timeout plus {@link migrationSecondsPerGB} per GB of store (at least one) from when the migration started.
 */
export function migrationDeadline(status: MigrationStatus, startTimeout: number) {
  return Math.min(status.heartbeat + startTimeout, status.started + migrationBound(status, startTimeout))
}

/** The longest a migration of this store is waited for, from its start. */
export function migrationBound(status: MigrationStatus, startTimeout: number) {
  return startTimeout + Math.max(1, status.bytes / 1e9) * migrationSecondsPerGB * 1000
}

/** Why a wait for a migrating service ended without it. */
export function migrationStalled(info: Info, status: MigrationStatus, startTimeout: number) {
  const silent = Date.now() - status.heartbeat >= startTimeout
  return new Error(
    silent
      ? `Background service at ${info.url} (pid ${info.pid}) stopped reporting progress on migration ${status.migration} for ${Math.round(startTimeout / 1000)}s. ` +
        "It was left running; if it is stuck, restart it with `opencode service restart`."
      : `Background service at ${info.url} (pid ${info.pid}) is still running migration ${status.migration} past its bound of ` +
        `${Math.round(migrationBound(status, startTimeout) / 1000)}s for a ${(status.bytes / 1e9).toFixed(1)} GB store. ` +
        "It was left running; if it is stuck, restart it with `opencode service restart`.",
  )
}

/** Whether `pid` is a live process. */
export function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * The migration watch of one `ensure()` call: before each decision it asks whether the registered service is
 * migrating, and while it is, moves the call's deadline to {@link migrationDeadline} and reports each new migration.
 */
export function migrationWatch(file: string, startTimeout: number, onMigrating?: (migration: string) => void) {
  let current: { readonly info: Info; readonly status: MigrationStatus } | undefined
  let reported: string | undefined
  return {
    /**
     * The migration the registered service was last seen running, with its service, for the error when the wait ends:
     * whoever started that service, a wait that ends while it is set ended on that migration.
     */
    last: () => current,
    /**
     * Whether the registered process still holds the service, so a start must not race it with another server: it is
     * alive and either holds its address without answering (a hung or stopped server) or was seen migrating. A live
     * pid whose address refuses and that never reported a migration is not taken for a server (a pid reused after a
     * crash): it is replaced as before.
     */
    holds(info: Info | undefined, timedOut: boolean) {
      return info !== undefined && alive(info.pid) && (timedOut || current?.info.pid === info.pid)
    },
    /** Whether `info` is migrating now (its heartbeat fresh and its process alive), and until when to wait. */
    async check(info: Info | undefined): Promise<number | undefined> {
      const status = info === undefined ? undefined : await migrationStatus(file, info)
      // Only the registered, live process's own migration counts: a file a dead or replaced server left is ignored.
      if (info === undefined || status === undefined || !alive(info.pid)) {
        current = undefined
        return undefined
      }
      current = { info, status }
      const until = migrationDeadline(status, startTimeout)
      if (Date.now() >= until) return undefined
      if (reported !== status.migration) {
        reported = status.migration
        onMigrating?.(status.migration)
      }
      return until
    },
  }
}
