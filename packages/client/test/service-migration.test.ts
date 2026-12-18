import { NodeFileSystem } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Service } from "../src/effect/service"
import { Service as PromiseService } from "../src/promise/service"
import { serviceFixture } from "./fixture/service-fixture"
import { accelerate, waitForExit } from "./fixture/service-timing"

// A start that runs a long migration holds the service's only thread, so it answers no probe. Measured (Dec 17): a
// CREATE INDEX of about 63 s on a 12.8 GB store under load; the restart's health wait gave up at its 120 s while the
// migration was still running, and the updater rolled the install back. Here the start timeout is 500 ms and the
// migration holds the thread for 2 s: the wait must follow the migration's heartbeat, not the timeout, and still fail
// on the timeout for a service that reports nothing, or stops reporting, as before.

const run = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect)
const ensure = accelerate((options?: Parameters<typeof Service.ensure>[0]) =>
  Service.ensure(options).pipe(Effect.provide(NodeFileSystem.layer)),
)
const ensurePromise = accelerate(PromiseService.ensure)
const START = 500
const MIGRATION = 2_000
const SPAWNED_START = 2_000

test("waits for a registered service through a migration longer than the start timeout, while it reports progress", async () => {
  await using fixture = await serviceFixture()
  const reported: string[] = []
  const started = Date.now()
  fixture.spawn("migrating", String(MIGRATION))
  await fixture.waitForFile()
  const endpoint = await run(
    ensure(
      { file: fixture.registration, version: "test", command: [], onMigrating: (name) => reported.push(name) },
      { promiseTimeout: START },
    ),
  )
  expect(endpoint.url).toStartWith("http://")
  expect(Date.now() - started).toBeGreaterThanOrEqual(MIGRATION)
  expect(reported).toEqual(["20990101000000_fixture_index"])
})

test("the Promise client waits through the migration too", async () => {
  await using fixture = await serviceFixture()
  fixture.spawn("migrating", String(MIGRATION))
  await fixture.waitForFile()
  const endpoint = await ensurePromise(
    { file: fixture.registration, version: "test", command: [] },
    { promiseTimeout: START },
  )
  expect(endpoint.url).toStartWith("http://")
})

test("a service this call started is not stopped while it migrates", async () => {
  await using fixture = await serviceFixture()
  const reported: string[] = []
  const endpoint = await run(
    ensure(
      {
        file: fixture.registration,
        version: "test",
        command: fixture.command("migrating", String(MIGRATION)),
        onMigrating: (name) => reported.push(name),
      },
      { promiseTimeout: START, spawnDelay: 10_000, maxSpawnDelay: 10_000 },
    ),
  )
  const info = (await Bun.file(fixture.registration).json()) as { pid: number }
  fixture.track(info.pid)
  expect(endpoint.url).toStartWith("http://")
  expect(reported).toEqual(["20990101000000_fixture_index"])
})

test("a service that holds its thread without reporting fails at the start timeout, as before", async () => {
  await using fixture = await serviceFixture()
  fixture.spawn("blocked", String(MIGRATION * 2))
  await fixture.waitForFile()
  const started = Date.now()
  const error = await run(
    ensure({ file: fixture.registration, version: "test", command: [] }, { promiseTimeout: START }),
  ).catch((error: unknown) => error)
  const waited = Date.now() - started
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toContain("did not answer within 1s")
  expect(waited).toBeGreaterThanOrEqual(START)
  expect(waited).toBeLessThan(MIGRATION)
})

test("a service whose migration stops reporting fails a start timeout after its last report", async () => {
  await using fixture = await serviceFixture()
  fixture.spawn("migrating-silent", String(MIGRATION * 2))
  await fixture.waitForFile()
  const started = Date.now()
  const error = await run(
    ensure({ file: fixture.registration, version: "test", command: [] }, { promiseTimeout: START }),
  ).catch((error: unknown) => error)
  const waited = Date.now() - started
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toContain("stopped reporting progress on migration 20990101000000_fixture_index")
  expect(waited).toBeGreaterThanOrEqual(START)
  expect(waited).toBeLessThan(MIGRATION)
})

// The start that spawned the service (`service start` after an install), not only one that found it running: its
// contender beats, then is stopped mid-migration (SIGSTOP holds the heartbeat thread too).
const stalledSpawnedStart = async (
  fixture: Awaited<ReturnType<typeof serviceFixture>>,
  client: "effect" | "promise" = "effect",
) => {
  const options = {
    file: fixture.registration,
    version: "test",
    command: fixture.command("migrating", String(MIGRATION * 10)),
  }
  // A start timeout a spawned process's own start fits in, even on a loaded machine; the usual (accelerated) spawn
  // delay, so a start that would recruit a second server does so well inside it.
  const timing = { promiseTimeout: SPAWNED_START }
  const pending = (client === "effect" ? run(ensure(options, timing)) : ensurePromise(options, timing)).catch(
    (error: unknown) => error,
  )
  // Registered and beating: the fixture writes its status first, then its registration, then holds its thread.
  await fixture.waitForFile(fixture.registration + ".migration")
  await fixture.waitForFile()
  const { pid } = (await Bun.file(fixture.registration + ".migration").json()) as { pid: number }
  process.kill(pid, "SIGSTOP")
  const stopped = Date.now()
  return { pid, stopped, error: await pending }
}

