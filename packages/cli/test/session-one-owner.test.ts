import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { isolatedEnv } from "./fixture/environment"

// The law of one owner (packages/core/test/session-one-owner/OneOwner.tla), on real processes: a service from source,
// `opencode run -s` beside it on the same store, and a scripted model that holds a turn until the test lets it go.
//
// A stopped process (SIGSTOP) is the stalled owner: alive, and answering nothing. A killed one is the owner that is gone.

const entry = path.join(import.meta.dir, "../src/index.ts")
const serviceTest = process.platform === "win32" ? test.skip : test

type Message = { readonly role: string; readonly content?: unknown }
const text = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part: { text?: string }) => part?.text ?? "").join("")
      : ""

serviceTest(
  "`opencode run -s` beside a live service that does not answer drains nothing of its session, and names the owner",
  async () => {
    await using model = heldModel()
    await using home = await serviceHome(model.port)
    const service = await boot(home)
    const session = await open(service, home)
    await prompt(service, home, session, "hold the first turn")
    await until(async () => (model.asked.length === 1 ? true : undefined))

    signal(service.pid, "SIGSTOP")
    const run = start(home, "run", "-s", session, "the second prompt")
    // Whatever the run does about it (it may refuse, wait or attach), it has said something, ended, or drained by now.
    await until(
      async () =>
        run.said().includes(String(service.pid)) || run.ended() || model.asked.length > 1 ? true : undefined,
      60_000,
    )
    // The service is stopped, so any request since then came from the run's own server.
    expect(model.asked.slice(1).map((asked) => asked.at(-1))).toEqual([])
    expect(run.said()).toContain(session)
    expect(run.said()).toMatch(new RegExp(`\\b${service.pid}\\b`))

    // The owner wakes and ends the turn it was in, once.
    signal(service.pid, "SIGCONT")
    model.release()
    await until(async () => ((await replies(service, home, session)).includes("answer 1") ? true : undefined))
    expect(model.asked.filter((asked) => asked.at(-1) === "hold the first turn")).toHaveLength(1)
  },
  120_000,
)

serviceTest(
  "a session whose service was killed is taken once: by the run, and not again by the next service",
  async () => {
    await using model = heldModel()
    await using home = await serviceHome(model.port)
    const service = await boot(home)
    const session = await open(service, home)
    const other = await open(service, home)
    await prompt(service, home, session, "hold the first turn")
    await prompt(service, home, other, "hold the other turn")
    await until(async () => (model.asked.length === 2 ? true : undefined))
    signal(service.pid, "SIGKILL")
    await until(async () => (alive(service.pid) ? undefined : true))

    const mine = () => model.asked.slice(2).filter((asked) => asked.includes("hold the first turn"))
    start(home, "run", "-s", session, "hold the second turn")
    await until(async () => (mine().length > 0 ? true : undefined), 60_000)

    // The next service finds two open turns: the other session's, whose owner is gone, and the run's, whose owner lives.
    await boot(home)
    await until(
      async () => (model.asked.slice(2).some((asked) => asked.includes("hold the other turn")) ? true : undefined),
      60_000,
    )
    await Bun.sleep(QUIET)
    expect(mine()).toHaveLength(1)
  },
  120_000,
)

/** How long the run's session is watched once the next service has gone on with the other one. */
const QUIET = 1_000

type Home = Awaited<ReturnType<typeof serviceHome>>
type Registration = { readonly url: string; readonly password?: string; readonly pid: number }

/** A model that answers a turn whose last message says "hold" once released; `asked` holds each request's messages. */
function heldModel() {
  const asked: string[][] = []
  const gate = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      if (!request.url.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
      const messages = ((await request.json()) as { messages?: Message[] }).messages ?? []
      const count = asked.push(
        messages
          .filter((message) => message.role !== "system" && message.role !== "developer")
          .map((message) => text(message.content)),
      )
      if (asked[count - 1]!.at(-1)?.includes("hold")) await gate.promise
      return say(`answer ${count}`)
    },
  })
  return {
    port: server.port!,
    asked,
    release: () => gate.resolve(),
    async [Symbol.asyncDispose]() {
      gate.resolve()
      await server.stop(true)
    },
  }
}

