import { rmSync, statSync } from "node:fs"
import { Worker } from "node:worker_threads"
import { migrationFile, migrationHeartbeatInterval, type MigrationStatus } from "@opencode/client/effect/service"
import type { Lifecycle } from "@opencode/server/process"

// The heartbeat runs on its own thread because the migration it reports holds the main one. Evaluated source, not a
// worker entrypoint, so a compiled binary needs no extra file.
const source = `
const { workerData } = require("node:worker_threads")
const fs = require("node:fs")
const beat = () => {
  try {
    fs.writeFileSync(workerData.file + ".tmp", JSON.stringify({ ...workerData.status, heartbeat: Date.now() }), { mode: 0o600 })
    fs.renameSync(workerData.file + ".tmp", workerData.file)
  } catch {}
}
beat()
setInterval(beat, workerData.interval)
`

/**
 * Reports each migration the managed service runs in the status file beside its registration, kept fresh every
 * {@link migrationHeartbeatInterval} ms from a worker thread until the migration ends; then the file is removed.
 */
export function migrationHeartbeat(registration: string, database: string): NonNullable<Lifecycle["migrations"]> {
  const file = migrationFile(registration)
  let worker: Worker | undefined
  const stop = () => {
    // Terminated before the file goes, so no beat lands after it.
    void worker?.terminate()
    worker = undefined
    rmSync(file + ".tmp", { force: true })
    rmSync(file, { force: true })
  }
  return {
    started: (migration) => {
      stop()
      const bytes = (() => {
        try {
          return statSync(database).size
        } catch {
          return 0
        }
      })()
      const status: Omit<MigrationStatus, "heartbeat"> = { pid: process.pid, migration, started: Date.now(), bytes }
      worker = new Worker(source, {
        eval: true,
        workerData: { file, status, interval: migrationHeartbeatInterval },
      })
      worker.unref()
    },
    ended: () => stop(),
  }
}