test("a start that spawned the service fails with the progress message once its migration stops reporting", async () => {
  await using fixture = await serviceFixture()
  const { pid, stopped, error } = await stalledSpawnedStart(fixture)
  try {
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain(
      "stopped reporting progress on migration 20990101000000_fixture_index for 2s",
    )
    // A start timeout after the last beat, give or take one.
    expect(Date.now() - stopped).toBeLessThan(2 * SPAWNED_START)
  } finally {
    process.kill(pid, "SIGKILL")
  }
})

test("after a stalled start, its leftover status file neither delays nor misleads the next start", async () => {
  await using fixture = await serviceFixture()
  const { pid } = await stalledSpawnedStart(fixture)
  // Dead: its file stays behind, trusted only for a live registered pid, so a new server starts without waiting on it.
  process.kill(pid, "SIGKILL")
  await waitForExit(pid)
  expect(await Bun.file(fixture.registration + ".migration").exists()).toBe(true)
  const reported: string[] = []
  const next = Date.now()
  const endpoint = await run(
    ensure(
      {
        file: fixture.registration,
        version: "test",
        command: fixture.command("graceful"),
        onMigrating: (name) => reported.push(name),
      },
      { promiseTimeout: SPAWNED_START },
    ),
  )
  fixture.track(((await Bun.file(fixture.registration).json()) as { pid: number }).pid)
  expect(endpoint.url).toStartWith("http://")
  expect(reported).toEqual([])
  expect(Date.now() - next).toBeLessThan(SPAWNED_START)
})

/** Every live fixture server of this registration, as the process table lists them. */
const servers = async (fixture: Awaited<ReturnType<typeof serviceFixture>>) =>
  (await Bun.$`pgrep -f ${fixture.registration}`.nothrow().quiet().text())
    .split("\n")
    .filter(Boolean)
    .map(Number)
    .sort((a, b) => a - b)

const end = (pids: ReadonlyArray<number>) =>
  pids.forEach((pid) => {
    try {
      process.kill(pid, "SIGCONT")
      process.kill(pid, "SIGKILL")
    } catch {}
  })

for (const client of ["effect", "promise"] as const)
  test(`a start whose service stalls in its migration leaves only that service running, and starts one once it is gone (${client})`, async () => {
    await using fixture = await serviceFixture()
    const { pid, error } = await stalledSpawnedStart(fixture, client)
    try {
      expect((error as Error).message).toContain("stopped reporting progress on migration 20990101000000_fixture_index")
      // Exactly the process it found: no second server started while the registered one was alive.
      expect(await servers(fixture)).toEqual([pid])
      process.kill(pid, "SIGKILL")
      await waitForExit(pid)
      const next = Date.now()
      const options = { file: fixture.registration, version: "test", command: fixture.command("graceful") }
      const timing = { promiseTimeout: SPAWNED_START }
      const endpoint = await (client === "effect" ? run(ensure(options, timing)) : ensurePromise(options, timing))
      expect(endpoint.url).toStartWith("http://")
      expect(Date.now() - next).toBeLessThan(SPAWNED_START)
      const info = (await Bun.file(fixture.registration).json()) as { pid: number }
      fixture.track(info.pid)
      expect(await servers(fixture)).toEqual([info.pid])
    } finally {
      // Whatever is left, including a second server a failing start would leave.
      end([...(await servers(fixture)), pid])
    }
  })

// Pid reuse after a crash: the registration names a live process that is not a server, at an address nothing listens
// on. The rule the registration already has holds: a registration whose address refuses is not a live server, so a
// start replaces it after its spawn delay instead of waiting on the process.
test("a registration naming a live process that is not a server is replaced", async () => {
  await using fixture = await serviceFixture()
  const closed = Bun.serve({ port: 0, fetch: () => new Response() })
  const url = closed.url.toString()
  await closed.stop(true)
  await Bun.write(fixture.registration, JSON.stringify({ id: "reused", version: "test", url, pid: process.pid }))
  const endpoint = await run(
    ensure(
      { file: fixture.registration, version: "test", command: fixture.command("graceful") },
      { promiseTimeout: SPAWNED_START },
    ),
  )
  const info = (await Bun.file(fixture.registration).json()) as { pid: number }
  fixture.track(info.pid)
  expect(endpoint.url).toStartWith("http://")
  expect(info.pid).not.toBe(process.pid)
})

test("a service that dies in its migration fails at once with its exit", async () => {
  await using fixture = await serviceFixture()
  const started = Date.now()
  const error = await run(
    ensure(
      { file: fixture.registration, version: "test", command: fixture.command("migrating-crash") },
      { promiseTimeout: 5_000, spawnDelay: 10_000, maxSpawnDelay: 10_000 },
    ),
  ).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toContain("Server process exited with code 3")
  expect(Date.now() - started).toBeLessThan(5_000)
})
