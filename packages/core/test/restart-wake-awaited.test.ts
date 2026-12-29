// Which commands a restart found over still have work waiting on them (RestartWake.isAwaited): only those start a turn. Any
// other's notice waits for its session's next turn. The whole app over the same law: restart-open-work.test.ts and
// shell-restart-wake.test.ts.
import { expect, test } from "bun:test"
import { RestartWake } from "@opencode/core/session/execution/restart-wake"

const ASKED = 1_000
const HOURS = 18 * 3_600_000
/** A root's plain background command, started after its newest user message. */
const root: RestartWake.Killed = {
  owner: "root",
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
  // A subagent that owes its parent a report.
  ["a waited-on subagent's command", { ...root, owner: "owing" }, true],
  ["one from before its newest prompt", { ...root, owner: "owing", startedAt: ASKED - 1 }, true],
  [
    "a waited-on subagent's foreground cell call, with no job row",
    { ...root, owner: "owing", background: false },
    true,
  ],
  ["a waited-on subagent's detached command", { ...root, owner: "owing", detached: true }, false],
  [
    "a detached command a subagent's open task waits on",
    { ...root, owner: "owing", open: true, detached: true },
    true,
  ],
  // One whose parent has its report.
  ["a reported subagent's command", { ...root, owner: "reported" }, false],
  ["a reported subagent's from before its newest prompt", { ...root, owner: "reported", startedAt: ASKED - 1 }, false],
  ["a reported subagent's that ended by itself", { ...root, owner: "reported", ended: true }, false],
  // One that ended by itself is news to any session with work still open, and to no other.
  ["a waited-on subagent's that ended by itself", { ...root, owner: "owing", ended: true }, true],
  [
    "a waited-on subagent's detached one that ended by itself",
    { ...root, owner: "owing", ended: true, detached: true },
    true,
  ],
  ["a root's that ended by itself, of an earlier task", { ...root, ended: true, startedAt: ASKED - 1 }, false],
  ["a root's that ended by itself, of its newest task", { ...root, ended: true }, true],
  [
    "a root's foreground cell call of its newest task that ended by itself",
    { ...root, ended: true, background: false },
    true,
  ],
  [
    "a root's foreground cell call of an earlier task that ended by itself",
    { ...root, ended: true, background: false, startedAt: ASKED - 1 },
    false,
  ],
  ["a reported subagent's foreground cell call", { ...root, owner: "reported", background: false }, false],
  [
    "a call an older server recorded, which may have been cancelled long ago",
    { ...root, owner: "owing", background: false, cancelClears: false },
    false,
  ],
]

for (const [name, killed, awaited] of table)
  test(`${name}: ${awaited ? "awaited" : "told at the next turn"}`, () => {
    expect(RestartWake.isAwaited(killed)).toBe(awaited)
  })
