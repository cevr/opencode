import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import type { FSUtil } from "@opencode/util/fs-util"
import { FileRetention } from "@opencode/core/file-retention"

const RETENTION_MS = 60_000

// A file system whose stat answers at once, so nothing but the sweep itself decides when the event loop runs.
const files = (count: number) => {
  const now = Date.now()
  const mtimes = new Map(
    Array.from({ length: count }, (_, index) => [
      `/retained/file-${index}`,
      now - (index % 3 === 0 ? 2 : 0) * RETENTION_MS,
    ]),
  )
  const removed: string[] = []
  const stretches: number[] = [0]
  let turning = true
  // Counts stats between two turns of the event loop: each turn starts a new stretch.
  const turn = () => {
    if (!turning) return
    stretches.push(0)
    setImmediate(turn)
  }
  setImmediate(turn)
  const fs = {
    stat: (file: string) =>
      Effect.sync(() => {
        stretches[stretches.length - 1]!++
        const mtime = mtimes.get(file)
        return { mtime: mtime === undefined ? Option.none() : Option.some(new Date(mtime)) }
      }),
    remove: (file: string) => Effect.sync(() => void removed.push(file)),
  } as unknown as FSUtil.Interface
  return {
    fs,
    paths: [...mtimes.keys()],
    expired: [...mtimes].filter(([, mtime]) => mtime < now - RETENTION_MS).map(([file]) => file),
    removed,
    longest: () => {
      turning = false
      return Math.max(...stretches)
    },
  }
}

describe("FileRetention.cleanup", () => {
  test("a sweep of 20,000 files gives the event loop a turn at least every 256 stats and removes only expired files", async () => {
    const sweep = files(20_000)
    await Effect.runPromise(FileRetention.cleanup(sweep.fs, sweep.paths, RETENTION_MS))
    const longest = sweep.longest()
    expect({ longest, removed: sweep.removed.toSorted() }).toEqual({
      longest: Math.min(longest, 256),
      removed: sweep.expired.toSorted(),
    })
  })
})
