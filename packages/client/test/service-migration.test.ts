import { NodeFileSystem } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Service } from "../src/effect/service"
import { Service as PromiseService } from "../src/promise/service"
import { serviceFixture } from "./fixture/service-fixture"
import { accelerate } from "./fixture/service-timing"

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
