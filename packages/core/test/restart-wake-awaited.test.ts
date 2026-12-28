// Which commands a restart killed still have work waiting on them (RestartWake.isAwaited): only those start a turn. Any
// other's notice waits for its session's next turn. The whole app over the same law: restart-open-work.test.ts and
// shell-restart-wake.test.ts.
import { expect, test } from "bun:test"
import { RestartWake } from "@opencode/core/session/execution/restart-wake"

const ASKED = 1_000
const HOURS = 18 * 3_600_000
/** A root's plain background command, started after its newest user message. */
const root: RestartWake.Killed = {
  subagent: false,
  background: true,
  detached: false,
  cancelClears: true,
  startedAt: ASKED + 1,
  askedAt: ASKED,
}

const table: ReadonlyArray<readonly [string, RestartWake.Killed, boolean]> = [
  // The root rule: change these rows with it.
  ["a root's command of its newest task", root, true],
  ["one started in the same millisecond as the task", { ...root, startedAt: ASKED }, true],
  ["one of an earlier task", { ...root, startedAt: ASKED - 1 }, false],
  ["one of a session no user ever prompted", { ...root, askedAt: undefined }, true],
  ["one a cell's continuation started after the turn had ended", { ...root, startedAt: ASKED + HOURS }, true],
  ["one of a session idle since before this version was installed", { ...root, startedAt: 2, askedAt: 1 }, true],
  ["a root's foreground cell call, with no job row", { ...root, background: false }, false],
  ["a root's detached command", { ...root, detached: true }, false],
  // A subagent, whose parent hears its report.
  ["a subagent's command", { ...root, subagent: true }, true],
  ["a subagent's command from before its newest prompt", { ...root, subagent: true, startedAt: ASKED - 1 }, true],
  ["a subagent's foreground cell call, with no job row", { ...root, subagent: true, background: false }, true],
  ["a subagent's detached command", { ...root, subagent: true, detached: true }, false],
  [
    "a call an older server recorded, which may have been cancelled long ago",
    { ...root, subagent: true, background: false, cancelClears: false },
    false,
  ],
]

for (const [name, killed, awaited] of table)
  test(`${name}: ${awaited ? "awaited" : "told at the next turn"}`, () => {
    expect(RestartWake.isAwaited(killed)).toBe(awaited)
  })
