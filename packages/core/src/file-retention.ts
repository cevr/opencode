export * as FileRetention from "./file-retention.js"

import { Duration, Effect, Option } from "effect"
import { FSUtil } from "@opencode/util/fs-util"

/** Files a sweep stats before the event loop gets a turn, so a sweep of many files never holds the server. */
export const PageSize = 256

export const cleanup = Effect.fn("FileRetention.cleanup")(function* (
  fs: FSUtil.Interface,
  files: ReadonlyArray<string>,
  retention: Duration.Input,
) {
  const cutoff = Date.now() - Duration.toMillis(retention)
  for (let start = 0; start < files.length; start += PageSize) {
    if (start > 0) yield* Effect.yieldNow
    yield* Effect.forEach(
      files.slice(start, start + PageSize),
      (file) =>
        Effect.gen(function* () {
          const info = yield* fs.stat(file).pipe(Effect.orElseSucceed(() => undefined))
          const mtime = info && Option.getOrUndefined(info.mtime)
          if (!mtime || mtime.getTime() >= cutoff) return
          yield* fs.remove(file).pipe(Effect.ignore)
        }),
      { concurrency: 8, discard: true },
    )
  }
})
