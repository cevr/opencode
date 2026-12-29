import { spawn } from "node:child_process"
import { Effect } from "effect"

// A command in a process group of its own, as the daemon starts one, ended with the test.
export const started = (script: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const child = spawn("sh", ["-c", script], { detached: true, stdio: "ignore" })
      const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()))
      return { pid: child.pid!, ended }
    }),
    ({ pid }) =>
      Effect.sync(() => {
        try {
          process.kill(-pid, "SIGKILL")
        } catch {}
      }),
  )
