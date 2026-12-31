import fs from "fs"
import os from "os"
import path from "path"
import { afterAll, mock } from "bun:test"

/**
 * Points opencode's global roots (Global.home and the XDG data, config, cache and state roots) at a
 * scratch directory, so no test reads or writes the developer's real ones: a fresh database file
 * would otherwise import their auth.json, and config would load from their ~/.config/opencode.
 * Call it from a test preload, before any module computes its paths (`@opencode/util/global` reads
 * them once, at import).
 *
 * HOME and os.homedir() name the scratch home too, so code that reads the home directory itself (`~`
 * expansion, protected paths, editor lock files) sees no real file either. A runner that sets all of
 * this before it starts Bun (packages/core's script/test.ts) also sets OPENCODE_TEST_HOME, and then
 * this does nothing.
 */
export function useScratchHome() {
  hideInstalledBrowse()
  if (process.env.OPENCODE_TEST_HOME) return
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "opencode-test-home-")))
  // Bun runs no exit handlers after a test run; a preload's afterAll runs once all of its tests end. A preload
  // outside the test runner (`bun --preload ./test/preload.ts -e …`) has no afterAll: there the exit handler does.
  const remove = () => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 })
  try {
    afterAll(remove)
  } catch {
    process.once("exit", () => {
      try {
        remove()
      } catch {}
    })
  }
  // Temporary files go under the scratch home as well, as packages/core's script/test.ts sets them.
  const temporary = path.join(home, "tmp")
  fs.mkdirSync(temporary)
  if (process.platform === "win32") Object.assign(process.env, { TMP: temporary, TEMP: temporary })
  Object.assign(process.env, {
    TMPDIR: temporary,
    OPENCODE_TEST_HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    OPENCODE_CONFIG_DIR: path.join(home, ".config", "opencode"),
  })
  delete process.env.OPENCODE_CONFIG
  delete process.env.OPENCODE_CONFIG_CONTENT
  useScratchHomeDirectory(home)
  spawnWithCurrentEnvironment()
}

/**
 * The server adds the `browse` command it finds as an MCP server (packages/core/src/plugin/browse.ts), so a developer
 * who has it would get its tools and skill in every test's session, and a real `browse mcp` process. Its installer puts
 * it in `~/.local/bin`, so that directory leaves the PATH, by its ending: a runner may already have replaced HOME.
 */
function hideInstalledBrowse() {
  const installed = path.join(path.sep, ".local", "bin")
  process.env.PATH = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((entry) => !path.resolve(entry).endsWith(installed))
    .join(path.delimiter)
  delete process.env.OPENCODE_BROWSER_HOME
  delete process.env.XDG_BIN_HOME
}

/**
 * Bun's os.homedir() keeps the HOME the process started with, so setting HOME alone would split in-process
 * paths from children's. Replace the module's homedir as well; children get HOME from process.env.
 */
function useScratchHomeDirectory(home: string) {
  process.env.HOME = home
  if (process.platform === "win32") process.env.USERPROFILE = home
  const homedir = () => home
  for (const id of ["os", "node:os"]) mock.module(id, () => ({ ...os, homedir, default: { ...os, homedir } }))
}

/**
 * Bun.spawn and Bun.spawnSync called without `env` pass the environment the process started with, not
 * process.env (measured on Bun 1.4.4; node:child_process and Bun.$ pass process.env), so their children would
 * still resolve the developer's real roots: cli tests wrote the real opencode-local.log that way. Default
 * their `env` to the current process.env, as Bun documents.
 */
function spawnWithCurrentEnvironment() {
  type Options = { env?: Record<string, string | undefined> }
  const withEnvironment = (options: unknown) => {
    const given = (options ?? {}) as Options
    return given.env ? given : { ...given, env: process.env }
  }
  type Spawn = (...args: unknown[]) => unknown
  const wrap = (original: Spawn): Spawn =>
    function (this: unknown, ...args) {
      const [first, second, ...rest] = args
      const call = Array.isArray(first)
        ? [first, withEnvironment(second), ...rest]
        : [withEnvironment(first), ...args.slice(1)]
      return original.apply(this, call)
    }
  Bun.spawn = wrap(Bun.spawn as Spawn) as typeof Bun.spawn
  Bun.spawnSync = wrap(Bun.spawnSync as Spawn) as typeof Bun.spawnSync
}

/**
 * The global roots, out of `Global.Path` and the test file's `os.homedir()` (pass them in: importing Global or
 * os here would read them before useScratchHome runs), plus a spawned child's home and data root, that lie
 * outside the scratch home. Empty when the package's preload ran useScratchHome; every root when it did not, so
 * each package's guard test turns red if its preload loses the call.
 */
export function rootsOutsideScratchHome(
  paths: Record<"data" | "config" | "cache" | "state" | "log", string>,
  homedir: string,
) {
  const home = process.env.OPENCODE_TEST_HOME
  const child = Bun.spawnSync([
    process.execPath,
    "-p",
    `[require("os").homedir(), process.env.XDG_DATA_HOME ?? ""].join("\\n")`,
  ])
  const [childHome = "", childData = ""] = child.stdout.toString().trim().split("\n")
  const roots = {
    data: paths.data,
    config: paths.config,
    cache: paths.cache,
    state: paths.state,
    log: paths.log,
    configDirectory: process.env.OPENCODE_CONFIG_DIR ?? paths.config,
    homedir,
    childHome,
    childData,
  }
  const inside = (root: string) => {
    if (!home || !root) return false
    const relative = path.relative(home, root)
    return !relative.startsWith("..") && !path.isAbsolute(relative)
  }
  return Object.entries(roots)
    .filter(([, root]) => !inside(root))
    .map(([name]) => name)
}
