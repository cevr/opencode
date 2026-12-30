import { describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseOwner } from "@opencode/core/database/owner"
import { Effect, Exit, Scope } from "effect"

const store = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "opencode-owner-"))
  const file = path.join(directory, "store.db")
  await writeFile(file, "")
  return { directory, file, [Symbol.asyncDispose]: () => rm(directory, { recursive: true, force: true }) }
}

const open = async (file: string) => {
  const scope = Effect.runSync(Scope.make())
  const owner = await Effect.runPromise(DatabaseOwner.make(file).pipe(Scope.provide(scope)))
  return { ...owner, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) }
}

async function another(file: string) {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixture/database-owner-process.ts"), file], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  })
  const { value } = await child.stdout.getReader().read()
  return {
    id: new TextDecoder().decode(value).trim(),
    child,
    async [Symbol.asyncDispose]() {
      child.kill("SIGKILL")
      await child.exited
    },
  }
}

describe("DatabaseOwner", () => {
  test("another process is alive while it is stopped, and gone once it is killed", async () => {
    await using at = await store()
    const mine = await open(at.file)
    await using other = await another(at.file)

    expect(DatabaseOwner.pid(other.id)).toBe(other.child.pid)
    expect(mine.gone(other.id)).toBe(false)
    other.child.kill("SIGSTOP")
    expect(mine.gone(other.id)).toBe(false)
    other.child.kill("SIGKILL")
    await other.child.exited
    expect(mine.gone(other.id)).toBe(true)
    expect(mine.gone(mine.id)).toBe(false)
    await mine.close()
  })

  test("a process that exits is gone, and leaves no file", async () => {
    await using at = await store()
    const mine = await open(at.file)
    await using other = await another(at.file)
    other.child.stdin.write("exit\n")
    await other.child.stdin.flush()
    expect(await other.child.exited).toBe(0)
    expect(mine.gone(other.id)).toBe(true)
    expect(await readdir(at.file + ".owners")).toEqual([mine.id])
    await mine.close()
  })

  test("two instances in one process see each other, by any spelling of the path", async () => {
    await using at = await store()
    await symlink(at.file, path.join(at.directory, "link.db"))
    const one = await open(at.file)
    const two = await open(path.join(at.directory, "link.db"))
    expect([one.gone(two.id), two.gone(one.id)]).toEqual([false, false])
    await two.close()
    expect(one.gone(two.id)).toBe(true)
    await one.close()
  })

  test("a new instance clears the files of dead processes and no live one's", async () => {
    await using at = await store()
    const one = await open(at.file)
    await using other = await another(at.file)
    other.child.kill("SIGKILL")
    await other.child.exited
    expect((await readdir(at.file + ".owners")).sort()).toEqual([one.id, other.id].sort())
    const two = await open(at.file)
    expect((await readdir(at.file + ".owners")).sort()).toEqual([one.id, two.id].sort())
    expect(two.gone(one.id)).toBe(false)
    await one.close()
    await two.close()
  })
})