async function serviceHome(modelPort: number) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "opencode-one-owner-")))
  const work = path.join(root, "work")
  await fs.mkdir(work, { recursive: true })
  await fs.mkdir(path.join(root, "config"), { recursive: true })
  await fs.writeFile(path.join(root, "config", "service-local.json"), JSON.stringify({ port: await availablePort() }))
  // Processes spawned through this home's entry carry its path, so cleanup finds only this home's.
  const homeEntry = path.join(root, "opencode.ts")
  await fs.writeFile(homeEntry, `import ${JSON.stringify(entry)}\n`)
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(isolatedEnv(root)).filter((pair): pair is [string, string] => pair[1] !== undefined),
  )
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    model: "sim/sim-model",
    providers: {
      sim: {
        name: "Sim",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${modelPort}/v1`, apiKey: "k" },
        models: {
          "sim-model": {
            name: "Sim",
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: 128000, output: 16000 },
          },
        },
      },
    },
  })
  return {
    root,
    work,
    entry: homeEntry,
    env,
    registration: path.join(root, "state", "opencode", "service-local.json"),
    async [Symbol.asyncDispose]() {
      for (const pid of await processes(homeEntry)) signal(pid, "SIGKILL")
      await until(async () => ((await processes(homeEntry)).length === 0 ? true : undefined))
      await fs.rm(root, { recursive: true, force: true })
    },
  }
}

const chunk = (delta: object, finish: string | null) =>
  `data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 0, model: "sim", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
const usage = `data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 0, model: "sim", choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`
const stream = (lines: string[]) =>
  new Response(lines.join(""), {
    headers: { "content-type": "text/event-stream" },
  })
const say = (value: string) =>
  stream([
    chunk({ role: "assistant", content: "" }, null),
    chunk({ content: value }, null),
    chunk({}, "stop"),
    usage,
    "data: [DONE]\n\n",
  ])
/** Starts the CLI and keeps what it says on either stream. */
function start(home: Home, ...args: string[]) {
  const child = Bun.spawn([process.execPath, home.entry, ...args], {
    env: home.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  let said = ""
  const keep = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    for await (const part of stream) said += decoder.decode(part, { stream: true })
  }
  const done = Promise.all([child.exited, keep(child.stdout), keep(child.stderr)]).then(([code]) => code)
  let code: number | undefined
  void done.then((value) => (code = value))
  return { done, said: () => said, ended: () => code !== undefined }
}

async function boot(home: Home) {
  const command = start(home, "service", "start")
  if ((await command.done) !== 0) throw new Error(`the service did not start: ${command.said()}`)
  return until(() => registered(home), 60_000)
}

const authorization = (registration: Registration) =>
  registration.password === undefined ? undefined : `Basic ${btoa(`opencode:${registration.password}`)}`

async function registered(home: Home) {
  const registration = (await Bun.file(home.registration)
    .json()
    .catch(() => undefined)) as Registration | undefined
  if (!registration) return undefined
  const auth = authorization(registration)
  const response = await fetch(new URL("/api/info", registration.url), {
    headers: auth ? { authorization: auth } : {},
    signal: AbortSignal.timeout(1_000),
  }).catch(() => undefined)
  return response?.ok ? registration : undefined
}

async function open(registration: Registration, home: Home) {
  const session = (await api(registration, home, "POST", "/api/session", {
    // Named, so the model is asked for no title.
    title: "owner",
    location: { directory: home.work },
  })) as { data: { id: string } }
  return session.data.id
}

const prompt = (registration: Registration, home: Home, session: string, value: string) =>
  api(registration, home, "POST", `/api/session/${session}/prompt`, { text: value })

/** What the assistant said in the session, oldest first. */
async function replies(registration: Registration, home: Home, session: string) {
  const listed = (await api(registration, home, "GET", `/api/session/${session}/message?type=assistant&limit=20`)) as {
    data: ReadonlyArray<{ readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }> }>
  }
  return listed.data.flatMap((message) => message.content.flatMap((part) => part.text ?? []))
}

async function api(registration: Registration, home: Home, method: string, route: string, body?: object) {
  const auth = authorization(registration)
  const response = await fetch(new URL(route, registration.url), {
    method,
    headers: {
      ...(auth ? { authorization: auth } : {}),
      "content-type": "application/json",
      "x-opencode-directory": encodeURIComponent(home.work),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const value = await response.text()
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${value}`)
  return value ? JSON.parse(value) : undefined
}

async function until<A>(read: () => Promise<A | undefined>, timeout = 30_000) {
  const deadline = Date.now() + timeout
  while (true) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition")
    await Bun.sleep(100)
  }
}

function alive(pid: number) {
  return signal(pid, 0)
}

async function processes(pattern: string) {
  const output = await Bun.$`pgrep -f ${pattern}`.nothrow().quiet().text()
  return output.split("\n").filter(Boolean).map(Number)
}

function signal(pid: number, value: NodeJS.Signals | 0) {
  try {
    process.kill(pid, value)
    return true
  } catch {
    return false
  }
}

async function availablePort() {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  })
  const port = server.port
  await server.stop(true)
  if (port === undefined) throw new Error("Server did not bind a port")
  return port
}
