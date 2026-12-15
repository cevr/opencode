#!/usr/bin/env bun
// Law: a CPU profile of the release build names its frames. Builds the CLI at a git revision the way the
// install does (`script/build.ts --single --skip-install --skip-web-ui`, channel latest) in a scratch copy,
// serves it from a scratch home on a free port, takes the profile the binary writes on SIGPROF
// (src/cpu-profile.ts, the in-process inspector the stall watchdog also uses) while a request loop runs,
// and checks that at least 90% of the sampled non-runtime frames name a source file:line and function.
// usage: bun script/profile-names.ts <rev> [--keep]
import { $ } from "bun"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import os from "node:os"
import path from "node:path"

const rev = process.argv[2]
if (!rev || rev.startsWith("-")) throw new Error("usage: bun script/profile-names.ts <rev> [--keep]")
const keep = process.argv.includes("--keep")
const repo = (await $`git rev-parse --show-toplevel`.cwd(import.meta.dir).text()).trim()
const commit = (await $`git rev-parse ${rev}^{commit}`.cwd(repo).text()).trim()
const scratch = mkdtempSync(path.join(os.tmpdir(), "profile-names-"))
const src = path.join(scratch, "src")
const home = path.join(scratch, "home")

try {
  console.log(`profile-names: ${commit.slice(0, 10)} in ${scratch}`)
  await $`mkdir -p ${src} ${home}`
  await $`git archive ${commit} | tar -x -C ${src}`.cwd(repo)
  await $`bun install --frozen-lockfile --ignore-scripts`.cwd(src).quiet()
  const cli = path.join(src, "packages/cli")
  const version = (await Bun.file(path.join(cli, "package.json")).json()).version
  await $`bun run script/build.ts --single --skip-install --skip-web-ui`
    .cwd(cli)
    .env({ ...process.env, OPENCODE_CHANNEL: "latest", OPENCODE_VERSION: `${version}-prime.${commit.slice(0, 8)}.00000000.tree` })
    .quiet()
  const binary = path.join(cli, "dist", `cli-${process.platform}-${process.arch}`, "bin", "opencode")
  const profile = await capture(binary)
  const { total, resolved, server, misses } = score(JSON.parse(readFileSync(profile, "utf8")), cli)
  const share = total ? resolved / total : 0
  console.log(`profile-names: ${resolved}/${total} sampled non-runtime frames resolve (${(share * 100).toFixed(1)}%); server frames: ${server}`)
  for (const [frame, count] of [...misses].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`  unresolved ${count}  ${frame}`)
  process.exitCode = share >= 0.9 && server > 0 ? 0 : 1
} finally {
  if (keep) console.log(`profile-names: kept ${scratch}`)
  else rmSync(scratch, { recursive: true, force: true })
}

async function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const address = server.address()
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))))
    })
  })
}

async function capture(binary: string) {
  const port = await freePort()
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local/share"),
    XDG_STATE_HOME: path.join(home, ".local/state"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_SERVER_PASSWORD: "profile-names",
  }
  const child = spawn(binary, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { env, cwd: home, stdio: "ignore" })
  const exited = new Promise((resolve) => child.once("exit", resolve))
  try {
    const url = `http://127.0.0.1:${port}/api/config`
    const headers = { authorization: "Basic " + btoa("opencode:profile-names") }
    const get = async () => (await fetch(url, { headers })).ok
    for (let i = 0; !(await get().catch(() => false)); i++) {
      if (i > 600) throw new Error("the server did not answer in 60 s")
      await Bun.sleep(100)
    }
    child.kill("SIGPROF")
    const started = performance.now()
    while (performance.now() - started < 11_000) await get()
    const log = path.join(env.XDG_DATA_HOME, "opencode", "log")
    for (let i = 0; i < 100; i++) {
      const found = existsSync(log) ? readdirSync(log).find((name) => name.endsWith(".cpuprofile")) : undefined
      if (found) return path.join(log, found)
      await Bun.sleep(100)
    }
    throw new Error(`no .cpuprofile in ${log}`)
  } finally {
    child.kill("SIGTERM")
    await exited
  }
}

interface Frame {
  readonly functionName: string
  readonly url: string
  readonly lineNumber: number
  readonly columnNumber: number
}
interface Node {
  readonly id: number
  readonly callFrame: Frame
  readonly children?: ReadonlyArray<number>
}

/** Runtime frames (the engine's own, with no script) are left out; every other frame on a sampled stack counts. */
function score(profile: { nodes: ReadonlyArray<Node>; samples: ReadonlyArray<number> }, cli: string) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]))
  const parent = new Map<number, number>()
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id)
  const sources = new Map<string, ReadonlyArray<string> | undefined>()
  const lines = (url: string) => {
    if (!sources.has(url)) {
      const file = path.resolve(cli, url)
      sources.set(url, !url.startsWith("/$bunfs/") && existsSync(file) ? readFileSync(file, "utf8").split("\n") : undefined)
    }
    return sources.get(url)
  }
  const verdict = new Map<number, boolean>()
  const resolves = (frame: Frame) => {
    const text = lines(frame.url)?.[frame.lineNumber]
    if (text === undefined) return false
    if (frame.functionName === "") return /^(?:async\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/.test(text.slice(frame.columnNumber))
    const at = (from: number) => text.indexOf(frame.functionName, from)
    for (let i = at(0); i >= 0; i = at(i + 1)) {
      const before = text[i - 1] ?? "", after = text[i + frame.functionName.length] ?? ""
      if (!/[\w$]/.test(before) && !/[\w$]/.test(after)) return true
    }
    return false
  }
  let total = 0, resolved = 0, server = 0
  const misses = new Map<string, number>()
  for (const sample of profile.samples) {
    for (let id: number | undefined = sample; id !== undefined; id = parent.get(id)) {
      const frame = nodes.get(id)?.callFrame
      if (!frame || frame.url === "" || /^(?:builtin|node|bun):/.test(frame.url)) continue
      total++
      if (frame.url.includes("server/src/")) server++
      if (!verdict.has(id)) verdict.set(id, resolves(frame))
      if (verdict.get(id)) resolved++
      else {
        const key = `${frame.functionName || "(anonymous)"} ${frame.url}:${frame.lineNumber}:${frame.columnNumber}`
        misses.set(key, (misses.get(key) ?? 0) + 1)
      }
    }
  }
  return { total, resolved, server, misses }
}
