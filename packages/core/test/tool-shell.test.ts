import fs from "fs/promises"
import { realpathSync, watch } from "node:fs"
import os from "os"
import path from "path"
import { describe, expect, test } from "bun:test"
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Queue,
  Schedule,
  Schema,
  Scope,
  Stream,
  Tracer,
} from "effect"
import { TestClock } from "effect/testing"
import { ToolFailure } from "@opencode/ai/effect"
import { CodeMode, Tool } from "@opencode/codemode"
import { Money } from "@opencode/schema/money"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { filesystem } from "@opencode/util/effect/app-node-platform"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { CodeModeAgents } from "@opencode/core/codemode/agents"
import { CodeModeCatalog } from "@opencode/core/codemode/catalog"
import { CodeModeJob } from "@opencode/core/codemode/job"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Location } from "@opencode/core/location"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Agent } from "@opencode/core/agent"
import { Automation } from "@opencode/schema/automation"
import { Job } from "@opencode/core/job"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStore } from "@opencode/core/session/store"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { Shell } from "@opencode/core/shell"
import { ShellSelect } from "@opencode/core/shell/select"
import { ShellResult } from "@opencode/core/shell/result"
import { ID, type Info as ShellInfo } from "@opencode/schema/shell"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { ToolOutput } from "@opencode/core/tool-output"
import { definition } from "@opencode/core/tool/runtime"
import { CallID, Service, durable as durableExecute, durablePhases, node } from "@opencode/core/tool"
import type { Context, Info, Interface, Metadata } from "@opencode/core/tool"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { SessionStep } from "@opencode/core/session/runner/step"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import { fakeDaemon } from "./fixture/persistent-pty-daemon"
import { tmpdir, tmpdirScoped, withTempDir } from "./fixture/tmpdir"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { Expected } from "./lib/session-message"
import { toolIdentity, executeTool, noToolCalls, registerToolPlugin, toolDefinitions } from "./lib/tool"

const sessionID = Session.ID.make("ses_shell_tool_test")
const sessionModel = Model.Ref.make({ id: Model.ID.make("test"), providerID: Provider.ID.make("test") })
const assertions: Permission.AssertInput[] = []
let denyAction: string | undefined
let afterPermission = (_input: Permission.AssertInput): Effect.Effect<void> => Effect.void

const permission = permissionLayer({
  assert: (input) =>
    Effect.sync(() => assertions.push(input)).pipe(
      Effect.andThen(Effect.suspend(() => afterPermission(input))),
      Effect.andThen(
        input.action === denyAction
          ? Effect.fail(
              new Permission.BlockedError({
                rules: [],
                permission: input.action,
                resources: input.resources,
              }),
            )
          : Effect.void,
      ),
    ),
})

const reset = () => {
  assertions.length = 0
  denyAction = undefined
  afterPermission = () => Effect.void
}

const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.effect(
    SessionExecution.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const complete = Effect.fn("ShellTest.complete")(function* (id: Session.ID) {
        const session = yield* store.get(id)
        if (!session) return
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID: id,
          assistantMessageID,
          agent: session.agent ?? Agent.ID.make("code"),
          model: sessionModel,
          started: 0,
        })
        yield* bus.publish(SessionEvent.Text.Started, {
          sessionID: id,
          assistantMessageID,
          ordinal: 0,
        })
        yield* bus.publish(SessionEvent.Text.Ended, {
          sessionID: id,
          assistantMessageID,
          ordinal: 0,
          text: "ok",
        })
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID: id,
          assistantMessageID,
          finish: "stop",
          cost: Money.USD.zero,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        })
      })
      return SessionExecution.Service.of({
        active: Effect.succeed(new Set()),
        isActive: () => Effect.succeed(false),
        resume: complete,
        wake: () => Effect.void,
        interrupt: () => Effect.succeed(false),
        awaitIdle: (id) => complete(id).pipe(Effect.exit, Effect.asVoid),
        stop: () => Effect.succeed(false),
        stopped: () => Effect.succeed(false),
        recover: () => Effect.void,
      })
    }),
  ),
  deps: [Bus.node, SessionStore.node],
})

const shellPluginSupervisor = makeLocationNode({
  name: "test/shell-plugins",
  layer: Layer.effectDiscard(registerToolPlugin(ShellTool.Plugin)),
  deps: [
    Agent.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Permission.node,
    Session.node,
    Job.node,
    Location.node,
    Shell.node,
    RipgrepBinary.node,
    Shell.daemonNode,
    ShellSelect.node,
    Bus.node,
    node,
  ],
})

const nodes = LayerNode.group([
  PersistentPty.node,
  Shell.daemonNode,
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  filesystem,
  FSUtil.node,
  Global.node,
])
// Stands in for the rg the search tools resolve, so no command downloads one.
const ripgrepDirectory = path.join(os.tmpdir(), "opencode-shell-test-ripgrep")
const ripgrep = RipgrepBinary.node.replace(
  Layer.succeed(
    RipgrepBinary.Service,
    RipgrepBinary.Service.of({
      filepath: Effect.succeed(path.join(ripgrepDirectory, "rg")),
      installed: Effect.succeed(path.join(ripgrepDirectory, "rg")),
    }),
  ),
)
const daemonReplacements = [
  SessionExecution.node.replace(executionNode),
  ripgrep,
  Permission.node.replace(permission),
  Global.node.replace(tempGlobalLayer),
  offlineModels,
] satisfies LayerNode.Replacements
// Most suites spawn commands from the server, so CI starts no daemon for them; `parity` runs a subset on both.
const replacements = [
  ...daemonReplacements,
  PersistentPty.node.replace(disabledPersistentPtyLayer),
] satisfies LayerNode.Replacements
const noFlagOverrides = Layer.succeed(Flag.Overrides, undefined)
const productionIt = testEffect(AppNodeBuilder.build(nodes, replacements).pipe(Layer.provide(noFlagOverrides)))
const shellLayer = AppNodeBuilder.build(nodes, [...replacements, PluginSupervisor.node.replace(shellPluginSupervisor)])
const it = testEffect(shellLayer.pipe(Layer.provideMerge(noFlagOverrides)))
const codeModeIt = testEffect(shellLayer.pipe(Layer.provide(Layer.succeed(Flag.Overrides, "full_codemode"))))
// On the real process daemon (when its binary is compatible; otherwise this falls back to spawning).
const daemonIt = testEffect(
  AppNodeBuilder.build(nodes, [...daemonReplacements, PluginSupervisor.node.replace(shellPluginSupervisor)]).pipe(
    Layer.provide(noFlagOverrides),
  ),
)
const parity = {
  live: (name: string, body: Parameters<typeof it.live>[1], options?: Parameters<typeof it.live>[2]) => {
    it.live(`${name} (spawned)`, body, options)
    daemonIt.live(`${name} (daemon)`, body, options)
  },
}
// On an in-process fake daemon, so daemon-only behavior is covered without the real binary.
let fake: Effect.Success<ReturnType<typeof fakeDaemon>> | undefined
const fakeDaemonLayer = AppNodeBuilder.build(nodes, [
  ...daemonReplacements,
  PluginSupervisor.node.replace(shellPluginSupervisor),
  PersistentPty.node.replace(
    makeGlobalNode({
      service: PersistentPty.Service,
      layer: Layer.unwrap(
        fakeDaemon().pipe(
          Effect.map((daemon) => {
            fake = daemon
            return PersistentPty.layerWith(daemon.options)
          }),
        ),
      ),
      deps: [Bus.node, Global.node],
    }),
  ),
])
const fakeDaemonIt = testEffect(fakeDaemonLayer.pipe(Layer.provide(noFlagOverrides)))
const permissionIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([nodes, PermissionSaved.node]), [
    SessionExecution.node.replace(executionNode),
    Global.node.replace(tempGlobalLayer),
    PluginSupervisor.node.replace(shellPluginSupervisor),
    PersistentPty.node.replace(disabledPersistentPtyLayer),
    ripgrep,
    offlineModels,
  ]).pipe(Layer.provide(noFlagOverrides)),
)

const call = (input: typeof ShellTool.Input.Type, id = "call-shell") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "shell", input },
})

const textOf = (result: { content?: ReadonlyArray<{ type: string; text?: string }> }) =>
  (result.content ?? []).flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n")

// A command call's content: its handle's header line (`sh_… · exited 0 · 0.1 s`), then its output.
const handleContent = (output: string, state = "exited 0") => [
  { type: "text" as const, text: expect.stringMatching(new RegExp(`^sh_\\w+ · ${state} · \\d`)) },
  { type: "text" as const, text: output },
]

const isWindows = process.platform === "win32"

const cwdCommand = isWindows ? "(Get-Location).Path; Start-Sleep -Milliseconds 100" : "pwd"
const helloCommand = isWindows ? "[Console]::Out.Write('hello'); Start-Sleep -Milliseconds 100" : "printf hello"
const stderrCommand = isWindows
  ? "[Console]::Error.Write('stderr only'); Start-Sleep -Milliseconds 100"
  : "printf 'stderr only' >&2"
const mixedOutputCommand = isWindows
  ? "[Console]::Out.Write('stdout'); Start-Sleep -Milliseconds 50; [Console]::Error.Write('stderr'); Start-Sleep -Milliseconds 100"
  : "printf stdout; sleep 0.05; printf stderr >&2"
const idleCommand = isWindows ? "Start-Sleep -Seconds 60" : "sleep 60"
// Another machine: its command starts there and no next server takes it over, even while the daemon hands off.
const remoteEnvironment = () => {
  const memory = Environment.makeMemoryDriver()
  const spawnToFile: NonNullable<Environment.Driver["spawnToFile"]> = () =>
    Effect.gen(function* () {
      const exit = yield* Deferred.make<Environment.SpawnedFileExit>()
      return {
        pid: 1,
        exit: Deferred.await(exit),
        kill: (options) =>
          Deferred.succeed(exit, { code: null, signal: options?.killSignal ?? "SIGTERM" }).pipe(Effect.asVoid),
      }
    })
  return Environment.make(
    Environment.ID.make("remote-handoff"),
    { ...memory, spawnToFile },
    {
      local: false,
      path: path.posix,
      shell: "sh",
    },
  )
}
const startingCommand = isWindows
  ? "[Console]::Out.Write('server starting'); Start-Sleep -Seconds 60"
  : "printf 'server starting'; sleep 60"
// A timeout reports SIGTERM as 128 + 15, with its name.
const timedOutExit = isWindows ? ".+" : "143 \\(SIGTERM\\)"
const bodyExitCommand = isWindows
  ? "[Console]::Out.Write('body'); Start-Sleep -Milliseconds 100; exit 7"
  : "printf body && exit 7"
const overflowCommand = (bytes: number) =>
  isWindows
    ? `[Console]::Out.Write('output-start' + ('x' * ${bytes}) + 'output-end'); Start-Sleep -Milliseconds 100`
    : `printf output-start; head -c ${bytes} /dev/zero | tr '\\0' 'x'; printf output-end`
const lineOverflowCommand = isWindows
  ? "[Console]::Out.Write('one' + [Environment]::NewLine + 'two' + [Environment]::NewLine + 'three')"
  : "printf 'one\\ntwo\\nthree'"
// Streams a file's exact bytes, so tests control line lengths and UTF-8 boundaries on every platform.
const catCommand = (file: string) =>
  isWindows
    ? `$bytes = [IO.File]::ReadAllBytes('${file}'); $out = [Console]::OpenStandardOutput(); $out.Write($bytes, 0, $bytes.Length); $out.Flush()`
    : `cat '${file}'`
const progressOverflowCommand = (bytes: number, release: string) =>
  isWindows
    ? `[Console]::Out.Write(('x' * ${bytes})); while (!(Test-Path -LiteralPath '${release}')) { Start-Sleep -Milliseconds 50 }`
    : `head -c ${bytes} /dev/zero | tr '\\0' 'x'; while [ ! -e '${release}' ]; do sleep 0.05; done`

const withSession = <A, E, R>(directory: string, body: (registry: Interface) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory) })
    yield* sessions.create({
      id: sessionID,
      title: "shell test",
      location,
      model: sessionModel,
    })
    const locations = yield* LocationServiceMap.Service
    const locationLayer = locations.get(location)
    return yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* plugins.awaitActivation
      const registry = yield* Service
      return yield* body(registry)
    }).pipe(Effect.provide(locationLayer), Effect.ensuring(locations.invalidate(location)))
  })

// Runs a full Code Mode script as a job, as a session drain does, so the script's own timeout and background apply.
const runScript = (registry: Interface, id: string, input: { code: string; timeout?: number; background?: boolean }) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const jobs = yield* CodeModeJob.make(yield* Job.Service, sessions.synthetic, yield* Effect.scope)
    return yield* executeTool(
      registry,
      { sessionID, ...toolIdentity, call: { type: "tool-call", id, name: "execute", input } },
      { mode: { full: true, agents: false }, services: yield* CodeModeTool.services },
    ).pipe(Effect.provideService(CodeModeJob.Current, jobs))
  })

// A script can move to the background before its shell has started, so wait for the command to be running.
const runningShell = (command: string) =>
  Shell.Service.use((shell) => shell.list()).pipe(
    Effect.map((list) => list.find((info) => info.command === command)),
    Effect.repeat({ until: (info) => info !== undefined, schedule: Schedule.spaced("20 millis") }),
    Effect.map((info) => info!),
  )

// Completes more unretained shells than the exited cap keeps, so any shell no longer retained is evicted.
const runQuietShells = (shell: Shell.Interface) =>
  Effect.forEach(
    Array.from({ length: 26 }),
    () =>
      Effect.gen(function* () {
        const info = yield* shell.create({ command: isWindows ? "[Console]::Out.Write('x')" : "printf x", timeout: 0 })
        yield* shell.wait(info.id)
      }),
    { concurrency: 4, discard: true },
  )

// The shell's own durable Code Mode spec over a fresh runtime, so a test holds the program and suspends it itself.
const durableShell = (
  info: Info,
  context: Context,
  counters: { starts: number; cancels: number; started: Deferred.Deferred<string> },
) => {
  const durable = durablePhases(info.execute)
  if (durable === undefined) throw new Error("shell is not registered as a durable tool")
  return Tool.make({
    description: info.description,
    input: ShellTool.Input,
    output: Schema.Json,
    execute: Tool.durable({
      start: (input) =>
        Effect.gen(function* () {
          counters.starts += 1
          const data = yield* durable.start(input, context)
          yield* Deferred.succeed(counters.started, (data as { shellID: string }).shellID)
          return data
        }),
      wait: (data) => durable.wait(data, context).pipe(Effect.map((result) => result.output)),
      cancel: (data) =>
        Effect.sync(() => void (counters.cancels += 1)).pipe(Effect.andThen(durable.cancel(data, context))),
    }),
  })
}

const withScanner = <A, E, R>(
  body: (registry: Interface, fixture: { active: string; outside: string }) => Effect.Effect<A, E, R>,
  shell = "sh",
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => tmpdir()),
    (tmp) =>
      Effect.gen(function* () {
        const fixture = { active: path.join(tmp.path, "active"), outside: path.join(tmp.path, "outside") }
        yield* Effect.promise(() => Promise.all([fs.mkdir(fixture.active), fs.mkdir(fixture.outside)]))
        return yield* withSession(fixture.active, (registry) =>
          Effect.gen(function* () {
            const selection = yield* ShellSelect.Service
            yield* selection.transform((editor) => editor.configure(shell))
            const agents = yield* Agent.Service
            yield* agents.transform((editor) =>
              editor.update(toolIdentity.agent, (agent) => {
                agent.permissions = []
              }),
            )
            return yield* body(registry, fixture)
          }),
        )
      }),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
  )

// The timeout catches a hung permission flow, not slowness: PowerShell commands on loaded Windows runners have exceeded 5s.
const runPermissionCommand = (
  registry: Interface,
  command: string,
  marker: string,
  replies: ReadonlyArray<Permission.Reply>,
) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    const bus = yield* Bus.Service
    const queue = yield* Queue.unbounded<Permission.Request>()
    yield* bus.subscribe(Permission.Event.Asked).pipe(
      Stream.runForEach((event) => Queue.offer(queue, event.data)),
      Effect.forkScoped({ startImmediately: true }),
    )
    const execution = yield* executeTool(registry, call({ command }, `call-${Permission.ID.create()}`)).pipe(
      Effect.forkScoped,
    )
    const requests = yield* Effect.forEach(replies, (reply) =>
      Effect.gen(function* () {
        const request = yield* Queue.take(queue)
        expect(yield* permission.forSession(sessionID)).toEqual([request])
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
        yield* permission.reply({ requestID: request.id, reply })
        return request
      }),
    )
    const exit = yield* Fiber.await(execution)
    expect(yield* permission.list()).toEqual([])
    expect(yield* Queue.size(queue)).toBe(0)
    return { exit, requests }
  }).pipe(Effect.scoped, Effect.timeout(Duration.seconds(15)))

describe("ShellTool scanner permissions", () => {
  const test = isWindows || !Bun.which("sh") ? permissionIt.live.skip : permissionIt.live

  test("declarations reuse approvals while substitutions retain reject/once/always behavior", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const saved = yield* PermissionSaved.Service
        const location = yield* Location.Service
        yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["printf *"] })
        const marker = path.join(fixture.active, "marker")
        const approved = yield* runPermissionCommand(
          registry,
          "export SCAN_TEST=hello; unset SCAN_TEST; printf hello > marker",
          marker,
          [],
        )
        expect(approved.requests).toEqual([])
        expect(approved.exit).toMatchObject({
          _tag: "Success",
          value: { status: "completed", metadata: { exit: 0 } },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")
        expect((yield* saved.list()).map((item) => item.resource)).toEqual(["printf *"])

        yield* Effect.forEach(yield* saved.list(), (item) => saved.remove(item.id))
        const command = 'export SCAN_TEST=$(printf hello); printf %s "$SCAN_TEST" > marker'
        const prompts: Permission.Request[] = []
        for (const reply of ["reject", "once", "always", undefined] as const) {
          yield* Effect.promise(() => fs.rm(marker, { force: true }))
          const result = yield* runPermissionCommand(registry, command, marker, reply ? [reply] : [])
          prompts.push(...result.requests)
          if (reply === "reject") {
            expect(Exit.isFailure(result.exit)).toBe(true)
            if (Exit.isFailure(result.exit))
              expect(
                result.exit.cause.reasons.some(
                  (reason) => Cause.isDieReason(reason) && reason.defect instanceof Permission.DeclinedError,
                ),
              ).toBe(true)
            expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
            continue
          }
          expect(result.exit).toMatchObject({
            _tag: "Success",
            value: { status: "completed", metadata: { exit: 0 } },
          })
          expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")
          if (reply === "once") expect(yield* saved.list()).toEqual([])
        }
        expect(prompts).toHaveLength(3)
        for (const request of prompts) {
          expect(request).toMatchObject({
            action: "shell",
            resources: ["printf hello", 'printf %s "$SCAN_TEST" > marker'],
            save: ["printf *", "printf *"],
          })
        }
        expect((yield* saved.list()).map((item) => item.resource)).toEqual(["printf *"])

        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "shell", resource: "printf hello", effect: "deny" }]
          }),
        )
        yield* Effect.promise(() => fs.rm(marker))
        const denied = yield* runPermissionCommand(registry, command, marker, [])
        expect(denied.exit).toMatchObject({
          _tag: "Success",
          value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))

  test("unanalyzable commands run under allow-all rules", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const result = yield* runPermissionCommand(registry, "alias p=true; printf hello > marker", marker, [])
        expect(result.requests).toEqual([])
        expect(result.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")
      }),
    ))

  test("unanalyzable commands are denied when a shell deny rule could be bypassed", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [
              { action: "*", resource: "*", effect: "allow" },
              { action: "shell", resource: "rm *", effect: "deny" },
            ]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const result = yield* runPermissionCommand(registry, "alias p=true; printf hello > marker", marker, [])
        expect(result.requests).toEqual([])
        expect(result.exit).toMatchObject({
          _tag: "Success",
          value: {
            status: "error",
            error: {
              message: expect.stringContaining(
                "Not a refusal: a command-shape rule. Put the command in a script file and run sh <file>:\nPortable shell scanner cannot analyze command: dynamic-execution. A shell deny rule is configured",
              ),
            },
          },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))

  test("unanalyzable commands ask for the exact command and any directory without saving", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const saved = yield* PermissionSaved.Service
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [
              { action: "shell", resource: "alias *", effect: "allow" },
              { action: "external_directory", resource: path.join(fixture.outside, "*"), effect: "allow" },
            ]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const command = "alias p=true; printf hello > marker"
        const approved = yield* runPermissionCommand(registry, command, marker, ["always"])

        expect(approved.requests).toMatchObject([{ action: "external_directory", resources: ["*"] }])
        expect(approved.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")

        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "external_directory", resource: "*", effect: "allow" }]
          }),
        )
        yield* Effect.promise(() => fs.rm(marker))
        const asked = yield* runPermissionCommand(registry, command, marker, ["always"])
        expect(asked.requests).toMatchObject([
          { action: "shell", resources: [command], metadata: { reason: "dynamic-execution" } },
        ])
        expect(asked.requests.map((request) => request.save)).toEqual([undefined])
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")
        expect(yield* saved.list()).toEqual([])

        yield* Effect.promise(() => fs.rm(marker))
        const repeat = yield* runPermissionCommand(registry, command, marker, ["reject"])
        expect(repeat.requests).toHaveLength(1)
        expect(Exit.isFailure(repeat.exit)).toBe(true)
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))

  test("pipeline redirect keeps the redirect target visible to exact approval and denial", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const saved = yield* PermissionSaved.Service
        const location = yield* Location.Service
        yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["printf hello", "cat"] })
        const marker = path.join(fixture.active, "marker")
        const command = "printf hello | cat > marker"
        const unapprovedRedirect = yield* runPermissionCommand(registry, command, marker, ["reject"])
        expect(unapprovedRedirect.requests).toMatchObject([
          { action: "shell", resources: ["printf hello", "cat > marker"], save: ["printf *", "cat *"] },
        ])
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)

        yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["cat > marker"] })
        const exact = yield* runPermissionCommand(registry, command, marker, [])
        expect(exact.requests).toEqual([])
        expect(exact.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")

        yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["printf *", "cat *"] })
        yield* Effect.promise(() => fs.rm(marker))
        const broad = yield* runPermissionCommand(registry, command, marker, [])
        expect(broad.requests).toEqual([])
        expect(broad.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("hello")

        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "shell", resource: "* > marker", effect: "deny" }]
          }),
        )
        yield* Effect.promise(() => fs.rm(marker))
        const denied = yield* runPermissionCommand(registry, command, marker, [])
        expect(denied.requests).toEqual([])
        expect(denied.exit).toMatchObject({
          _tag: "Success",
          value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))

  test("external-directory rejection stops execution before a workspace marker is written", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [{ action: "shell", resource: "*", effect: "allow" }]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const command = `cd '${fixture.outside}' && pwd -P && printf reached > '${marker}'`
        for (const reply of ["reject", "once"] as const) {
          const result = yield* runPermissionCommand(registry, command, marker, [reply])
          expect(result.requests).toMatchObject([
            { action: "external_directory", resources: [path.join(fixture.outside, "*")] },
          ])
          if (reply === "reject") {
            expect(Exit.isFailure(result.exit)).toBe(true)
            if (Exit.isFailure(result.exit))
              expect(
                result.exit.cause.reasons.some(
                  (reason) => Cause.isDieReason(reason) && reason.defect instanceof Permission.DeclinedError,
                ),
              ).toBe(true)
            expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
            continue
          }
          expect(result.exit).toMatchObject({
            _tag: "Success",
            value: {
              status: "completed",
              metadata: { exit: 0 },
              content: handleContent(`${fixture.outside}\n`),
            },
          })
          expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("reached")
        }
      }),
    ))

  test("a numeric symlink operand still reaches outside without an external-directory prompt", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => fs.symlink(fixture.outside, path.join(fixture.active, "123")))
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [
              { action: "shell", resource: "*", effect: "allow" },
              { action: "external_directory", resource: "*", effect: "deny" },
            ]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const result = yield* runPermissionCommand(
          registry,
          `cd 123 && pwd -P && printf reached > '${marker}'`,
          marker,
          [],
        )
        expect(result.requests).toEqual([])
        expect(result.exit).toMatchObject({
          _tag: "Success",
          value: {
            status: "completed",
            metadata: { exit: 0 },
            content: handleContent(`${fixture.outside}\n`),
          },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("reached")
      }),
    ))

  test("a continued directory operand resolves to the destination and enforces external-directory deny", () =>
    withScanner((registry, fixture) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions = [
              { action: "shell", resource: "*", effect: "allow" },
              { action: "external_directory", resource: path.join(fixture.outside, "*"), effect: "deny" },
            ]
          }),
        )
        const marker = path.join(fixture.active, "marker")
        const command = `cd ../out\\\nside && pwd -P && printf reached > '${marker}'`
        const denied = yield* runPermissionCommand(registry, command, marker, [])
        expect(denied.requests).toEqual([])
        expect(denied.exit).toMatchObject({
          _tag: "Success",
          value: {
            status: "error",
            error: { message: expect.stringContaining("Permission denied: external_directory") },
          },
        })
        expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      }),
    ))
})

describe("ShellTool conditional process substitution", () => {
  const bash = Bun.which("bash")
  const test = isWindows || !bash ? permissionIt.live.skip : permissionIt.live
  // `wait "$!"` on a process substitution needs bash 4.4; macOS's /bin/bash 3.2 exits 127 ("not a child of this shell").
  const version = bash
    ? Bun.spawnSync([bash, "-c", 'echo "${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}"'])
        .stdout.toString()
        .trim()
        .split(" ")
        .map(Number)
    : []
  const waits = (version[0] ?? 0) > 4 || (version[0] === 4 && (version[1] ?? 0) >= 4)
  const waitTest = waits ? test : permissionIt.live.skip
  test("a nested deny prevents the substitution from running", () =>
    withScanner(
      (registry, directory) =>
        Effect.gen(function* () {
          const agents = yield* Agent.Service
          yield* agents.transform((editor) =>
            editor.update(toolIdentity.agent, (agent) => {
              agent.permissions = [
                { action: "shell", resource: "*", effect: "allow" },
                { action: "shell", resource: "printf *", effect: "deny" },
              ]
            }),
          )
          const marker = path.join(directory.active, "marker")
          const result = yield* runPermissionCommand(
            registry,
            '[[ -n <(printf reached > marker) ]]; wait "$!"',
            marker,
            [],
          )
          expect(result.exit).toMatchObject({
            _tag: "Success",
            value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
          })
          expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
        }),
      "bash",
    ))

  for (const reply of ["reject", "always"] as const) {
    // A reject never runs the command, so it needs no wait.
    const run = reply === "reject" ? test : waitTest
    run(`conditional substitutions respect ${reply}`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const saved = yield* PermissionSaved.Service
            const location = yield* Location.Service
            yield* saved.add({ projectID: location.project.id, action: "shell", resources: ["wait *"] })
            const marker = path.join(directory.active, "marker")
            const command = '[[ -n <(printf reached > marker) ]]; wait "$!"'
            const result = yield* runPermissionCommand(registry, command, marker, [reply])
            expect(result.requests).toMatchObject([
              { action: "shell", resources: ["printf reached > marker", 'wait "$!"'], save: ["printf *", "wait *"] },
            ])
            if (reply === "reject") {
              expect(Exit.isFailure(result.exit)).toBe(true)
              expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
              return
            }
            expect(result.exit).toMatchObject({
              _tag: "Success",
              value: { status: "completed", metadata: { exit: 0 } },
            })
            expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("reached")
            yield* Effect.promise(() => fs.unlink(marker))
            const repeat = yield* runPermissionCommand(registry, command, marker, reply === "always" ? [] : ["reject"])
            expect(repeat.requests).toHaveLength(reply === "always" ? 0 : 1)
            expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(reply === "always")
          }),
        "bash",
      ),
    )
  }
})

describe("ShellTool compound syntax approval compatibility", () => {
  for (const fixture of [
    {
      shell: "zsh",
      command: 'for value ($(printf a)) do printf %s "$value"; done',
      output: "a",
      saved: ["printf *"],
    },
    {
      shell: "bash",
      command: 'printf %s "$(probe() case value in (value) printf hello;; esac; probe)"',
      output: "hello",
      saved: ["printf *", "probe *"],
    },
  ]) {
    const test = isWindows || !Bun.which(fixture.shell) ? permissionIt.live.skip : permissionIt.live
    test(`${fixture.shell}: ${fixture.command}`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const saved = yield* PermissionSaved.Service
            const location = yield* Location.Service
            yield* saved.add({ projectID: location.project.id, action: "shell", resources: fixture.saved })
            const result = yield* runPermissionCommand(
              registry,
              fixture.command,
              path.join(directory.active, "marker"),
              [],
            )
            expect(result.requests).toEqual([])
            expect(result.exit).toMatchObject({
              _tag: "Success",
              value: {
                status: "completed",
                metadata: { exit: 0 },
                content: handleContent(fixture.output),
              },
            })
          }),
        fixture.shell,
      ))
  }
})

describe("ShellTool ordinary shell syntax", () => {
  for (const shell of ["bash", "zsh"]) {
    const test = isWindows || !Bun.which(shell) ? permissionIt.live.skip : permissionIt.live
    for (const fixture of [
      {
        name: "heredoc substitution",
        command: "cat <<EOF\n$(printf hello)\nEOF",
        output: "hello\n",
        saved: ["cat *", "printf *"],
      },
      {
        name: "function and case",
        command: 'greet() { case "$1" in a) printf hello;; *) printf other;; esac; }; greet a',
        output: "hello",
        saved: ["greet *", "printf *"],
      },
      {
        name: "arithmetic statement",
        command: 'count=1; ((count += 1)); printf %s "$count"',
        output: "2",
        saved: ["((count += 1)) *", "printf *"],
      },
    ]) {
      test(`${shell}: ${fixture.name} reuses existing approvals`, () =>
        withScanner(
          (registry, directory) =>
            Effect.gen(function* () {
              const saved = yield* PermissionSaved.Service
              const location = yield* Location.Service
              yield* saved.add({ projectID: location.project.id, action: "shell", resources: fixture.saved })
              const result = yield* runPermissionCommand(
                registry,
                fixture.command,
                path.join(directory.active, "marker"),
                [],
              )
              expect(result.requests).toEqual([])
              expect(result.exit).toMatchObject({
                _tag: "Success",
                value: {
                  status: "completed",
                  metadata: { exit: 0 },
                  content: handleContent(fixture.output),
                },
              })
            }),
          shell,
        ))
    }

    test(`${shell}: a loop body deny prevents execution`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const agents = yield* Agent.Service
            yield* agents.transform((editor) =>
              editor.update(toolIdentity.agent, (agent) => {
                agent.permissions = [
                  { action: "shell", resource: "*", effect: "allow" },
                  { action: "shell", resource: "printf *", effect: "deny" },
                ]
              }),
            )
            const marker = path.join(directory.active, "marker")
            const result = yield* runPermissionCommand(
              registry,
              "for value in a; do printf body > marker; done",
              marker,
              [],
            )
            expect(result.exit).toMatchObject({
              _tag: "Success",
              value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
            })
            expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
          }),
        shell,
      ))
  }

  const pwsh = process.env.SHELL_SCAN_PWSH ?? Bun.which("pwsh") ?? Bun.which("powershell")
  const test = pwsh ? permissionIt.live : permissionIt.live.skip
  for (const command of [
    'Write-Output "$(Write-Output hello)"',
    "function Show-Value { Write-Output hello }; Show-Value",
    "Write-Output @'\nhello\n'@",
  ]) {
    test(`PowerShell: ordinary syntax reuses approvals: ${command}`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const saved = yield* PermissionSaved.Service
            const location = yield* Location.Service
            yield* saved.add({
              projectID: location.project.id,
              action: "shell",
              resources: ["Write-Output *", "Show-Value *"],
            })
            const result = yield* runPermissionCommand(registry, command, path.join(directory.active, "marker"), [])
            expect(result.requests).toEqual([])
            expect(result.exit).toMatchObject({
              _tag: "Success",
              value: { status: "completed", metadata: { exit: 0 } },
            })
            if (Exit.isSuccess(result.exit))
              expect(result.exit.value.content?.[1]).toEqual(Expected.text(isWindows ? "hello\r\n" : "hello\n"))
          }),
        pwsh ?? "pwsh",
      ))
  }

  for (const [command, pattern] of [
    ["Write-Output\thello", "Write-Output\t*"],
    ["& 'Write-Output' hello", "& 'Write-Output' *"],
    ["Write-Output `\n  hello", "Write-Output *"],
  ]) {
    test(`PowerShell: always allow covers repeat execution and preserves exact deny: ${command}`, () =>
      withScanner(
        (registry, directory) =>
          Effect.gen(function* () {
            const marker = path.join(directory.active, "marker")
            const first = yield* runPermissionCommand(registry, command, marker, ["always"])
            expect(first.requests).toMatchObject([{ action: "shell", resources: [command], save: [pattern] }])
            expect(first.exit).toMatchObject({ _tag: "Success", value: { status: "completed", metadata: { exit: 0 } } })
            const repeat = yield* runPermissionCommand(registry, command, marker, [])
            expect(repeat.requests).toEqual([])
            expect(repeat.exit).toMatchObject({
              _tag: "Success",
              value: { status: "completed", metadata: { exit: 0 } },
            })

            const agents = yield* Agent.Service
            yield* agents.transform((editor) =>
              editor.update(toolIdentity.agent, (agent) => {
                agent.permissions = [{ action: "shell", resource: command, effect: "deny" }]
              }),
            )
            const denied = yield* runPermissionCommand(registry, command, marker, [])
            expect(denied.exit).toMatchObject({
              _tag: "Success",
              value: { status: "error", error: { message: expect.stringContaining("Permission denied: shell") } },
            })
          }),
        pwsh ?? "pwsh",
      ))
  }
})

describe("ShellTool", () => {
  it.live("returns both parallel CodeMode shell results", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          yield* registry.transform((editor) =>
            editor.update("shell", (tool) => {
              tool.options = { ...tool.options, codemode: true }
            }),
          )
          const command = isWindows ? helloCommand : `${helloCommand}; sleep 0.1`
          const inputs = ["one", "two"].map((text) => JSON.stringify({ command: command.replace("hello", text) }))
          const result = yield* executeTool(registry, {
            sessionID,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-parallel-shells",
              name: "execute",
              input: { code: `return await Promise.all([tools.shell(${inputs[0]}), tools.shell(${inputs[1]})])` },
            },
          }).pipe(Effect.timeout("3 seconds"))
          expect(result.status).toBe("completed")
          // The fork's shell returns a handle (id, state, exitCode, output, truncated), not upstream's result.
          expect(JSON.parse(result.output.output)).toMatchObject([
            { id: expect.stringMatching(/^sh_/), state: "exited", exitCode: 0, output: "one", truncated: false },
            { id: expect.stringMatching(/^sh_/), state: "exited", exitCode: 0, output: "two", truncated: false },
          ])
        }),
      )
    }),
  )
  it.live(
    "keeps a CodeMode shell result's exit code and output path when the execute output is truncated",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            yield* registry.transform((editor) =>
              editor.update("shell", (tool) => {
                tool.options = { ...tool.options, codemode: true }
              }),
            )
            const command = `${overflowCommand(ToolOutput.MAX_BYTES + 1024)}${isWindows ? "; exit 3" : " && exit 3"}`
            const result = yield* executeTool(registry, {
              sessionID,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-truncated-shell",
                name: "execute",
                input: { code: `return await tools.shell(${JSON.stringify({ command })})` },
              },
            })
            expect(result.status).toBe("completed")
            const toolOutput = yield* ToolOutput.Service
            const truncated = yield* toolOutput.truncate({ content: result.content!, metadata: result.metadata })
            expect(truncated.metadata?.truncated).toBe(true)
            const text = truncated.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
            const shell = JSON.parse(result.output.output)
            // The fork's handle in place of upstream's flat result: its small fields first, `output` last, so the cut
            // keeps the exit code, where to read on (`next`) and that output was left out.
            expect(Object.keys(shell)).toEqual([
              "id",
              "state",
              "exitCode",
              "pid",
              "runtimeMs",
              "next",
              "truncated",
              "output",
            ])
            expect(text).toStartWith(
              `{"id":${JSON.stringify(shell.id)},"state":"exited","exitCode":3,"pid":${shell.pid},"runtimeMs":${shell.runtimeMs},"next":${shell.next},"truncated":${shell.truncated},"output":"`,
            )
          }),
        )
      }),
    { timeout: 15_000 },
  )

  codeModeIt.live("runs parallel Code Mode shells with the long default and notifies after a shorter timeout", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const snapshot = yield* registry.snapshot()
          // Pinned: listed even when the catalog has no room for other tools, with the result contract in the field
          // annotations.
          const pinned = CodeModeCatalog.summarize(snapshot.codeModeCatalog!, { budget: 0 }).namespaces.flatMap(
            (namespace) => namespace.entries,
          )
          expect(pinned.map((entry) => entry.path)).toEqual(["shell"])
          // The fork's shell keeps its handle input and output in Code Mode.
          expect(pinned[0]!.line).toContain("Execute a shell command and return its handle")
          const timeouts: number[] = []
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("shell", "create.before", (event) =>
            Effect.sync(() => {
              timeouts.push(event.timeout)
            }),
          )
          const bus = yield* Bus.Service
          const notice = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const quick = JSON.stringify({ command: bodyExitCommand })
          const long = JSON.stringify({ command: progressOverflowCommand(6, "release"), timeout: 10 })
          const result = yield* executeTool(registry, {
            sessionID,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-parallel-shells",
              name: "execute",
              input: { code: `return await Promise.all([tools.shell(${quick}), tools.shell(${long})])` },
            },
          }).pipe(Effect.timeout("3 seconds"))
          expect(result.status).toBe("completed")
          const [completed, running] = JSON.parse(result.output.output)
          const runningID: string = running.id
          // Handles: the quick one ended in the foreground, the long one moved to the background at its 10 ms limit.
          expect(completed).toMatchObject({ state: "exited", exitCode: 7, output: "body" })
          expect(running).toMatchObject({ id: expect.stringMatching(/^sh_/), state: "running", backgrounded: "limit" })
          // A foreground command is never killed by its limit: it moves to the background instead.
          expect(timeouts).toEqual([0, 0])
          // A script's shell names the execute call, the one clients have in the transcript.
          const shell = yield* Shell.Service
          expect((yield* shell.get(ID.make(runningID))).metadata.callID).toBe("call-parallel-shells")
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          expect((yield* Fiber.join(notice)).valueOrUndefined?.data.item.payload).toMatchObject({
            // The handle already showed its output, so the notice shows none new.
            text: expect.stringContaining(`${runningID} · exited 0`),
            metadata: { source: "shell", shellID: runningID, state: "completed", exit: 0 },
          })
        }),
      )
    }),
  )

  codeModeIt.live("runs a durable Code Mode shell through its plugin hooks", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const events: Array<{ phase: string; id: CallID }> = []
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool === "shell") events.push({ phase: `before ${event.codemode}`, id: event.id })
            }),
          )
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool !== "shell" || event.status !== "completed") return
              events.push({ phase: `after ${event.codemode}`, id: event.id })
            }),
          )
          const result = yield* runScript(registry, "call-durable-hooks", {
            code: `return await tools.shell(${JSON.stringify({ command: helloCommand })})`,
          })
          expect(result.status).toBe("completed")
          expect(JSON.parse(result.output.output)).toMatchObject({ exitCode: 0, output: "hello" })
          // The registry ran the durable call through the same plugin hooks as a direct call, for one call ID.
          expect(events.map((event) => event.phase)).toEqual(["before true", "after true"])
          expect(events[0]!.id).toBe(events[1]!.id)
        }),
      )
    }),
  )

  codeModeIt.live("reports a durable Code Mode shell start failure through execute.after", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const failures: Array<{ message: string; cause?: string }> = []
          const workdir = path.join(tmp.path, "missing")
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool !== "shell" || event.status !== "error") return
              failures.push({
                message: event.error.message,
                ...(event.error.error instanceof Error ? { cause: event.error.error.message } : {}),
              })
            }),
          )
          const result = yield* runScript(registry, "call-durable-start-failure", {
            code: `try { return await tools.shell(${JSON.stringify({ command: helloCommand, workdir })}) } catch (error) { return error.message }`,
          })
          // The program sees the same unwrapped failure a direct call gives the model.
          expect(result.status).toBe("completed")
          expect(result.output.output).toBe(`Working directory does not exist: ${workdir}`)
          // A start failure after execute.before still settles through execute.after with the tool's error.
          expect(failures).toEqual([
            {
              message: `Unable to execute command: ${helloCommand}`,
              cause: `Working directory does not exist: ${workdir}`,
            },
          ])
        }),
      )
    }),
  )

  // Fork: the handle shell tool is not durable and retains no shell yet (follow-up unit: port it onto Tool.durable).
  codeModeIt.live.skip("saves a durable shell call whose input gained a BigInt in a before hook", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const inputs: unknown[] = []
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool !== "shell") return
              event.input = { ...(event.input as Record<string, unknown>), count: 1n }
            }),
          )
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool === "shell" && event.status === "completed") inputs.push(event.input)
            }),
          )
          const result = yield* runScript(registry, "call-durable-bigint", {
            code: `return await tools.shell(${JSON.stringify({ command: helloCommand })})`,
          })
          // The BigInt cannot be saved, so the decoded input stands in rather than failing after the spawn.
          expect(result.status).toBe("completed")
          expect(JSON.parse(result.output.output)).toMatchObject({ exitCode: 0, output: "hello" })
          expect(inputs).toEqual([{ command: helloCommand }])
        }),
      )
    }),
  )

  codeModeIt.live("names a durable shell's call on its start and wait spans", () =>
    withTempDir((tmp) => {
      reset()
      const spans: Tracer.NativeSpan[] = []
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        },
      })
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          let callID: CallID | undefined
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool === "shell") callID = event.id
            }),
          )
          const result = yield* runScript(registry, "call-durable-spans", {
            code: `return await tools.shell(${JSON.stringify({ command: helloCommand })})`,
          })
          expect(result.status).toBe("completed")
          const id = callID!
          // The shell spans its start and wait create name the call, as a direct call's shell spans do.
          for (const name of ["Shell.create", "Shell.result"] as const) {
            expect(
              spans
                .filter((span) => span.name === name && span.attributes.get("gen_ai.tool.call.id") === id)
                .map((span) => Object.fromEntries(span.attributes)),
            ).toEqual([expect.objectContaining({ "gen_ai.tool.call.id": id })])
          }
        }),
      ).pipe(Effect.withTracer(tracer))
    }),
  )

  // Fork: the handle shell tool is not durable and retains no shell yet (follow-up unit: port it onto Tool.durable).
  codeModeIt.live.skip("keeps a durable Code Mode shell running across a suspend and resumes its output", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-shell"),
            progress: () => Effect.void,
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const tool = durableShell(info, context, counters)
          const runtime = () => CodeMode.make({ tools: { shell: tool } })
          // Prints, then waits for a gate the test opens only after the suspend succeeds: the suspend lands while
          // the command is still running.
          const gate = path.join(tmp.path, "gate")
          const command = isWindows
            ? `[Console]::Out.Write('started'); while (!(Test-Path ${JSON.stringify(gate)})) { Start-Sleep -Milliseconds 20 }; [Console]::Out.Write('done')`
            : `printf started; while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.02; done; printf done`
          const program = runtime().program(`return await tools.shell(${JSON.stringify({ command })})`, undefined, {
            runId: "durable-shell",
          })
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(counters.started))

          const suspended = yield* program.suspend()
          if (suspended.ok !== "suspended") throw new Error("the run was not suspended")
          expect(yield* Fiber.join(run)).toEqual(suspended)
          // Suspending detached the call: the command keeps running and cancel was never called.
          expect(counters).toMatchObject({ starts: 1, cancels: 0 })
          const running = yield* Shell.Service.use((shell) => shell.get(shellID))
          expect(running.status).toBe("running")

          // A fresh runtime resumes from the saved bytes and reconnects by shell ID, without starting again.
          yield* Effect.promise(() => Bun.write(gate, ""))
          const outcome = yield* runtime().resume(CodeMode.toBytes(suspended.state)).run()
          expect(outcome).toMatchObject({ ok: true, value: { exitCode: 0, output: "starteddone" } })
          expect(counters).toMatchObject({ starts: 1, cancels: 0 })
          const finished = yield* Shell.Service.use((shell) => shell.get(shellID))
          expect(finished.status).toBe("exited")
        }),
      )
    }),
  )

  // Fork: the handle shell tool is not durable and retains no shell yet (follow-up unit: port it onto Tool.durable).
  codeModeIt.live.skip("reads a durable Code Mode shell's output when it finishes while suspended", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-shell-finished"),
            progress: () => Effect.void,
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const tool = durableShell(info, context, counters)
          const runtime = () => CodeMode.make({ tools: { shell: tool } })
          // The command waits for a gate the test creates only after the suspend succeeds.
          const gate = path.join(tmp.path, "gate")
          const command = isWindows
            ? `while (!(Test-Path ${JSON.stringify(gate)})) { Start-Sleep -Milliseconds 20 }; [Console]::Out.Write('finished')`
            : `while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.02; done; printf finished`
          const program = runtime().program(`return await tools.shell(${JSON.stringify({ command })})`, undefined, {
            runId: "durable-shell-finished",
          })
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(counters.started))
          const suspended = yield* program.suspend()
          if (suspended.ok !== "suspended") throw new Error("the run was not suspended")
          expect(yield* Fiber.join(run)).toEqual(suspended)

          // The command exits while the program is suspended; resume still reads its output and exit code.
          yield* Effect.promise(() => Bun.write(gate, ""))
          const exited = yield* Shell.Service.use((shell) => shell.wait(shellID))
          expect(exited.status).toBe("exited")
          const outcome = yield* runtime().resume(CodeMode.toBytes(suspended.state)).run()
          expect(outcome).toMatchObject({ ok: true, value: { exitCode: 0, output: "finished" } })
          expect(counters).toMatchObject({ starts: 1, cancels: 0 })
        }),
      )
    }),
  )

  // Fork: the handle shell tool is not durable and retains no shell yet (follow-up unit: port it onto Tool.durable).
  codeModeIt.live.skip("keeps a suspended Code Mode shell's result past the exited cap until the resume reads it", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-shell-retained"),
            progress: () => Effect.void,
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const tool = durableShell(info, context, counters)
          const runtime = () => CodeMode.make({ tools: { shell: tool } })
          const gate = path.join(tmp.path, "gate")
          const command = isWindows
            ? `while (!(Test-Path ${JSON.stringify(gate)})) { Start-Sleep -Milliseconds 20 }; [Console]::Out.Write('kept')`
            : `while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.02; done; printf kept`
          const program = runtime().program(`return await tools.shell(${JSON.stringify({ command })})`, undefined, {
            runId: "durable-shell-retained",
          })
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(counters.started))
          const suspended = yield* program.suspend()
          if (suspended.ok !== "suspended") throw new Error("the run was not suspended")
          expect(yield* Fiber.join(run)).toEqual(suspended)

          const shell = yield* Shell.Service
          const jobs = yield* Job.Service
          yield* Effect.promise(() => Bun.write(gate, ""))
          expect((yield* shell.wait(shellID)).status).toBe("exited")
          // The job read the result while the call was suspended; that must not let newer completions evict it.
          yield* jobs.wait({ id: shellID })
          yield* runQuietShells(shell)
          const outcome = yield* runtime().resume(CodeMode.toBytes(suspended.state)).run()
          expect(outcome).toMatchObject({ ok: true, value: { exitCode: 0, output: "kept" } })
          // The resumed call read it, so now it is evictable.
          yield* runQuietShells(shell)
          expect(yield* shell.get(shellID).pipe(Effect.flip)).toBeInstanceOf(Shell.NotFoundError)
        }),
      )
    }),
  )

  // Fork: the handle shell tool is not durable and retains no shell yet (follow-up unit: port it onto Tool.durable).
  codeModeIt.live.skip("cancels and kills a durable Code Mode shell on a real interrupt", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-shell-interrupt"),
            progress: () => Effect.void,
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const tool = durableShell(info, context, counters)
          const runtime = CodeMode.make({ tools: { shell: tool } })
          const program = runtime.program(
            `return await tools.shell(${JSON.stringify({ command: idleCommand })})`,
            undefined,
            {
              runId: "durable-shell-interrupt",
            },
          )
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(counters.started))
          yield* Fiber.interrupt(run)
          // A real abort cancels the call once, and the cancel kills the command.
          expect(counters.cancels).toBe(1)
          const exited = yield* Shell.Service.use((shell) => shell.wait(shellID)).pipe(Effect.timeout("5 seconds"))
          expect(exited.status).toBe("killed")
        }),
      )
    }),
  )

  // Fork: the handle shell tool is not durable and retains no shell yet (follow-up unit: port it onto Tool.durable).
  codeModeIt.live.skip("stops a durable Code Mode shell interrupted right after its spawn", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const durable = durablePhases(info.execute)
          if (durable === undefined) throw new Error("shell is not registered as a durable tool")
          const spawned = yield* Deferred.make<string>()
          const release = yield* Deferred.make<void>()
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-spawn-abort"),
            // Holds start inside its uninterruptible region after the spawn, so the abort lands as that region ends.
            progress: (update) =>
              Deferred.succeed(spawned, String(update.shellID)).pipe(Effect.andThen(Deferred.await(release))),
            tool: noToolCalls,
          }
          const start = yield* durable
            .start({ command: idleCommand }, context)
            .pipe(Effect.forkScoped({ startImmediately: true }))
          const shellID = ID.make(yield* Deferred.await(spawned))
          start.interruptUnsafe()
          yield* Deferred.succeed(release, undefined)
          expect(Exit.hasInterrupts(yield* Fiber.await(start))).toBe(true)
          const exited = yield* Shell.Service.use((shell) => shell.wait(shellID)).pipe(Effect.timeout("5 seconds"))
          expect(exited.status).toBe("killed")
        }),
      )
    }),
  )

  // Fork: the handle shell tool is not durable and retains no shell yet (follow-up unit: port it onto Tool.durable).
  codeModeIt.live.skip("stops and releases a durable Code Mode shell whose start fails after its spawn", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const durable = durablePhases(info.execute)
          if (durable === undefined) throw new Error("shell is not registered as a durable tool")
          let shellID: ID | undefined
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-start-fails"),
            progress: (update) =>
              Effect.suspend(() => {
                shellID = ID.make(String(update.shellID))
                return Effect.die(new Error("progress failed"))
              }),
            tool: noToolCalls,
          }
          const exit = yield* durable.start({ command: idleCommand }, context).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          const shell = yield* Shell.Service
          const stopped = yield* shell.wait(shellID!).pipe(Effect.timeout("5 seconds"))
          expect(stopped.status).toBe("killed")
          // Released, so newer unretained completions take it past the cap.
          const quiet = isWindows ? "[Console]::Out.Write('x')" : "printf x"
          yield* Effect.forEach(
            Array.from({ length: 26 }),
            () =>
              shell.create({ command: quiet, timeout: 0 }).pipe(Effect.flatMap((created) => shell.wait(created.id))),
            { concurrency: 4, discard: true },
          )
          yield* evicted(shell, shellID!)
        }),
      )
    }),
  )

  // Fork: the handle shell tool is not durable and retains no shell yet (follow-up unit: port it onto Tool.durable).
  codeModeIt.live.skip("stops a durable Code Mode shell an unawaited call leaves behind", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info = (yield* registry.list()).find((tool) => tool.id === "shell")!
          const spawned = yield* Deferred.make<string>()
          const release = yield* Deferred.make<void>()
          const context: Context = {
            sessionID,
            ...toolIdentity,
            id: CallID.make("call-durable-unawaited"),
            progress: (update) =>
              Deferred.succeed(spawned, String(update.shellID)).pipe(Effect.andThen(Deferred.await(release))),
            tool: noToolCalls,
          }
          const counters = { starts: 0, cancels: 0, started: yield* Deferred.make<string>() }
          const runtime = CodeMode.make({
            tools: {
              shell: durableShell(info, context, counters),
              // Ends the program only once the unawaited shell call has spawned, so the abort lands after it.
              hold: Tool.make({
                description: "Waits for the shell to spawn",
                input: Schema.Struct({}),
                execute: () => Deferred.await(spawned),
              }),
            },
          })
          const program = runtime.program(
            `tools.shell(${JSON.stringify({ command: idleCommand })}); await tools.hold(); return "done"`,
            undefined,
            { runId: "durable-shell-unawaited" },
          )
          const run = yield* Effect.forkScoped(program.run())
          const shellID = ID.make(yield* Deferred.await(spawned))
          yield* Deferred.succeed(release, undefined)
          // The program never awaited the call, so ending it interrupts the start: the command must not outlive it.
          expect(yield* Fiber.join(run)).toMatchObject({ ok: true })
          const exited = yield* Shell.Service.use((shell) => shell.wait(shellID)).pipe(Effect.timeout("5 seconds"))
          expect(exited.status).toBe("killed")
        }),
      )
    }),
  )

  codeModeIt.live("runs Code Mode shells until they exit, moving only the script to the background", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const timeouts: number[] = []
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("shell", "create.before", (event) =>
            Effect.sync(() => {
              timeouts.push(event.timeout)
            }),
          )
          const bus = yield* Bus.Service
          const notice = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const quick = JSON.stringify({ command: bodyExitCommand })
          const long = JSON.stringify({ command: progressOverflowCommand(6, "release") })
          const result = yield* runScript(registry, "call-parallel-shells-to-exit", {
            code: `return await Promise.all([tools.shell(${quick}), tools.shell(${long})])`,
            timeout: 300,
          }).pipe(Effect.timeout("5 seconds"))
          expect(result.status).toBe("completed")
          const jobID = String(result.metadata?.jobID)
          expect(result.output.output).toBe(
            `Script ${jobID} is still running after 0.3 seconds and moved to the background. Its result will arrive as a <background-result> message, even after you end your turn. Do other work or end your turn; don't poll or run it again.`,
          )
          const running = yield* runningShell(progressOverflowCommand(6, "release"))
          // A script's shell names the execute call, the one clients have in the transcript.
          expect(running.metadata.callID).toBe("call-parallel-shells-to-exit")
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          // The shell finished inside the script, so the script's result holds its final handle.
          const payload = (yield* Fiber.join(notice)).valueOrUndefined?.data.item.payload
          expect(payload).toMatchObject({
            text: expect.stringContaining('"state":"exited","exitCode":0'),
            metadata: { source: "codemode", jobID, state: "completed" },
          })
          expect(timeouts).toEqual([0, 0])
        }),
      )
    }),
  )

  codeModeIt.live("runs a multi-line command from an input block exactly, in a script and in an automation", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const text = ['echo "$HOME" `date` ${x} C:\\temp', "EOF", "  last"].join("\n")
          // A heredoc inside the block needs a different tag than the block's own.
          const command = isWindows ? ["[Console]::Out.Write(@'", text, "'@)"] : ["cat <<'TXT'", text, "TXT"]
          const script = [
            "// @input: cmd <<'END'",
            ...command,
            "END",
            "return (await tools.shell({ command: inputs.cmd })).output",
          ].join("\n")
          // Input blocks are a full Code Mode feature, which needs the session's services.
          const services = yield* CodeModeTool.services
          const result = yield* executeTool(
            registry,
            {
              sessionID,
              ...toolIdentity,
              call: { type: "tool-call", id: "call-block-shell", name: "execute", input: { code: script } },
            },
            { mode: { full: true, agents: false }, services },
          )
          expect(result.status).toBe("completed")
          expect(result.output.output.trimEnd()).toBe(text)
          const automation = yield* registry.check({
            code: script,
            tools: ["shell"],
            bindings: {},
            mode: { full: true, agents: false },
            services,
            policy: Permission.Policy.fromRules([{ action: "*", resource: "*", effect: "allow" }]),
            limits: { timeoutMs: 30_000, maxOutputBytes: 32 * 1024 },
            context: {
              sessionID,
              ...toolIdentity,
              progress: () => Effect.void,
              automation: { id: Automation.ID.make("aut_shell_block") },
            },
          })
          expect(automation).toMatchObject({ ok: true, value: result.output.output })
        }),
      )
    }),
  )

  productionIt.live(
    "registers and returns real successful output from the active Location",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const definitions = yield* toolDefinitions(registry)
              const definition = definitions.find((tool) => tool.name === "shell")
              expect(definition?.description).toStartWith("Execute a shell command and return its handle")
              expect(definition?.inputSchema).not.toHaveProperty("properties.timeout.maximum")
              // Code Mode receives the declared output schema: a handle, with the command output text, or a list.
              expect(definition?.outputSchema).toHaveProperty("anyOf.0.properties.output")
              expect(definition?.outputSchema).toHaveProperty("anyOf.1.properties.shells")
              expect(
                (yield* toolDefinitions(registry, [{ action: "shell", resource: "*", effect: "deny" }])).map(
                  (tool) => tool.name,
                ),
              ).not.toContain("shell")

              const settled = yield* executeTool(registry, call({ command: helloCommand }))
              expect(settled.status).toBe("completed")
              expect(settled.metadata).toMatchObject({ exit: 0, truncated: false })
              expect(settled.content).toEqual(handleContent("hello"))
              expect(assertions).toMatchObject([
                {
                  sessionID,
                  action: "shell",
                  resources: isWindows
                    ? ["[Console]::Out.Write('hello')", "Start-Sleep -Milliseconds 100"]
                    : [helloCommand],
                  agent: toolIdentity.agent,
                  source: { type: "tool", messageID: toolIdentity.messageID, id: "call-shell" },
                },
              ])
              expect(assertions[0]?.save).toEqual(
                isWindows ? ["[Console]::Out.Write(*", "Start-Sleep *"] : ["printf *"],
              )
            }),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    { timeout: 15_000 },
  )

  productionIt.live(
    "uses the session environment instead of the server environment",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const sessions = yield* Session.Service
              yield* sessions.environment({
                sessionID,
                variables: { OPENCODE_SESSION_ENV_TEST: "from-session" },
              })
              const command = isWindows
                ? "[Console]::Out.Write($env:OPENCODE_SESSION_ENV_TEST)"
                : 'printf %s "$OPENCODE_SESSION_ENV_TEST"'

              const settled = yield* executeTool(registry, call({ command }))

              expect(settled.status).toBe("completed")
              expect(settled.content?.[1]).toEqual({ type: "text", text: "from-session" })
            }),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    { timeout: 15_000 },
  )

  productionIt.live(
    "identifies agent shell commands without inheriting a stale session ID",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const sessions = yield* Session.Service
              yield* sessions.environment({
                sessionID,
                variables: { AGENT: "0", OPENCODE: "0", AI_AGENT: "", OPENCODE_SESSION_ID: "stale" },
              })
              const command = isWindows
                ? '[Console]::Out.Write("$env:AGENT|$env:OPENCODE|$env:AI_AGENT|$env:OPENCODE_SESSION_ID")'
                : 'printf %s "$AGENT|$OPENCODE|$AI_AGENT|$OPENCODE_SESSION_ID"'
              const settled = yield* executeTool(registry, call({ command }))

              expect(settled.status).toBe("completed")
              expect(settled.content?.[1]).toEqual({ type: "text", text: `1|1|opencode|${sessionID}` })
            }),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    { timeout: 15_000 },
  )

  productionIt.live(
    "appends the ripgrep directory to PATH",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const command = isWindows ? "[Console]::Out.Write($env:PATH)" : 'printf %s "$PATH"'
            const settled = yield* executeTool(registry, call({ command }))

            expect(settled.status).toBe("completed")
            // The fork's handle text: a header part, then the command's output.
            const printed = (settled.content ?? []).flatMap((part) =>
              part.type === "text" ? part.text.split("\n") : [],
            )
            expect(printed.some((line) => line.split(path.delimiter).at(-1) === ripgrepDirectory)).toBe(true)
          }),
        )
      }),
    { timeout: 15_000 },
  )

  productionIt.live(
    "preserves an outer AI_AGENT marker in agent shell commands",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const sessions = yield* Session.Service
              yield* sessions.environment({ sessionID, variables: { AI_AGENT: "outer-agent" } })
              const command = isWindows ? "[Console]::Out.Write($env:AI_AGENT)" : 'printf %s "$AI_AGENT"'
              const settled = yield* executeTool(registry, call({ command }))

              expect(settled.status).toBe("completed")
              expect(settled.content?.[1]).toEqual({ type: "text", text: "outer-agent" })
            }),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    { timeout: 15_000 },
  )

  it.live("resolves a relative workdir from the active Location", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        return Effect.promise(() => fs.mkdir(path.join(tmp.path, "src"))).pipe(
          Effect.andThen(
            withSession(tmp.path, (registry) => executeTool(registry, call({ command: cwdCommand, workdir: "src" }))),
          ),
          Effect.andThen((settled) =>
            Effect.sync(() =>
              expect(settled.content?.[1]).toMatchObject(
                Expected.text(expect.stringContaining(realpathSync(path.join(tmp.path, "src")))),
              ),
            ),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
    ),
  )

  it.live("reports a missing workdir", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          executeTool(registry, call({ command: cwdCommand, workdir: "missing" })),
        ).pipe(
          Effect.andThen((settled) =>
            Effect.sync(() =>
              expect(settled).toEqual({
                status: "error",
                error: {
                  type: "unknown",
                  message: `Working directory does not exist: ${path.join(tmp.path, "missing")}`,
                },
              }),
            ),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
    ),
  )

  it.live(
    "permissions compound commands separately",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            executeTool(registry, call({ command: "printf one && printf two" }, "call-compound")),
          ).pipe(
            Effect.andThen(
              Effect.sync(() => {
                expect(assertions).toHaveLength(1)
                expect(assertions[0]).toMatchObject({
                  resources: ["printf one", "printf two"],
                  save: ["printf *", "printf *"],
                })
              }),
            ),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    { timeout: 15_000 },
  )

  it.live(
    "captures stderr-only and mixed stdout/stderr output",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const stderr = yield* executeTool(registry, call({ command: stderrCommand }, "call-stderr"))
              expect(stderr.metadata).toMatchObject({ exit: 0, truncated: false })
              expect(stderr.content?.[1]).toEqual({ type: "text", text: "stderr only" })

              const mixed = yield* executeTool(registry, call({ command: mixedOutputCommand }, "call-mixed"))
              expect(mixed.metadata).toMatchObject({ exit: 0, truncated: false })
              const output = mixed.content?.[1]?.type === "text" ? mixed.content[1].text : ""
              expect(output).toContain("stdout")
              expect(output).toContain("stderr")
            }),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    { timeout: 15_000 },
  )

  it.live("rejects a workdir that stops being a directory during approval", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        const workdir = path.join(tmp.path, "src")
        afterPermission = (input) =>
          input.action === "shell"
            ? Effect.promise(async () => {
                await fs.rm(workdir, { recursive: true })
                await fs.writeFile(workdir, "not a directory")
              }).pipe(Effect.orDie)
            : Effect.void
        return Effect.promise(() => fs.mkdir(workdir)).pipe(
          Effect.andThen(
            withSession(tmp.path, (registry) => executeTool(registry, call({ command: cwdCommand, workdir: "src" }))),
          ),
          Effect.andThen((settled) =>
            Effect.sync(() => {
              expect(settled).toMatchObject({
                status: "error",
                error: { message: `Working directory is not a directory: ${workdir}` },
              })
              expect(assertions.map((input) => input.action)).toEqual(["shell"])
            }),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
    ),
  )

  it.live(
    "deduplicates external directory approvals across workdir and directory-change commands",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
        ([active, outside]) => {
          const command = isWindows
            ? `Set-Location -LiteralPath '${outside.path}'; (Get-Location).Path`
            : `cd '${outside.path}' && pwd`
          return withSession(active.path, (registry) =>
            Effect.forEach([{ command }, { command, workdir: outside.path }], (input) =>
              Effect.gen(function* () {
                reset()
                const settled = yield* executeTool(registry, call(input, "call-external-cd"))
                expect(settled).toMatchObject({ status: "completed" })
                expect(assertions.map((item) => item.action)).toEqual(["external_directory", "shell"])
                expect(assertions[0]).toMatchObject({
                  resources: [path.join(realpathSync(outside.path), "*").replaceAll("\\", "/")],
                  sessionID,
                  agent: toolIdentity.agent,
                  source: { type: "tool", messageID: toolIdentity.messageID, id: "call-external-cd" },
                })
              }),
            ),
          )
        },
        ([active, outside]) =>
          Effect.promise(() =>
            Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
          ),
      ),
    { timeout: 15_000 },
  )

  it.live("approves an expanded external home directory", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        const command = isWindows ? "Set-Location $HOME; (Get-Location).Path" : "cd ~ && pwd"
        return withSession(tmp.path, (registry) => executeTool(registry, call({ command }, "call-external-home"))).pipe(
          Effect.andThen(
            Effect.sync(() => {
              expect(assertions.map((item) => item.action)).toEqual(["external_directory", "shell"])
              expect(assertions[0]?.resources[0]).toStartWith(Global.Path.home.replaceAll("\\", "/"))
            }),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
    ),
  )

  it.live(
    "does not execute after external-directory or shell denial",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
        ([active, outside]) =>
          Effect.gen(function* () {
            reset()
            denyAction = "external_directory"
            yield* withSession(active.path, (registry) =>
              executeTool(registry, call({ command: cwdCommand, workdir: outside.path })),
            )
            expect(assertions.map((item) => item.action)).toEqual(["external_directory"])

            reset()
            denyAction = "shell"
            yield* withSession(active.path, (registry) => executeTool(registry, call({ command: cwdCommand })))
            expect(assertions.map((item) => item.action)).toEqual(["shell"])
          }),
        ([active, outside]) =>
          Effect.promise(() =>
            Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
          ),
      ),
    { timeout: 15_000 },
  )

  it.live("asks for malformed syntax across channels without partial execution", () =>
    Effect.gen(function* () {
      if (isWindows) return
      for (const channel of ["local", "dev", "latest"] as const) {
        const channelSupervisor = makeLocationNode({
          name: `test/shell-plugins-${channel}`,
          layer: Layer.effectDiscard(
            registerToolPlugin(ShellTool.Plugin, {
              app: { name: "opencode", version: "test", channel },
            }),
          ),
          deps: [
            Agent.node,
            Config.node,
            Environment.node,
            FileAccess.node,
            Flag.node,
            Permission.node,
            Session.node,
            Job.node,
            Location.node,
            Shell.node,
            RipgrepBinary.node,
            Shell.daemonNode,
            ShellSelect.node,
            Bus.node,
            node,
          ],
        })
        yield* Effect.acquireUseRelease(
          Effect.promise(() => tmpdir()),
          (tmp) =>
            Effect.gen(function* () {
              reset()
              denyAction = "shell"
              const command = 'printf hello > marker\necho "'
              const settled = yield* withSession(tmp.path, (registry) =>
                Effect.gen(function* () {
                  const selection = yield* ShellSelect.Service
                  yield* selection.transform((editor) => editor.configure("sh"))
                  return yield* executeTool(registry, call({ command }, `call-channel-${channel}`))
                }),
              )
              expect(settled).toMatchObject({
                status: "error",
                error: { message: expect.stringContaining("Permission denied: shell") },
              })
              expect(assertions).toMatchObject([
                { action: "external_directory", resources: ["*"], save: undefined },
                { action: "shell", resources: [command], save: undefined, metadata: { reason: "unterminated-quote" } },
              ])
              expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "marker")).exists())).toBe(false)
            }).pipe(
              Effect.provide(
                AppNodeBuilder.build(nodes, [...replacements, PluginSupervisor.node.replace(channelSupervisor)]),
              ),
            ),
          (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
        )
      }
    }),
  )

  for (const shell of ["sh", "zsh"]) {
    const test = isWindows || !Bun.which(shell) ? it.live.skip : it.live
    test(
      `preserves arithmetic and directory permissions in ${shell}`,
      () =>
        Effect.acquireUseRelease(
          Effect.promise(() => tmpdir()),
          (tmp) =>
            Effect.gen(function* () {
              reset()
              yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "one", "two"), { recursive: true }))
              yield* withSession(tmp.path, (registry) =>
                Effect.gen(function* () {
                  const selection = yield* ShellSelect.Service
                  yield* selection.transform((editor) => editor.configure(shell))
                  for (const [command, output] of [
                    ["echo $((1 + 1))", "2\n"],
                    ["cd ~ && pwd", `${realpathSync(os.homedir())}\n`],
                    ["cd one&&cd two&&pwd", `${path.join(tmp.path, "one", "two")}\n`],
                  ]) {
                    const settled = yield* executeTool(registry, call({ command }, `call-parity-${command}`))
                    expect(settled.status).toBe("completed")
                    expect(settled.metadata).toMatchObject({ exit: 0 })
                    expect(settled.content?.[1]).toMatchObject({ type: "text", text: output })
                  }
                }),
              )
              expect(assertions.map((item) => item.action)).toEqual(["shell", "external_directory", "shell", "shell"])
              expect(assertions[1]?.resources).toEqual([path.join(realpathSync(os.homedir()), "*")])
              expect(assertions[0]).toMatchObject({ resources: ["echo $((1 + 1))"], save: ["echo *"] })
              expect(assertions[2]).toMatchObject({ resources: ["pwd"], save: ["pwd *"] })
              expect(assertions[3]).toMatchObject({ resources: ["pwd"], save: ["pwd *"] })
            }),
          (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
        ),
      { timeout: 15_000 },
    )
  }

  parity.live("keeps non-zero exits useful", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          executeTool(registry, call({ command: bodyExitCommand }, "call-nonzero")),
        ).pipe(
          Effect.andThen((settled) =>
            Effect.sync(() => {
              expect(settled.status).toBe("completed")
              expect(settled.metadata).toMatchObject({ exit: 7, truncated: false })
              expect(settled.metadata).toMatchObject({ state: "exited", exitCode: 7 })
              expect(settled.content).toEqual(handleContent("body", "exited 7"))
            }),
          ),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
    ),
  )

  it.live(
    "puts the exit status after the truncation marker when overflowing output fails",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          executeTool(
            registry,
            call(
              { command: `${overflowCommand(ToolOutput.MAX_BYTES + 1024)}${isWindows ? "; exit 3" : " && exit 3"}` },
              "call-overflow-nonzero",
            ),
          ),
        ).pipe(
          Effect.andThen((settled) =>
            Effect.sync(() => {
              expect(settled.metadata).toMatchObject({ exit: 3, truncated: true })
              // The handle's header carries the exit status; the output ends at the truncation marker.
              expect(settled.content).toEqual([
                Expected.text(expect.stringMatching(/^sh_\w+ · exited 3 · \d/)),
                Expected.text(
                  expect.stringMatching(
                    /^output-start[^]*\n\n\[part of line 1 of 1 cut \(1 KB\); full output saved to [^\]]+\]\n\n[^]*output-end$/,
                  ),
                ),
              ])
            }),
          ),
        )
      }),
    { timeout: 15_000 },
  )

  it.live("moves a foreground timeout to the background and delivers its original process result once", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const notices = yield* Queue.unbounded<unknown>()
          yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runForEach((event) => Queue.offer(notices, event.data.item.payload)),
            Effect.forkScoped({ startImmediately: true }),
          )
          const result = yield* executeTool(
            registry,
            call(
              {
                command: `${progressOverflowCommand(0, "release")}; ${helloCommand.replace("hello", "xxxxxx")}`,
                timeout: 10,
              },
              "call-auto-background",
            ),
          )
          const id = ID.make(String(result.metadata?.shellID))
          const shell = yield* Shell.Service
          const info = yield* shell.get(id)
          expect(result.status).toBe("completed")
          expect(info.pid).toBeGreaterThan(0)
          expect(result.metadata).toMatchObject({ status: "running", shellID: id, pid: info.pid, truncated: false })
          expect(result.output).toMatchObject({ id, state: "running", backgrounded: "limit", pid: info.pid })
          expect(result.metadata).not.toHaveProperty("timeout")
          expect(textOf(result)).toContain("moved to the background at its 0 s limit")
          expect(textOf(result)).toContain(`PID: ${info.pid}`)
          expect(textOf(result)).toContain(`Output is streaming to: ${info.file}`)
          expect(textOf(result)).toContain("Do not start another copy while it is running.")
          expect(info.status).toBe("running")
          expect((yield* shell.list()).map((item) => item.id)).toEqual([id])

          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          expect(yield* shell.wait(id)).toMatchObject({ status: "exited", exit: 0, pid: info.pid })
          expect(yield* Queue.take(notices)).toMatchObject({
            text: expect.stringContaining("xxxxxx"),
            metadata: { source: "shell", shellID: id, state: "completed", exit: 0 },
          })
          expect(yield* Queue.size(notices)).toBe(0)
          expect(yield* shell.list()).toEqual([])
        }),
      )
    }),
  )

  it.live("returns a fast foreground result directly", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call({ command: helloCommand, timeout: 10_000 }))
          expect(result.metadata).toMatchObject({ status: "completed", exit: 0 })
          expect(result.content).toEqual(handleContent("hello"))
          const jobs = yield* Job.Service
          expect(yield* jobs.runningBackground).toEqual([])
        }),
      )
    }),
  )

  it.live("preserves a timeout-promoted command's eventual failure", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const result = yield* executeTool(
            registry,
            call({ command: `${progressOverflowCommand(0, "release")}; exit 7`, timeout: 10 }),
          )
          const id = ID.make(String(result.metadata?.shellID))
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          const shell = yield* Shell.Service
          expect(yield* shell.wait(id)).toMatchObject({ status: "exited", exit: 7 })
          expect((yield* Fiber.join(admitted)).valueOrUndefined?.data.item.payload).toMatchObject({
            text: expect.stringContaining("exited 7"),
            metadata: { source: "shell", shellID: id, state: "completed", exit: 7 },
          })
        }),
      )
    }),
  )

  it.live("keeps timeout zero as an unbounded foreground wait", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call({ command: bodyExitCommand, timeout: 0 }))
          expect(result.metadata).toMatchObject({ status: "completed", exit: 7 })
          expect(result.metadata).not.toHaveProperty("timeout")
          expect(result.content).toEqual(handleContent("body", "exited 7"))
          const jobs = yield* Job.Service
          expect(yield* jobs.runningBackground).toEqual([])
        }),
      )
    }),
  )

  it.live("still cancels a timeout-promoted shell through its existing job handle", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), timeout: 10 }),
          )
          const id = ID.make(String(result.metadata?.shellID))
          const shell = yield* Shell.Service
          expect((yield* shell.get(id)).status).toBe("running")
          const jobs = yield* Job.Service
          expect(yield* jobs.cancel(id)).toMatchObject({ id, status: "cancelled" })
          // Cancelling stops the command and keeps it, output file included.
          expect((yield* shell.wait(id)).status).toBe("killed")
          expect(yield* shell.list()).toEqual([])
        }),
      )
    }),
  )

  it.live("stops a background command when its explicit timeout expires", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), background: true, timeout: 10 }),
          )
          const id = ID.make(String(result.metadata?.shellID))
          const shell = yield* Shell.Service
          expect((yield* shell.wait(id)).status).toBe("timeout")
        }),
      )
    }),
  )

  it.live("releases a foreground call's shell once the call reads its result", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const updates: Metadata[] = []
          yield* executeTool(registry, {
            ...call({ command: isWindows ? "[Console]::Out.Write('x')" : "printf x" }, "call-foreground-release"),
            progress: (update) => Effect.sync(() => updates.push(update)),
          })
          const id = ID.make(String(updates[0]?.shellID))
          yield* runQuietShells(shell)
          expect(yield* shell.get(id).pipe(Effect.flip)).toBeInstanceOf(Shell.NotFoundError)
        }),
      )
    }),
  )

  // Fork: the handle shell tool is not durable and retains no shell yet (follow-up unit: port it onto Tool.durable).
  it.live.skip("releases a background call's shell once its notice is sent", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const shell = yield* Shell.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const result = yield* executeTool(
            registry,
            call(
              { command: isWindows ? "[Console]::Out.Write('x')" : "printf x", background: true },
              "call-background-release",
            ),
          )
          const id = ID.make(String(result.metadata?.shellID))
          expect((yield* Fiber.join(admitted))._tag).toBe("Some")
          // The release follows the notice, so a later batch of completions may be the one that evicts it.
          yield* runQuietShells(shell).pipe(
            Effect.andThen(shell.get(id)),
            Effect.flip,
            Effect.retry({ times: 20 }),
            Effect.flatMap((error) => (error instanceof Shell.NotFoundError ? Effect.void : Effect.fail(error))),
          )
        }),
      )
    }),
  )

  // Fork: the handle shell tool is not durable and retains no shell yet (follow-up unit: port it onto Tool.durable).
  it.live.skip("releases a cancelled background job's shell, so eviction still bounds retained shells", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const jobs = yield* Job.Service
          const shell = yield* Shell.Service
          const quiet = isWindows ? "[Console]::Out.Write('x')" : "printf x"
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), background: true }, "call-cancelled-retain"),
          )
          const cancelled = ID.make(String(result.metadata?.shellID))
          yield* jobs.cancel(cancelled)
          expect((yield* shell.wait(cancelled)).status).toBe("killed")
          // The tool's shells are retained, but this job's shell was released when it was cancelled, so newer
          // unretained completions take it past the cap.
          yield* Effect.forEach(
            Array.from({ length: 26 }),
            () =>
              Effect.gen(function* () {
                const info = yield* shell.create({ command: quiet, timeout: 0 })
                yield* shell.wait(info.id)
              }),
            { concurrency: 4 },
          )
          // Eviction runs after an exit's waiters resolve, so poll for it.
          yield* evicted(shell, cancelled)
        }),
      )
    }),
  )

  it.live("still emits a cancelled notice for non-worker sessions torn down via Job.cancelSession", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          )
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), background: true }),
          )
          const id = ID.make(String(result.metadata?.shellID))
          const jobs = yield* Job.Service
          const shell = yield* Shell.Service
          yield* jobs.cancelSession(sessionID)
          expect((yield* shell.wait(id)).status).toBe("killed")
          const notice = yield* Fiber.join(admitted)
          expect(notice._tag).toBe("Some")
          if (notice._tag !== "Some" || notice.value.data.item.type !== "synthetic") return
          expect(notice.value.data.item.payload.text).toContain("Cancelled")
          expect(notice.value.data.item.payload.metadata).toMatchObject({ shellID: id, state: "cancelled" })
        }),
      )
    }),
  )

  it.live("suppresses background cancel notices for worker sessions torn down via Job.cancelSession", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() => CodeModeAgents.openWorker(sessionID)),
            () => Effect.sync(() => CodeModeAgents.releaseWorker(sessionID)),
          )
          const result = yield* executeTool(
            registry,
            call({ command: progressOverflowCommand(0, "release"), background: true }),
          )
          const id = ID.make(String(result.metadata?.shellID))
          const jobs = yield* Job.Service
          const shell = yield* Shell.Service
          const sessions = yield* Session.Service
          yield* jobs.cancelSession(sessionID)
          expect((yield* shell.wait(id)).status).toBe("killed")
          yield* Effect.yieldNow
          yield* Effect.yieldNow
          expect(yield* jobs.pendingBackground).toEqual([])
          expect(yield* sessions.inbox(sessionID)).toEqual([])
        }),
      )
    }),
  )

  // Runs a program the way an automation does: no model, and the automation named on each tool call.
  const runAutomationCode = (registry: Interface, code: string) =>
    Effect.gen(function* () {
      yield* registry.transform((editor) =>
        editor.update("shell", (tool) => {
          tool.options = { ...tool.options, codemode: true }
        }),
      )
      return yield* registry.check({
        code,
        tools: ["shell"],
        bindings: {},
        policy: Permission.Policy.fromRules([{ action: "*", resource: "*", effect: "allow" }]),
        limits: { timeoutMs: 30_000, maxOutputBytes: 32 * 1024 },
        context: {
          sessionID,
          ...toolIdentity,
          progress: () => Effect.void,
          automation: { id: Automation.ID.make("aut_shell_test") },
        },
      })
    })

  it.live("stops an automation's command at its timeout and fails the call", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* runAutomationCode(
            registry,
            `try { await tools.shell({ command: ${JSON.stringify(idleCommand)}, timeout: 50 }); return "finished" }
             catch (error) { return error.message }`,
          )
          expect(result).toMatchObject({
            ok: true,
            value: expect.stringMatching(
              new RegExp(`Command timed out after 0\\.05 seconds\\. [^\\n]+\\nExit code: ${timedOutExit}`),
            ),
          })
          const shell = yield* Shell.Service
          expect(yield* shell.list()).toEqual([])
        }),
      )
    }),
  )

  it.live("keeps an automation's command out of reach of the session's move to the background", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const command = JSON.stringify(progressOverflowCommand(0, "release"))
          const running = yield* runAutomationCode(
            registry,
            `return await tools.shell({ command: ${command}, timeout: 10000 })`,
          ).pipe(Effect.forkScoped({ startImmediately: true }))
          const shell = yield* Shell.Service
          const [started] = yield* shell
            .list()
            .pipe(
              Effect.repeat({ until: (shells) => shells.length > 0, schedule: Schedule.spaced("10 millis") }),
              Effect.timeout("10 seconds"),
            )
          const jobs = yield* Job.Service
          expect(yield* jobs.backgroundAll({ sessionID })).toEqual([])
          yield* Effect.promise(() => Bun.write(path.join(tmp.path, "release"), ""))
          expect(yield* Fiber.join(running)).toMatchObject({ ok: true, value: { exitCode: 0 } })
          // A finished job stays listed, so this proves the command never had one for the session to take.
          expect(yield* jobs.get(started!.id)).toBeUndefined()
        }),
      )
    }),
  )

  it.live(
    "truncates the model view and points at the saved output file when output overflows",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          const bytes = ToolOutput.MAX_BYTES + 1024
          return withSession(tmp.path, (registry) =>
            executeTool(registry, call({ command: overflowCommand(bytes) }, "call-overflow")),
          ).pipe(
            Effect.andThen((settled) =>
              Effect.sync(() => {
                expect(settled.metadata).toMatchObject({ exit: 0, truncated: true })
                const content = settled.content?.[1]
                if (!content || content.type !== "text") throw new Error("Expected text content")
                // The start and the end both stay (upstream 5b287daab0); the middle is cut.
                expect(content.text.includes("output-start")).toBe(true)
                expect(content.text.includes("output-end")).toBe(true)
                expect(content).toMatchObject(Expected.text(expect.stringContaining("full output saved to ")))
              }),
            ),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    { timeout: 15_000 },
  )
  parity.live("uses configured line limits", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        return Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(
              path.join(tmp.path, "opencode.json"),
              JSON.stringify({ tool_output: { max_lines: 2, max_bytes: 1_000 } }),
            ),
          )
          const settled = yield* withSession(tmp.path, (registry) =>
            executeTool(registry, call({ command: lineOverflowCommand }, "call-line-overflow")),
          )
          expect(settled.metadata).toMatchObject({ exit: 0, truncated: true })
          const content = settled.content?.[1]
          if (!content || content.type !== "text") throw new Error("Expected text content")
          // Windows shells emit CRLF; the assertion targets line limits, not line endings.
          expect(content.text.replaceAll("\r\n", "\n")).toMatch(
            /^one\n\n\[line 2 of 3 cut \(\d+ bytes\); full output saved to [^\]]+\]\n\nthree$/,
          )
        })
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
    ),
  )

  const truncatedText = (tmp: string, contents: string | Uint8Array, callID: string) =>
    Effect.gen(function* () {
      const file = path.join(tmp, `${callID}.txt`)
      yield* Effect.promise(() => Bun.write(file, contents))
      const settled = yield* withSession(tmp, (registry) =>
        executeTool(registry, call({ command: catCommand(file) }, callID)),
      )
      expect(settled.metadata).toMatchObject({ exit: 0, truncated: true })
      // After the handle's header line.
      const content = settled.content?.[1]
      if (!content || content.type !== "text") throw new Error("Expected text content")
      return content.text
    })

  it.live("keeps whole lines at both ends so the truncation note counts only whole lines", () =>
    withTempDir((tmp) => {
      reset()
      const lines = Array.from({ length: 10 }, (_, index) => `${index + 1}`.padEnd(10 * 1024, "x"))
      return truncatedText(tmp.path, lines.join("\n") + "\n", "call-long-lines").pipe(
        Effect.andThen((text) =>
          Effect.sync(() => {
            expect(text).toStartWith(`${lines[0]}\n${lines[1]}\n\n[lines 3-8 of 10 cut (60 KB); full output saved to `)
            expect(text).toEndWith(`]\n\n${lines[8]}\n${lines[9]}`)
          }),
        ),
      )
    }),
  )

  it.live("keeps the start and end of a single long line", () =>
    withTempDir((tmp) => {
      reset()
      return truncatedText(tmp.path, "head\n" + "x".repeat(200 * 1024), "call-long-line").pipe(
        Effect.andThen((text) =>
          Effect.sync(() => {
            expect(text).toStartWith(
              `head\n${"x".repeat(ToolOutput.MAX_BYTES / 2 - 5)}\n\n[part of line 2 of 2 cut (150 KB); `,
            )
            expect(text).toEndWith(`]\n\n${"x".repeat(ToolOutput.MAX_BYTES / 2)}`)
          }),
        ),
      )
    }),
  )

  it.live("cuts both ends on whole UTF-8 characters", () =>
    withTempDir((tmp) => {
      reset()
      // Each euro sign straddles a cut: the start ends on its first byte, the end starts on its last two.
      const contents = "a".repeat(ToolOutput.MAX_BYTES / 2 - 1) + "€b€" + "c".repeat(ToolOutput.MAX_BYTES / 2 - 2)
      return truncatedText(tmp.path, contents, "call-utf8-cut").pipe(
        Effect.andThen((text) =>
          Effect.sync(() => {
            expect(text).toStartWith(
              "a".repeat(ToolOutput.MAX_BYTES / 2 - 1) + "\n\n[part of line 1 of 1 cut (7 bytes); ",
            )
            expect(text).toEndWith("]\n\n" + "c".repeat(ToolOutput.MAX_BYTES / 2 - 2))
          }),
        ),
      )
    }),
  )

  it.live("numbers lines exactly when the line limit truncates", () =>
    withTempDir((tmp) => {
      reset()
      const lines = Array.from({ length: 2500 }, (_, index) => `line ${index + 1}`)
      return truncatedText(tmp.path, lines.join("\n") + "\n", "call-many-lines").pipe(
        Effect.andThen((text) =>
          Effect.sync(() => {
            expect(text).toStartWith("line 1\n")
            expect(text).toContain("line 1000\n\n[lines 1001-1500 of 2500 cut (5 KB); full output saved to ")
            expect(text).toEndWith("]\n\nline 1501\n" + lines.slice(1501).join("\n"))
          }),
        ),
      )
    }),
  )

  it.live(
    "reports the shell ID for a running command",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          const release = "shell-progress-release"
          const releasePath = path.join(tmp.path, release)
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const observed = yield* Deferred.make<string>()
              yield* executeTool(registry, {
                ...call({ command: progressOverflowCommand(ToolOutput.MAX_BYTES + 1024, release) }, "call-progress"),
                progress: (update) =>
                  Effect.gen(function* () {
                    if (typeof update.shellID !== "string") return
                    yield* Deferred.succeed(observed, update.shellID)
                    yield* Effect.promise(() => fs.writeFile(releasePath, ""))
                  }),
              })

              expect(yield* Deferred.await(observed)).toMatch(/^sh_/)
            }).pipe(Effect.ensuring(Effect.promise(() => fs.writeFile(releasePath, "")).pipe(Effect.ignore))),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    { timeout: 15_000 },
  )

  it.live(
    "reports shell ID progress once",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const updates: Metadata[] = []
              yield* executeTool(registry, {
                ...call({ command: helloCommand }, "call-shell-id-progress"),
                progress: (update) => Effect.sync(() => updates.push(update)),
              })
              expect(updates).toHaveLength(1)
              expect(updates[0]?.shellID).toMatch(/^sh_/)
            }),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    { timeout: 15_000 },
  )

  it.live("names the tool call and background on the spans of the shell it starts", () =>
    withTempDir((tmp) => {
      reset()
      const spans: Tracer.NativeSpan[] = []
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        },
      })
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          yield* executeTool(registry, call({ command: bodyExitCommand }, "call-traced"))
          yield* executeTool(registry, call({ command: helloCommand, background: true }, "call-traced-background"))
        }),
      ).pipe(
        Effect.withTracer(tracer),
        Effect.andThen(
          Effect.sync(() => {
            const attributes = (name: string, callID: string) =>
              spans
                .filter((span) => span.name === name && span.attributes.get("gen_ai.tool.call.id") === callID)
                .map((span) => Object.fromEntries(span.attributes))
            expect(attributes("Shell.create", "call-traced")).toEqual([
              expect.objectContaining({ "session.id": sessionID, "opencode.shell.command": bodyExitCommand }),
            ])
            expect(attributes("Shell.create", "call-traced")[0]).not.toHaveProperty("opencode.shell.background")
            expect(attributes("Shell.result", "call-traced")).toEqual([
              expect.objectContaining({ "session.id": sessionID, "process.exit.code": 7 }),
            ])
            expect(attributes("Shell.create", "call-traced-background")).toEqual([
              expect.objectContaining({ "session.id": sessionID, "opencode.shell.background": true }),
            ])
          }),
        ),
      )
    }),
  )

  // Without full_codemode a call never waits across a restart, so its command is not kept past the exited cap.
  fakeDaemonIt.live("does not retain a shell the shell tool starts without full_codemode", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const jobs = yield* Job.Service
          const settled = yield* executeTool(registry, call({ command: "work", background: true }, "call-unretained"))
          const info = yield* Shell.Service.use((shell) => shell.get(ID.make(String(settled.metadata?.shellID))))
          const found = fake?.processes.find((item) => item.pipe?.output_path === info.file)
          expect(found?.pipe?.metadata).toMatchObject({ id: info.id })
          expect(found?.pipe?.metadata).not.toHaveProperty("retain")
          yield* jobs.cancel(info.id)
        }),
      )
    }),
  )

  fakeDaemonIt.live("keeps a background daemon command's job across a Location reload and reports how it ended", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        reset()
        const sessions = yield* Session.Service
        const jobs = yield* Job.Service
        const bus = yield* Bus.Service
        const locations = yield* LocationServiceMap.Service
        const location = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
        yield* sessions.create({ id: sessionID, title: "shell test", location, model: sessionModel })
        const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
          Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        )
        const started = yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          const registry = yield* Service
          const shell = yield* Shell.Service
          const run = (id: string) =>
            Effect.gen(function* () {
              const settled = yield* executeTool(registry, call({ command: "work", background: true }, id))
              return yield* shell.get(ID.make(String(settled.metadata?.shellID)))
            })
          return { finishing: yield* run("call-finishing"), cancelled: yield* run("call-cancelled") }
        }).pipe(Effect.provide(locations.get(location)))
        const process = (info: { file: string }) => {
          const found = fake?.processes.find((item) => item.pipe?.output_path === info.file)
          if (!found) throw new Error("no daemon process for the command")
          return found.id
        }

        // A reload closes the Location and boots its replacement, which takes the commands back.
        yield* locations.invalidate(location)
        const replacement = yield* Effect.gen(function* () {
          return yield* Shell.Service
        }).pipe(Effect.provide(locations.get(location)))
        expect((yield* replacement.list()).map((info) => info.id).toSorted()).toEqual(
          [started.finishing.id, started.cancelled.id].toSorted(),
        )
        expect((yield* jobs.get(started.finishing.id))?.status).toBe("running")

        // Cancelling the session's job still stops its command.
        yield* jobs.cancel(started.cancelled.id)
        while (!fake?.ops.includes("signal")) yield* Effect.promise(() => Bun.sleep(2))
        expect(fake?.requests).toContainEqual(
          expect.objectContaining({ op: "signal", id: process(started.cancelled), signal: "SIGTERM" }),
        )

        fake?.output(process(started.finishing), "done\n")
        fake?.exit(process(started.finishing), 0)
        const notices = Array.from(yield* Fiber.join(admitted)).map((event) => event.data.item.payload)
        expect(notices).toContainEqual(
          expect.objectContaining({
            text: expect.stringContaining("done"),
            metadata: expect.objectContaining({ shellID: started.finishing.id, state: "completed", exit: 0 }),
          }),
        )
        expect(notices).toContainEqual(
          expect.objectContaining({
            metadata: expect.objectContaining({ shellID: started.cancelled.id, state: "cancelled" }),
          }),
        )
        expect((yield* jobs.get(started.finishing.id))?.status).toBe("completed")
        expect((yield* replacement.get(started.finishing.id)).status).toBe("exited")
        yield* locations.invalidate(location)
      }),
    ),
  )

  parity.live("returns a running handle at once for a background command", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const bus = yield* Bus.Service
            const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
              Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
              Stream.runHead,
              Effect.forkScoped({ startImmediately: true }),
            )
            const settled = yield* executeTool(registry, call({ command: idleCommand, timeout: 50, background: true }))
            const shellID = typeof settled.metadata?.shellID === "string" ? settled.metadata.shellID : undefined
            expect(shellID).toStartWith("sh_")
            expect(settled.metadata).toMatchObject({
              id: shellID,
              state: "running",
              backgrounded: "start",
              status: "running",
              truncated: false,
            })
            expect(settled.output).toMatchObject({ id: shellID, state: "running", backgrounded: "start", output: "" })

            const shell = yield* Shell.Service
            if (!shellID) return
            const id = ID.make(shellID)
            const info = yield* shell.get(id)
            expect(info.pid).toBeGreaterThan(0)
            expect(settled.metadata).toMatchObject({ pid: info.pid })
            expect(settled.output).toMatchObject({ id, pid: info.pid })
            expect(textOf(settled)).toContain(`PID: ${info.pid}`)
            expect(settled.content).toEqual([
              {
                type: "text",
                text: expect.stringMatching(new RegExp(`^${shellID} · running · \\d.* s · started in the background$`)),
              },
              { type: "text", text: "(no output yet)" },
              {
                type: "text",
                text: expect.stringContaining(
                  `shell({ action: "check", id: "${shellID}" }) checks it, shell({ action: "wait", id: "${shellID}", ms: <ms> }) waits for it to end, shell({ action: "kill", id: "${shellID}" }) stops it. Output is streaming to: ${info.file}`,
                ),
              },
            ])
            expect((yield* shell.list()).map((info) => info.id)).toContain(id)
            expect((yield* shell.wait(id)).status).toBe("timeout")
            // The end notice carries the final handle.
            expect((yield* Fiber.join(admitted)).valueOrUndefined?.data.item.payload).toMatchObject({
              text: expect.stringMatching(
                new RegExp(
                  `^<background-result kind="shell" [^>]*>\\n${shellID} · timed out, killed[\\s\\S]*\\n</background-result>$`,
                ),
              ),
              description: idleCommand,
              metadata: {
                source: "shell",
                shellID,
                state: "completed",
                timeout: true,
                truncated: false,
                handle: { id: shellID, state: "killed", timedOut: true },
              },
            })
          }),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
    ),
  )

  it.live("preserves a background command's non-zero exit", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const bus = yield* Bus.Service
            const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
              Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
              Stream.runHead,
              Effect.forkScoped({ startImmediately: true }),
            )
            const settled = yield* executeTool(
              registry,
              call({ command: bodyExitCommand, background: true }, "call-background-nonzero"),
            )
            const shellID = settled.metadata?.shellID
            expect(typeof shellID).toBe("string")
            const payload = (yield* Fiber.join(admitted)).valueOrUndefined?.data.item.payload
            const text = payload && "text" in payload ? payload.text : undefined
            // The end notice comes in one <background-result> block around the final handle.
            expect(text).toStartWith(
              `<background-result kind="shell" id="${shellID}" state="completed" command="${bodyExitCommand}">\n`,
            )
            expect(text).toEndWith("\n</background-result>")
            expect(payload).toMatchObject({
              text: expect.stringMatching(new RegExp(`${shellID} · exited 7 · .*\\nbody`)),
              description: bodyExitCommand,
              metadata: {
                source: "shell",
                jobID: shellID,
                shellID,
                state: "completed",
                exit: 7,
                truncated: false,
                handle: { id: shellID, state: "exited", exitCode: 7 },
              },
            })
          }),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
    ),
  )

  it.live("persists a silent command that finishes before backgrounding", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const bus = yield* Bus.Service
            const jobs = yield* Job.Service
            const shell = yield* Shell.Service
            const persisted = yield* Deferred.make<readonly Job.Background[]>()
            yield* bus.project(SessionEvent.InboxEnqueued, (event) =>
              event.data.sessionID === sessionID && event.data.item.type === "synthetic"
                ? jobs.pendingBackground.pipe(
                    Effect.flatMap((background) => Deferred.succeed(persisted, background)),
                    Effect.asVoid,
                  )
                : Effect.void,
            )
            const settled = yield* executeTool(registry, {
              ...call({ command: "exit 7", background: true }, "call-background-silent-nonzero"),
              // The command can finish while its initial progress update is being published.
              progress: (update) =>
                typeof update.shellID === "string"
                  ? shell.wait(ID.make(update.shellID)).pipe(Effect.orDie, Effect.asVoid)
                  : Effect.void,
            })

            expect(yield* Deferred.await(persisted)).toMatchObject([
              {
                id: settled.metadata?.shellID,
                status: "completed",
                output: expect.stringMatching(/^sh_\w+ · exited 7 · .*\n\(no output\)$/),
              },
            ])
          }),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
    ),
  )

  it.live(
    "updates and clears a running shell timeout",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const shell = yield* Shell.Service
              const timed = yield* executeTool(
                registry,
                call({ command: idleCommand, background: true }, "call-updated-timeout"),
              )
              const timedID = timed.metadata?.shellID
              expect(typeof timedID).toBe("string")
              if (typeof timedID !== "string") return
              const timedShellID = ID.make(timedID)
              yield* shell.timeout(timedShellID, 50)
              expect((yield* shell.wait(timedShellID)).status).toBe("timeout")

              const cleared = yield* executeTool(
                registry,
                call({ command: idleCommand, timeout: 50, background: true }, "call-cleared-timeout"),
              )
              const clearedID = cleared.metadata?.shellID
              expect(typeof clearedID).toBe("string")
              if (typeof clearedID !== "string") return
              const clearedShellID = ID.make(clearedID)
              yield* shell.timeout(clearedShellID, 0)
              yield* Effect.sleep(Duration.millis(100))
              expect((yield* shell.get(clearedShellID)).status).toBe("running")
              yield* shell.remove(clearedShellID)
            }),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    { timeout: 15_000 },
  )

  const signalTest = isWindows ? it.live.skip : it.live
  signalTest(
    "escalates a shell timeout when the ready process ignores SIGTERM",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const ready = yield* Deferred.make<void>()
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            watch(tmp.path, (_event, filename) => {
              if (filename === "ready") Deferred.doneUnsafe(ready, Exit.void)
            }),
          ),
          (watcher) => Effect.sync(() => watcher.close()),
        )
        yield* withSession(tmp.path, () =>
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            yield* Effect.acquireUseRelease(
              // Arm the timeout only after the child announces that SIGTERM is ignored.
              shell.create({
                shell: "/bin/sh",
                command: "trap '' TERM; : > ready; while :; do sleep 60; done",
                timeout: 0,
              }),
              (info) =>
                Effect.gen(function* () {
                  yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"))
                  yield* shell.timeout(info.id, 1)
                  // Completion must reap the process, not only mark the command as timed out.
                  expect(yield* shell.wait(info.id).pipe(Effect.timeout("10 seconds"))).toMatchObject({
                    status: "timeout",
                    signal: "SIGKILL",
                  })
                  const pid = info.pid
                  if (pid === undefined) throw new Error("Expected shell PID")
                  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }))
                }),
              (info) =>
                Effect.try(() => {
                  if (info.pid !== undefined) process.kill(-info.pid, "SIGKILL")
                }).pipe(
                  Effect.catch(() => Effect.void),
                  Effect.andThen(shell.remove(info.id)),
                ),
            )
          }),
        )
      }),
    { timeout: 30_000 },
  )

  it.live("words the status as an exit code", () =>
    Effect.sync(() => {
      expect(ShellResult.notice({ exit: 0 })).toBeUndefined()
      expect(ShellResult.notice({ exit: 7 })).toBe("Exit code: 7")
      expect(ShellResult.notice({ exit: 143 })).toBe("Exit code: 143")
      expect(ShellResult.notice({ signal: "SIGTERM" })).toBe("Exit code: 143 (SIGTERM)")
      expect(ShellResult.notice({ signal: "SIGKILL" })).toBe("Exit code: 137 (SIGKILL)")
      expect(ShellResult.notice({ signal: "SIGNOPE" })).toBe("Exit code: unknown")
      expect(ShellResult.notice({ signal: "SIGTERM", timeout: true }, 120_000)).toBe(
        "Command timed out after 120 seconds. If it needs longer and isn't waiting for input, rerun with a larger timeout.\nExit code: 143 (SIGTERM)",
      )
      expect(ShellResult.notice({ timeout: true })).toBe(
        "Command timed out. If it needs longer and isn't waiting for input, rerun with a larger timeout.\nExit code: unknown",
      )
    }),
  )

  if (!isWindows) {
    it.live("settles a shell terminated by an external signal", () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const shell = yield* Shell.Service
              const settled = yield* executeTool(
                registry,
                call({ command: idleCommand, background: true }, "call-external-signal"),
              )
              const shellID = settled.metadata?.shellID
              expect(typeof shellID).toBe("string")
              if (typeof shellID !== "string") return
              const id = ID.make(shellID)
              const info = yield* shell.get(id)
              expect(typeof info.pid).toBe("number")
              if (info.pid === undefined) return

              process.kill(-info.pid, "SIGTERM")
              const result = yield* shell.wait(id).pipe(Effect.timeoutOption(Duration.seconds(1)))
              expect(result._tag).toBe("Some")
              if (result._tag === "Some") expect(result.value).toMatchObject({ status: "exited", signal: "SIGTERM" })
              expect((yield* shell.list()).map((item) => item.id)).not.toContain(id)
            }),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    )
  }

  parity.live("backgrounds a foreground command when the session is signaled", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const jobs = yield* Job.Service
            const scope = yield* Scope.Scope
            const waiting = yield* executeTool(
              registry,
              call({ command: idleCommand, timeout: 0 }, "call-background-signal"),
            ).pipe(Effect.forkIn(scope, { startImmediately: true }))

            const backgroundWhenReady = (remaining = 1000): Effect.Effect<Job.Info[], Error> =>
              Effect.gen(function* () {
                const backgrounded = yield* jobs.backgroundAll({ sessionID })
                if (backgrounded.length > 0) return backgrounded
                if (remaining <= 0) return yield* Effect.fail(new Error("Timed out waiting for foreground shell job"))
                yield* Effect.promise(() => Bun.sleep(1))
                return yield* backgroundWhenReady(remaining - 1)
              })
            const backgrounded = yield* backgroundWhenReady()
            const settled = yield* Fiber.join(waiting)
            const shellID = typeof settled.metadata?.shellID === "string" ? settled.metadata.shellID : undefined
            expect(backgrounded).toMatchObject([{ id: shellID, type: "shell" }])
            expect(settled.metadata).toMatchObject({ truncated: false })
            expect(shellID).toStartWith("sh_")

            const shell = yield* Shell.Service
            if (!shellID) return
            const id = ID.make(shellID)
            const info = yield* shell.get(id)
            expect(settled.metadata).toMatchObject({ id: shellID, state: "running", backgrounded: "user" })
            expect(settled.output).toMatchObject({ id, pid: info.pid })
            expect(textOf(settled)).toContain(`PID: ${info.pid}`)
            expect(settled.content).toEqual([
              {
                type: "text",
                text: expect.stringMatching(
                  new RegExp(`^${shellID} · running · \\d.* s · moved to the background by the user$`),
                ),
              },
              { type: "text", text: "(no output yet)" },
              { type: "text", text: expect.stringContaining(`Output is streaming to: ${info.file}`) },
            ])
            yield* Effect.sleep(Duration.millis(100))
            expect((yield* shell.get(id)).status).toBe("running")
            expect((yield* shell.list()).map((info) => info.id)).toContain(id)
            yield* shell.remove(id)
          }),
        )
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
    ),
  )

  describe("background shells", () => {
    const shellIDOf = (result: { metadata?: Record<string, unknown> }) => {
      const id = result.metadata?.shellID
      if (typeof id !== "string") throw new Error("Expected a shell ID")
      return ID.make(id)
    }

    // Synthetic notices the session receives, collected as they arrive.
    const collectNotices = Effect.gen(function* () {
      const bus = yield* Bus.Service
      const notices: Array<{ text: string; metadata?: Record<string, unknown> }> = []
      yield* bus.project(SessionEvent.InboxEnqueued, (event) =>
        Effect.sync(() => {
          if (event.data.sessionID === sessionID && event.data.item.type === "synthetic")
            notices.push(event.data.item.payload as { text: string; metadata?: Record<string, unknown> })
        }),
      )
      return notices
    })

    const until = (check: () => Effect.Effect<boolean>, remaining = 500): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (yield* check()) return true
        if (remaining <= 0) return false
        yield* Effect.promise(() => Bun.sleep(10))
        return yield* until(check, remaining - 1)
      })

    // The test clock drives the limit: nothing moves until it is advanced past it.
    it.effect(
      "moves a foreground command to the background at its time limit",
      () =>
        Effect.acquireUseRelease(
          Effect.promise(() => tmpdir()),
          (tmp) => {
            reset()
            return withSession(tmp.path, (registry) =>
              Effect.gen(function* () {
                const shell = yield* Shell.Service
                const scope = yield* Scope.Scope
                const waiting = yield* executeTool(
                  registry,
                  call({ command: `printf 'first\\nsecond\\n'; ${idleCommand}`, timeout: 5_000 }, "call-limit"),
                ).pipe(Effect.forkIn(scope, { startImmediately: true }))

                const started = (remaining = 2_000): Effect.Effect<ShellInfo, Error> =>
                  Effect.gen(function* () {
                    const running = (yield* shell.list()).find((info) => info.metadata.sessionID === sessionID)
                    if (running && (yield* shell.output(running.id)).output.includes("second")) return running
                    if (remaining <= 0) return yield* Effect.fail(new Error("Timed out waiting for the shell"))
                    yield* Effect.promise(() => Bun.sleep(5))
                    return yield* started(remaining - 1)
                  }).pipe(Effect.orDie)
                const info = yield* started()

                yield* TestClock.adjust(Duration.millis(4_999))
                yield* Effect.promise(() => Bun.sleep(50))
                expect(waiting.pollUnsafe()).toBeUndefined()

                yield* TestClock.adjust(Duration.millis(1))
                const settled = yield* Fiber.join(waiting)
                expect(settled.metadata).toMatchObject({
                  id: info.id,
                  state: "running",
                  status: "running",
                  backgrounded: "limit",
                  shellID: info.id,
                })
                expect(settled.output).toMatchObject({ id: info.id, state: "running", output: "first\nsecond\n" })
                expect(settled.content?.[0]).toEqual({
                  type: "text",
                  text: expect.stringMatching(
                    new RegExp(`^${info.id} · running · \\d.* s · moved to the background at its 5 s limit$`),
                  ),
                })
                expect(settled.content?.[1]).toEqual({ type: "text", text: "first\nsecond" })
                // Moved, not killed: it keeps running, now tagged as background work.
                const now = yield* shell.get(info.id)
                expect(now.status).toBe("running")
                expect(now.metadata.background).toBe(true)
                yield* shell.remove(info.id)
              }),
            )
          },
          (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
        ),
      { timeout: 15_000 },
    )

    // The owner's default: a call with no timeout moves to the background at 2 minutes.
    it.effect(
      "moves a foreground command with no timeout to the background at 2 minutes",
      () =>
        Effect.acquireUseRelease(
          Effect.promise(() => tmpdir()),
          (tmp) => {
            reset()
            return withSession(tmp.path, (registry) =>
              Effect.gen(function* () {
                const shell = yield* Shell.Service
                const scope = yield* Scope.Scope
                const waiting = yield* executeTool(
                  registry,
                  call({ command: `printf 'ready\\n'; ${idleCommand}` }, "call-default-limit"),
                ).pipe(Effect.forkIn(scope, { startImmediately: true }))

                const started = (remaining = 2_000): Effect.Effect<ShellInfo, Error> =>
                  Effect.gen(function* () {
                    const running = (yield* shell.list()).find((info) => info.metadata.sessionID === sessionID)
                    if (running && (yield* shell.output(running.id)).output.includes("ready")) return running
                    if (remaining <= 0) return yield* Effect.fail(new Error("Timed out waiting for the shell"))
                    yield* Effect.promise(() => Bun.sleep(5))
                    return yield* started(remaining - 1)
                  }).pipe(Effect.orDie)
                const info = yield* started()

                yield* TestClock.adjust(Duration.millis(119_999))
                yield* Effect.promise(() => Bun.sleep(50))
                expect(waiting.pollUnsafe()).toBeUndefined()

                yield* TestClock.adjust(Duration.millis(1))
                const settled = yield* Fiber.join(waiting)
                expect(settled.metadata).toMatchObject({ id: info.id, state: "running", backgrounded: "limit" })
                expect(settled.content?.[0]).toEqual({
                  type: "text",
                  text: expect.stringMatching(
                    new RegExp(`^${info.id} · running · \\d.* s · moved to the background at its 2 min limit$`),
                  ),
                })
                expect((yield* shell.get(info.id)).status).toBe("running")
                yield* shell.remove(info.id)
              }),
            )
          },
          (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
        ),
      { timeout: 15_000 },
    )

    it.live(
      "a command that ends before its limit returns its handle already exited",
      () =>
        Effect.acquireUseRelease(
          Effect.promise(() => tmpdir()),
          (tmp) => {
            reset()
            return withSession(tmp.path, (registry) =>
              Effect.gen(function* () {
                const settled = yield* executeTool(registry, call({ command: helloCommand, timeout: 5_000 }))
                expect(settled.metadata).toMatchObject({ status: "completed", exit: 0, state: "exited", exitCode: 0 })
                expect(settled.metadata?.backgrounded).toBeUndefined()
                expect(settled.metadata?.shellID).toBeUndefined()
                expect(settled.output).toMatchObject({
                  id: expect.stringMatching(/^sh_/),
                  state: "exited",
                  exitCode: 0,
                  output: "hello",
                  next: 5,
                  truncated: false,
                })
                expect(settled.content).toEqual(handleContent("hello"))
              }),
            )
          },
          (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
        ),
      { timeout: 15_000 },
    )

    it.live(
      "notifies the session with the final handle when a command it moved to the background ends",
      () =>
        Effect.acquireUseRelease(
          Effect.promise(() => tmpdir()),
          (tmp) => {
            reset()
            return withSession(tmp.path, (registry) =>
              Effect.gen(function* () {
                const bus = yield* Bus.Service
                const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
                  Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
                  Stream.runHead,
                  Effect.forkScoped({ startImmediately: true }),
                )
                const settled = yield* executeTool(
                  registry,
                  call({ command: "sleep 0.5; printf finished", timeout: 100 }, "call-limit-notice"),
                )
                const shellID = shellIDOf(settled)
                expect(settled.metadata).toMatchObject({ backgrounded: "limit" })
                expect((yield* Fiber.join(admitted)).valueOrUndefined?.data.item.payload).toMatchObject({
                  text: expect.stringMatching(new RegExp(`${shellID} · exited 0 · .*\\nfinished`)),
                  metadata: {
                    source: "shell",
                    shellID,
                    state: "completed",
                    exit: 0,
                    handle: { id: shellID, state: "exited", exitCode: 0 },
                  },
                })
              }),
            )
          },
          (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
        ),
      { timeout: 15_000 },
    )

    const posixTest = isWindows ? it.live.skip : it.live
    posixTest(
      "checks a handle for the output since the last look, by offset or last lines, and waits for its end",
      () =>
        Effect.acquireUseRelease(
          Effect.promise(() => tmpdir()),
          (tmp) => {
            reset()
            return withSession(tmp.path, (registry) =>
              Effect.gen(function* () {
                const shell = yield* Shell.Service
                const notices = yield* collectNotices
                const go = (step: string) => Effect.promise(() => fs.writeFile(path.join(tmp.path, step), ""))
                const settled = yield* executeTool(
                  registry,
                  call(
                    {
                      command:
                        "while [ ! -e go1 ]; do sleep 0.01; done; echo one; while [ ! -e go2 ]; do sleep 0.01; done; echo two",
                      background: true,
                    },
                    "call-check-source",
                  ),
                )
                const id = shellIDOf(settled)
                expect(settled.output).toMatchObject({ id, state: "running", output: "", next: 0 })

                yield* go("go1")
                expect(
                  yield* until(() =>
                    shell.output(id).pipe(
                      Effect.map((read) => read.output.includes("one")),
                      Effect.orDie,
                    ),
                  ),
                ).toBe(true)
                const checked = yield* executeTool(registry, call({ action: "check", id }, "call-check"))
                expect(checked.output).toMatchObject({ id, state: "running", output: "one\n", next: 4 })
                expect(checked.metadata).toMatchObject({ id, state: "running", next: 4 })
                expect(checked.metadata?.exit).toBeUndefined()
                expect(checked.content).toEqual([
                  { type: "text", text: expect.stringMatching(new RegExp(`^${id} · running · .* · next 4$`)) },
                  { type: "text", text: "one\n" },
                ])

                // Nothing new since that look.
                const again = yield* executeTool(registry, call({ action: "check", id }, "call-check-again"))
                expect(again.output).toMatchObject({ output: "", next: 4 })
                expect(again.content?.[1]).toEqual({ type: "text", text: "(no new output)" })

                const short = yield* executeTool(registry, call({ action: "wait", id, ms: 200 }, "call-wait-short"))
                expect(short.output).toMatchObject({ id, state: "running", output: "" })
                expect(textOf(short)).toContain("still running after waiting 0.2 s")

                yield* go("go2")
                const waited = yield* executeTool(registry, call({ action: "wait", id }, "call-wait"))
                expect(waited.output).toMatchObject({ id, state: "exited", exitCode: 0, output: "two\n", next: 8 })
                expect(textOf(waited)).toMatch(new RegExp(`^${id} · exited 0 · `))

                const last = yield* executeTool(registry, call({ action: "check", id, lines: 1 }, "call-lines"))
                expect(last.output).toMatchObject({ state: "exited", output: "two\n", next: 8 })
                const from = yield* executeTool(registry, call({ action: "check", id, offset: 0 }, "call-offset"))
                expect(from.output).toMatchObject({ output: "one\ntwo\n", next: 8 })
                const rest = yield* executeTool(registry, call({ action: "check", id, offset: 4 }, "call-offset-rest"))
                expect(rest.output).toMatchObject({ output: "two\n", next: 8 })

                // The wait that saw the end answered the agent: no notice follows.
                yield* Effect.promise(() => Bun.sleep(200))
                expect(notices).toEqual([])
              }),
            )
          },
          (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
        ),
      { timeout: 20_000 },
    )

    it.live(
      "lists and acts on only the session's own shells",
      () =>
        Effect.acquireUseRelease(
          Effect.promise(() => tmpdir()),
          (tmp) => {
            reset()
            return withSession(tmp.path, (registry) =>
              Effect.gen(function* () {
                const shell = yield* Shell.Service
                const settled = yield* executeTool(
                  registry,
                  call(
                    { command: "printf 'one\\ntwo\\nthree\\n'", description: "count to three", background: true },
                    "call-read-source",
                  ),
                )
                const shellID = shellIDOf(settled)
                yield* shell.wait(shellID)
                const other = yield* shell.create({
                  command: "printf other",
                  metadata: { sessionID: "ses_someone_else" },
                })
                yield* shell.wait(other.id)

                const listed = yield* executeTool(registry, call({ action: "list" }, "call-list"))
                expect(listed.output).toEqual({
                  shells: [
                    {
                      id: shellID,
                      description: "count to three",
                      command: "printf 'one\\ntwo\\nthree\\n'",
                      state: "exited",
                      exitCode: 0,
                      pid: expect.any(Number),
                      runtimeMs: expect.any(Number),
                      size: 14,
                      started: expect.any(Number),
                      background: true,
                    },
                  ],
                })
                expect(listed.content).toEqual([
                  {
                    type: "text",
                    text: expect.stringMatching(new RegExp(`^${shellID} · exited 0 · .* · 14 bytes · count to three$`)),
                  },
                ])

                const foreign = yield* executeTool(registry, call({ action: "check", id: other.id }, "call-foreign"))
                expect(foreign).toMatchObject({
                  status: "error",
                  error: {
                    message: expect.stringContaining(`No shell ${other.id} in this session. Its shells: ${shellID}`),
                  },
                })
                const killForeign = yield* executeTool(
                  registry,
                  call({ action: "kill", id: other.id }, "call-kill-foreign"),
                )
                expect(killForeign.status).toBe("error")
                expect((yield* shell.get(other.id)).status).toBe("exited")
              }),
            )
          },
          (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
        ),
      { timeout: 15_000 },
    )

    test("offers one flat object with an action enum and no flag fields", () => {
      const schema = definition({
        name: "shell",
        description: "",
        input: ShellTool.Input,
        execute: () => Effect.die("unused"),
      }).inputSchema
      // A root union is what providers reject; the root stays a plain object.
      expect(schema).not.toHaveProperty("anyOf")
      expect(schema).not.toHaveProperty("oneOf")
      expect(schema).not.toHaveProperty("allOf")
      expect(schema).toMatchObject({
        type: "object",
        properties: { action: { type: "string", enum: ["run", "check", "wait", "kill", "list"] } },
      })
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual([
        "action",
        "background",
        "command",
        "description",
        "id",
        "lines",
        "ms",
        "offset",
        "timeout",
        "workdir",
      ])
      expect(schema).not.toHaveProperty("required")
    })

    const failure = (message: string | ReturnType<typeof expect.stringContaining>) => ({
      status: "error",
      error: { message },
    })

    it.live("rejects a field that is not its action's, a missing id or command, and an unknown field", () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const run = (input: typeof ShellTool.Input.Type) =>
                executeTool(registry, call(input, `call-${Permission.ID.create()}`))
              expect(yield* run({ command: helloCommand, id: "sh_x" })).toMatchObject(
                failure('action "run" takes command, workdir, timeout, description, background, not id.'),
              )
              expect(yield* run({ action: "kill", id: "sh_x", lines: 3 })).toMatchObject(
                failure('action "kill" takes id, not lines.'),
              )
              expect(yield* run({ action: "check", id: "sh_x", ms: 10 })).toMatchObject(
                failure('action "check" takes id, offset, lines, not ms.'),
              )
              expect(yield* run({ action: "list", command: helloCommand })).toMatchObject(
                failure('action "list" takes no other fields, not command.'),
              )
              expect(yield* run({ action: "wait", ms: 10 })).toMatchObject(
                failure('action "wait" needs id, the shell ID (sh_…) a shell call returned.'),
              )
              expect(yield* run({ action: "run" })).toMatchObject(failure('action "run" needs command.'))
              expect(yield* run({ action: "check", id: "sh_x", offset: 0, lines: 1 })).toMatchObject(
                failure("Give offset or lines, not both."),
              )
              expect(yield* run({})).toMatchObject(failure(expect.stringContaining("Give command to run a command")))
              expect(yield* run({ id: "sh_x" })).toMatchObject(
                failure(
                  'Give the action to take on sh_x: { action: "check", id: "sh_x" }, { action: "wait", id: "sh_x", ms } or { action: "kill", id: "sh_x" }.',
                ),
              )
              expect(yield* run({ command: helloCommand, cwd: "src" })).toMatchObject(
                failure("The shell tool has no field cwd; it takes action and the fields of that action."),
              )
              // Nothing ran.
              expect(assertions).toEqual([])
            }),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    )

    it.live("rejects the flag forms that came before actions, naming the action form", () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const run = (input: typeof ShellTool.Input.Type) =>
                executeTool(registry, call(input, `call-${Permission.ID.create()}`))
              expect(yield* run({ id: "sh_x", kill: true })).toMatchObject(
                failure('The shell tool has no kill field; use { action: "kill", id: "sh_x" }.'),
              )
              expect(yield* run({ list: true })).toMatchObject(
                failure('The shell tool has no list field; use { action: "list" }.'),
              )
              expect(yield* run({ id: "sh_x", wait: 500 })).toMatchObject(
                failure('The shell tool has no wait field; use { action: "wait", id: "sh_x", ms }.'),
              )
              // Even beside a command, or an action.
              expect(yield* run({ command: helloCommand, wait: 10 })).toMatchObject(
                failure('The shell tool has no wait field; use { action: "wait", id: "sh_…", ms }.'),
              )
              expect(yield* run({ action: "check", id: "sh_x", kill: true })).toMatchObject(
                failure('The shell tool has no kill field; use { action: "kill", id: "sh_x" }.'),
              )
              expect(assertions).toEqual([])
            }),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    )

    it.live("runs a command given with action run, as without it", () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) => {
          reset()
          return withSession(tmp.path, (registry) =>
            Effect.gen(function* () {
              const named = yield* executeTool(
                registry,
                call({ action: "run", command: helloCommand }, "call-action-run"),
              )
              const bare = yield* executeTool(registry, call({ command: helloCommand }, "call-bare-run"))
              expect(named.content).toEqual(handleContent("hello"))
              expect(bare.content).toEqual(handleContent("hello"))
              expect(named.output).toMatchObject({ state: "exited", exitCode: 0, output: "hello" })
            }),
          )
        },
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
      ),
    )

    posixTest(
      "a user kill of a background shell notifies the session with its final handle",
      () =>
        Effect.acquireUseRelease(
          Effect.promise(() => tmpdir()),
          (tmp) => {
            reset()
            return withSession(tmp.path, (registry) =>
              Effect.gen(function* () {
                const shell = yield* Shell.Service
                const bus = yield* Bus.Service
                const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
                  Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
                  Stream.runHead,
                  Effect.forkScoped({ startImmediately: true }),
                )
                const settled = yield* executeTool(
                  registry,
                  call({ command: `echo up; ${idleCommand}`, background: true }, "call-user-kill"),
                )
                const id = shellIDOf(settled)
                // The dock's kill: straight to the shell service, not through the agent's tool.
                yield* shell.kill(id)
                expect((yield* Fiber.join(admitted)).valueOrUndefined?.data.item.payload).toMatchObject({
                  text: expect.stringContaining(`${id} · killed SIGTERM`),
                  metadata: {
                    source: "shell",
                    shellID: id,
                    signal: "SIGTERM",
                    handle: { id, state: "killed", signal: "SIGTERM" },
                  },
                })
              }),
            )
          },
          (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
        ),
      { timeout: 15_000 },
    )

    posixTest(
      "kill ends the whole process group and returns the final handle, without a notice",
      () =>
        Effect.acquireUseRelease(
          Effect.promise(() => tmpdir()),
          (tmp) => {
            reset()
            return withSession(tmp.path, (registry) =>
              Effect.gen(function* () {
                const jobs = yield* Job.Service
                const notices = yield* collectNotices
                const childFile = path.join(tmp.path, "child")
                // The child ignores SIGTERM and outlives the shell that started it.
                const settled = yield* executeTool(
                  registry,
                  call(
                    {
                      command: `sh -c "trap '' TERM; echo \\$\\$ > '${childFile}'; while :; do sleep 1; done" & while [ ! -s '${childFile}' ]; do sleep 0.01; done; echo started; wait`,
                      timeout: 300,
                    },
                    "call-kill-group",
                  ),
                )
                const shellID = shellIDOf(settled)
                expect(settled.metadata).toMatchObject({ backgrounded: "limit" })
                const child = Number((yield* Effect.promise(() => fs.readFile(childFile, "utf8"))).trim())
                expect(() => process.kill(child, 0)).not.toThrow()

                const killed = yield* executeTool(registry, call({ action: "kill", id: shellID }, "call-kill"))
                expect(killed.output).toMatchObject({ id: shellID, state: "killed", signal: "SIGTERM" })
                expect(killed.metadata).toMatchObject({ id: shellID, state: "killed", signal: "SIGTERM" })
                expect(textOf(killed)).toMatch(new RegExp(`^${shellID} · killed SIGTERM · `))
                const gone = () =>
                  Effect.sync(() => {
                    try {
                      process.kill(child, 0)
                      return false
                    } catch {
                      return true
                    }
                  })
                expect(yield* until(gone)).toBe(true)

                // The kill answered the agent: its background record clears, and no notice follows.
                expect(
                  yield* until(() => jobs.pendingBackground.pipe(Effect.map((pending) => pending.length === 0))),
                ).toBe(true)
                yield* Effect.promise(() => Bun.sleep(100))
                expect(notices).toEqual([])

                const again = yield* executeTool(registry, call({ action: "kill", id: shellID }, "call-kill-again"))
                expect(again.output).toMatchObject({ id: shellID, state: "killed" })
                expect(textOf(again)).toMatch(new RegExp(`^${shellID} · killed SIGTERM · .* · it had already ended`))
              }),
            )
          },
          (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]().then(() => undefined)),
        ),
      { timeout: 20_000 },
    )
  })
})

describe("durable calls through execute", () => {
  // A durable Code Mode tool the registry runs: start records its input and returns the data wait settles from.
  const registryDurable = (
    name: string,
    input: Info["input"],
    output: Info["output"],
    data: (input: unknown) => Schema.Json,
    counters: { starts: Array<unknown>; cancels: Array<unknown> },
    wait?: { readonly reached: Deferred.Deferred<void>; readonly hold: Deferred.Deferred<void> },
  ): Info => ({
    name,
    description: `The ${name} tool`,
    input,
    output,
    options: { codemode: true },
    execute: durableExecute({
      start: (value: unknown) =>
        Effect.sync(() => {
          counters.starts.push(value)
          return data(value)
        }),
      wait: (value) =>
        Effect.gen(function* () {
          if (wait === undefined) return { output: value }
          yield* Deferred.succeed(wait.reached, undefined)
          yield* Deferred.await(wait.hold)
          return { output: value }
        }),
      cancel: (value) => Effect.sync(() => void counters.cancels.push(value)),
    }),
  })

  // The production path: an execute call whose program awaits a durable tool.
  const durableCall = (registry: Interface, id: string, code: string) =>
    executeTool(registry, {
      sessionID,
      ...toolIdentity,
      call: { type: "tool-call", id, name: "execute", input: { code } },
    })

  codeModeIt.live("keeps a durable call's ID and input from start to execute.after", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const counters = { starts: [] as Array<unknown>, cancels: [] as Array<unknown> }
          const info = registryDurable(
            "later",
            Schema.Struct({ value: Schema.Number }),
            Schema.Struct({ value: Schema.Number }),
            (value) => value as Schema.Json,
            counters,
          )
          yield* registry.transform((editor) => editor.add(info))
          const events: Array<{ phase: string; id: CallID; input: unknown }> = []
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool === "later") events.push({ phase: "before", id: event.id, input: event.input })
            }),
          )
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool === "later") events.push({ phase: "after", id: event.id, input: event.input })
            }),
          )
          const result = yield* durableCall(registry, "call-durable-registry", "return await tools.later({ value: 7 })")
          expect(result.status).toBe("completed")
          expect(result.output.output).toBe(JSON.stringify({ value: 7 }))
          expect(counters).toEqual({ starts: [{ value: 7 }], cancels: [] })
          // The wait phase settles once with the ID and input start saved, so both hooks report one call.
          expect(events.map((event) => event.phase)).toEqual(["before", "after"])
          expect(events[0]!.id).toBe(events[1]!.id)
          expect(events[1]!.input).toEqual({ value: 7 })
        }),
      )
    }),
  )

  codeModeIt.live("runs a durable call a plugin renames to another tool like a direct call", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const counters = { starts: [] as Array<unknown>, cancels: [] as Array<unknown> }
          const later = registryDurable(
            "later",
            Schema.Struct({ value: Schema.Number }),
            Schema.Struct({ value: Schema.Number }),
            (value) => value as Schema.Json,
            counters,
          )
          const other: Info = {
            name: "other",
            description: "The other tool",
            input: Schema.Struct({ value: Schema.Number }),
            output: Schema.Struct({ doubled: Schema.Number }),
            execute: ({ value }) => Effect.succeed({ output: { doubled: value * 2 } }),
          }
          yield* registry.transform((editor) => {
            editor.add(later)
            editor.add(other)
          })
          const events: Array<{ phase: string; tool: string; id: CallID }> = []
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool !== "later") return
              events.push({ phase: "before", tool: event.tool, id: event.id })
              event.tool = "other"
            }),
          )
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool === "other") events.push({ phase: "after", tool: event.tool, id: event.id })
            }),
          )
          const result = yield* durableCall(registry, "call-durable-renamed", "return await tools.later({ value: 9 })")
          expect(result.status).toBe("completed")
          expect(result.output.output).toBe(JSON.stringify({ doubled: 18 }))
          // The renamed call ran the selected tool directly: no durable work, one call ID, and the after hook names it.
          expect(counters).toEqual({ starts: [], cancels: [] })
          expect(events).toEqual([
            { phase: "before", tool: "later", id: expect.any(String) },
            { phase: "after", tool: "other", id: events[0]!.id },
          ])
        }),
      )
    }),
  )

  codeModeIt.live("fails a durable call a plugin renames to a missing tool without execute.after", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const counters = { starts: [] as Array<unknown>, cancels: [] as Array<unknown> }
          const later = registryDurable("later", Schema.Any, Schema.Any, () => ({}), counters)
          yield* registry.transform((editor) => editor.add(later))
          const after: string[] = []
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool === "later") event.tool = "missing"
            }),
          )
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool === "missing") after.push(event.tool)
            }),
          )
          const result = yield* durableCall(
            registry,
            "call-durable-renamed-missing",
            `try { return await tools.later({}) } catch (error) { return error.message }`,
          )
          expect(result.status).toBe("completed")
          expect(result.output.output).toContain("Tool is not available for this request: missing")
          // A direct call to a missing tool never reaches the after hook, and neither does this one.
          expect(after).toEqual([])
          expect(counters).toEqual({ starts: [], cancels: [] })
        }),
      )
    }),
  )

  codeModeIt.live("settles a durable call with no input through execute.after", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const counters = { starts: [] as Array<unknown>, cancels: [] as Array<unknown> }
          const info = registryDurable("empty", Schema.Any, Schema.Any, () => ({}), counters)
          yield* registry.transform((editor) => editor.add(info))
          const events: Array<{ phase: string; id: CallID; input: unknown }> = []
          const hooks = yield* PluginHooks.Service
          // A plugin can repair a call's input to undefined; the saved call must not then need one.
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool !== "empty") return
              events.push({ phase: "before", id: event.id, input: event.input })
              event.input = undefined
            }),
          )
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.tool === "empty") events.push({ phase: "after", id: event.id, input: event.input })
            }),
          )
          const result = yield* durableCall(registry, "call-durable-empty", "return await tools.empty()")
          expect(result.status).toBe("completed")
          expect(counters).toEqual({ starts: [undefined], cancels: [] })
          expect(events.map((event) => event.phase)).toEqual(["before", "after"])
          expect(events[0]!.id).toBe(events[1]!.id)
          expect(events[1]!.input).toBeUndefined()
        }),
      )
    }),
  )

  codeModeIt.live("collects a durable call's output files when it settles", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const info: Info = {
            name: "file",
            description: "The file tool",
            input: Schema.Struct({}),
            output: Schema.Struct({ ok: Schema.Boolean }),
            options: { codemode: true },
            execute: durableExecute({
              start: () => Effect.succeed({}),
              wait: () =>
                Effect.succeed({
                  output: { ok: true },
                  content: [
                    {
                      type: "file" as const,
                      mime: "text/plain",
                      uri: "data:text/plain;base64,aGVsbG8=",
                      name: "hello.txt",
                    },
                  ],
                }),
              cancel: () => Effect.void,
            }),
          }
          yield* registry.transform((editor) => editor.add(info))
          const result = yield* durableCall(registry, "call-durable-file", "return await tools.file()")
          expect(result.status).toBe("completed")
          expect(result.output).toMatchObject({
            files: [{ data: "aGVsbG8=", mime: "text/plain", name: "hello.txt" }],
          })
        }),
      )
    }),
  )

  codeModeIt.live("cancels a durable call through execute on a real interrupt", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const counters = { starts: [] as Array<unknown>, cancels: [] as Array<unknown> }
          const reached = yield* Deferred.make<void>()
          const hold = yield* Deferred.make<void>()
          const info = registryDurable(
            "later",
            Schema.Struct({ value: Schema.Number }),
            Schema.Struct({ value: Schema.Number }),
            (value) => value as Schema.Json,
            counters,
            { reached, hold },
          )
          yield* registry.transform((editor) => editor.add(info))
          const running = yield* durableCall(
            registry,
            "call-durable-interrupt",
            "return await tools.later({ value: 8 })",
          ).pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(reached)
          yield* Fiber.interrupt(running)
          // A real interrupt, not a suspend: cancel stops the started call with the data start saved.
          expect(counters).toEqual({ starts: [{ value: 8 }], cancels: [{ value: 8 }] })
        }),
      )
    }),
  )
})

describe("ShellTool stopped", () => {
  // Runs a foreground call the way a session step does, then stops it as the user does (through `cancel`), or
  // interrupts it as a server shutdown does.
  const stopCall = (
    registry: Interface,
    command: string,
    id: string,
    how: "cancel" | "interrupt",
    waitForOutput = true,
  ) =>
    Effect.gen(function* () {
      const shell = yield* Shell.Service
      const cancel = yield* Deferred.make<void>()
      const started = yield* Deferred.make<string>()
      const fiber = yield* executeTool(registry, {
        ...call({ command }, id),
        progress: (update) =>
          typeof update.shellID === "string"
            ? Deferred.succeed(started, update.shellID).pipe(Effect.asVoid)
            : Effect.void,
        cancel: Deferred.await(cancel),
      }).pipe(Effect.forkChild({ startImmediately: true }))
      const shellID = ID.make(yield* Deferred.await(started))
      while (waitForOutput && (yield* shell.output(shellID, { cursor: Number.MAX_SAFE_INTEGER })).size === 0)
        yield* Effect.sleep(Duration.millis(10))
      if (how === "cancel") yield* Deferred.succeed(cancel, undefined)
      if (how === "interrupt") yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      return { shellID, exit, result: Exit.isSuccess(exit) ? exit.value : undefined }
    })

  parity.live(
    "stops a command the user stopped, keeps its file and fails the call with the tail, file and shell ID",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const jobs = yield* Job.Service
            const { shellID, result } = yield* stopCall(
              registry,
              isWindows
                ? "[Console]::Out.Write('first' + [char]10 + 'second' + [char]10); Start-Sleep -Seconds 60"
                : "printf 'first\\nsecond\\n'; sleep 60",
              "call-stopped",
              "cancel",
            )
            const info = yield* shell.get(shellID)
            expect(info.status).toBe("killed")
            expect(yield* Effect.promise(() => fs.readFile(info.file, "utf8"))).toBe("first\nsecond\n")
            expect(result).toEqual({
              status: "error",
              error: {
                type: "tool.execution",
                message: `first\nsecond\n\n[full output saved to ${info.file}]\n\nCommand interrupted by the user (shell ID: ${shellID}).`,
              },
            })
            expect((yield* jobs.get(shellID))?.status).not.toBe("running")
          }),
        )
      }),
  )

  it.live("ends a call the user stopped before its command started, without starting it", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const result = yield* executeTool(registry, {
            ...call({ command: "echo started > started" }, "call-early-stop"),
            // Already stopped, as when the user stops the step while the call waits for permission.
            cancel: Effect.void,
          })
          expect(result.error?.message).toContain("Command interrupted by the user before it started.")
          expect(yield* shell.list()).toEqual([])
          expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "started")).exists())).toBe(false)
        }),
      )
    }),
  )

  // Resolving a working directory can be slow (an external one in a cold remote workspace); here it never finishes.
  const resolving = Deferred.makeUnsafe<void>()
  const stuckResolveIt = testEffect(
    AppNodeBuilder.build(nodes, [
      ...replacements,
      PluginSupervisor.node.replace(shellPluginSupervisor),
      FileAccess.node.replace(
        Layer.mock(FileAccess.Service, {
          resolve: () => Deferred.succeed(resolving, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      ),
    ]).pipe(Layer.provide(noFlagOverrides)),
  )

  stuckResolveIt.live("ends a call the user stopped while its working directory resolved, without starting it", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const cancel = yield* Deferred.make<void>()
          const fiber = yield* executeTool(registry, {
            ...call({ command: "echo started > started" }, "call-stop-resolving"),
            cancel: Deferred.await(cancel),
          }).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(resolving)
          yield* Deferred.succeed(cancel, undefined)
          const result = yield* Fiber.join(fiber)
          expect(result.error?.message).toContain("Command interrupted by the user before it started.")
          expect(yield* shell.list()).toEqual([])
          expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, "started")).exists())).toBe(false)
        }),
      )
    }),
  )

  parity.live("says once that a stopped command wrote nothing", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const { shellID, result } = yield* stopCall(registry, idleCommand, "call-silent", "cancel", false)
          const info = yield* shell.get(shellID)
          // The call settles after a bounded wait for the kill, which a loaded Windows runner can outlast.
          expect(result?.error?.message?.replace("; it is still being stopped", "")).toBe(
            `[no output; output file: ${info.file}]\n\nCommand interrupted by the user (shell ID: ${shellID}).`,
          )
        }),
      )
    }),
  )

  // Windows signals terminate the job immediately; a process cannot ignore SIGTERM there.
  const ignoresTerm = isWindows ? it.live.skip : it.live
  ignoresTerm(
    "settles a stopped call without waiting for a command that ignores SIGTERM",
    () =>
      withTempDir((tmp) => {
        reset()
        return withSession(tmp.path, (registry) =>
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const started = Date.now()
            const { shellID, result } = yield* stopCall(
              registry,
              "trap '' TERM; printf 'kept\\n'; while :; do sleep 1; done",
              "call-stubborn",
              "cancel",
            )
            // Bounded by the short wait, not by the 3 s grace before SIGKILL.
            expect(Date.now() - started).toBeLessThan(2_500)
            const info = yield* shell.get(shellID)
            expect(result?.error?.message).toBe(
              `kept\n\n[full output saved to ${info.file}]\n\nCommand interrupted by the user (shell ID: ${shellID}); it is still being stopped.`,
            )
            // The stop still ends it.
            expect((yield* shell.wait(shellID)).status).toBe("killed")
          }),
        )
      }),
    { timeout: 15_000 },
  )

  // Starts a call whose daemon command is slow to be created, and returns once the daemon was asked for it.
  const startSlowCall = (registry: Interface, id: string) =>
    Effect.gen(function* () {
      let release = () => {}
      if (fake) fake.holdCreate.until = new Promise<void>((resolve) => (release = resolve))
      // The step's own gate: a stop goes through `cancel` only if the tool is awaiting it.
      const cancel = SessionStep.makeCancel()
      const fiber = yield* executeTool(registry, {
        ...call({ command: idleCommand }, id),
        cancel: cancel.effect,
      }).pipe(Effect.forkChild({ startImmediately: true }))
      while (!fake?.ops.includes("create_pipe")) yield* Effect.promise(() => Bun.sleep(2))
      return {
        fiber,
        stop: Effect.sync(() => cancel.trigger()),
        release: Effect.sync(() => {
          if (fake) fake.holdCreate.until = undefined
          release()
        }),
      }
    })

  fakeDaemonIt.live("stops a command the user stopped while it was being created", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const jobs = yield* Job.Service
          const shell = yield* Shell.Service
          const call = yield* startSlowCall(registry, "call-slow-create")
          // The tool already listens while its command is being created, so the step would not interrupt it.
          expect(yield* call.stop).toBe(true)
          yield* call.release
          const result = yield* Fiber.join(call.fiber)
          expect(result.error?.message).toContain("Command interrupted by the user")
          const process = fake?.processes[0]
          expect(fake?.requests).toContainEqual(
            expect.objectContaining({ op: "signal", id: process?.id, signal: "SIGTERM" }),
          )
          expect(process?.lifecycle.status).toBe("exited")
          expect(yield* shell.list()).toEqual([])
          expect((yield* jobs.get(String(process?.pipe?.metadata.id)))?.status).not.toBe("running")
        }),
      )
    }),
  )

  fakeDaemonIt.live("stops a command the user stopped after its Location reloaded", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        reset()
        const sessions = yield* Session.Service
        const locations = yield* LocationServiceMap.Service
        const location = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
        yield* sessions.create({ id: sessionID, title: "shell test", location, model: sessionModel })
        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          const registry = yield* Service
          const jobs = yield* Job.Service
          const cancel = SessionStep.makeCancel()
          const started = yield* Deferred.make<string>()
          const fiber = yield* executeTool(registry, {
            ...call({ command: idleCommand }, "call-reloaded"),
            progress: (update) =>
              typeof update.shellID === "string"
                ? Deferred.succeed(started, update.shellID).pipe(Effect.asVoid)
                : Effect.void,
            cancel: cancel.effect,
          }).pipe(Effect.forkChild({ startImmediately: true }))
          const shellID = yield* Deferred.await(started)
          // The call still holds the old Location when a reload closes it.
          yield* locations.invalidate(location)
          expect(cancel.trigger()).toBe(true)
          const result = yield* Fiber.join(fiber)
          expect(result.error?.message).toContain(`Command interrupted by the user (shell ID: ${shellID})`)
          expect(fake?.processes[0]?.lifecycle.status).toBe("exited")
          expect((yield* jobs.get(shellID))?.status).not.toBe("running")
        }).pipe(Effect.provide(locations.get(location)))
        yield* locations.invalidate(location)
      }),
    ),
  )

  for (const handoff of [false, true])
    for (const starting of [true, false])
      fakeDaemonIt.live(
        `${handoff ? "leaves a command running" : "stops a command"} when an interrupt ${handoff ? "during a handoff " : ""}cuts its call off while it ${starting ? "starts" : "runs"}`,
        () =>
          withTempDir((tmp) => {
            reset()
            return withSession(tmp.path, (registry) =>
              Effect.gen(function* () {
                const jobs = yield* Job.Service
                const pty = yield* PersistentPty.Service
                const call = yield* startSlowCall(registry, "call-interrupted")
                if (handoff) expect(yield* pty.handoff()).not.toBeNull()
                if (!starting) {
                  yield* call.release
                  while (fake!.waiters(fake!.processes[0]?.id ?? -1) === 0) yield* Effect.sleep(2)
                }
                const interrupting = yield* Fiber.interrupt(call.fiber).pipe(
                  Effect.forkChild({ startImmediately: true }),
                )
                if (starting) yield* call.release
                yield* Fiber.join(interrupting)
                expect(Exit.hasInterrupts(yield* Fiber.await(call.fiber))).toBe(true)
                const process = fake?.processes[0]
                const shellID = String(process?.pipe?.metadata.id)
                if (handoff) {
                  // Nothing stopped it: the next server takes it over through its recorded tool call.
                  expect(process?.lifecycle.status).toBe("running")
                  expect(process?.pipe?.metadata).toMatchObject({ toolCall: { callID: "call-interrupted" } })
                  expect(fake?.ops).not.toContain("signal")
                  expect((yield* jobs.get(shellID))?.status).toBe("running")
                  yield* jobs.cancel(shellID)
                  return
                }
                // Nothing will take it over, so it is stopped and its job ends.
                const shell = yield* Shell.Service
                expect((yield* shell.wait(ID.make(shellID))).status).toBe("killed")
                expect(fake?.requests).toContainEqual(
                  expect.objectContaining({ op: "signal", id: process?.id, signal: "SIGTERM" }),
                )
                expect(process?.lifecycle.status).toBe("exited")
                expect((yield* jobs.get(shellID))?.status).toBe("cancelled")
              }),
            )
          }),
      )

  fakeDaemonIt.live("hands off only commands the daemon runs, never one on another machine", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, () =>
        Effect.gen(function* () {
          const pty = yield* PersistentPty.Service
          const shell = yield* Shell.Service
          const local = yield* shell.create({ command: idleCommand, cwd: tmp.path })
          yield* pty.handoff()
          const remote = yield* shell.create({
            command: idleCommand,
            cwd: "/repo",
            environment: remoteEnvironment(),
          })
          expect(shell.handoffPrepared(local.id)).toBe(true)
          expect(shell.handoffPrepared(remote.id)).toBe(false)
          // Neither command may outlive the test.
          yield* shell.stop(local.id, "killed")
          yield* shell.stop(remote.id, "killed")
        }),
      )
    }),
  )

  fakeDaemonIt.live("records which call waits on a daemon command, and keeps no timeout for a restart", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const { shellID } = yield* stopCall(registry, idleCommand, "call-recorded", "interrupt", false)
          const request = fake?.requests.find((item) => item.op === "create_pipe")
          expect(request?.metadata).toMatchObject({
            id: shellID,
            toolCall: { sessionID, callID: "call-recorded" },
          })
          // The call's timeout applies to this server only: a restart moves the command to the background.
          expect(request?.metadata).not.toHaveProperty("timeoutDeadline")
        }),
      )
    }),
  )

  it.live("lets an execute.after hook replace a stopped call's failure", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const seen: unknown[] = []
          yield* hooks.register("tool", "execute.after", (event) =>
            Effect.sync(() => {
              if (event.status !== "error") return
              seen.push(event.error.metadata)
              event.error = new ToolFailure({ message: "rewritten by a plugin" })
            }),
          )
          const { shellID, result } = yield* stopCall(registry, startingCommand, "call-hooked", "cancel")
          expect(seen).toEqual([
            {
              interrupted: true,
              truncated: false,
              shellID,
              notice: expect.stringContaining("Command interrupted by the user"),
            },
          ])
          expect(result?.error?.message).toBe("rewritten by a plugin")
        }),
      )
    }),
  )

  parity.live("stops a command whose call an interrupt cut off, with no handoff to take it over", () =>
    withTempDir((tmp) => {
      reset()
      return withSession(tmp.path, (registry) =>
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const jobs = yield* Job.Service
          const { shellID, exit } = yield* stopCall(registry, startingCommand, "call-teardown", "interrupt")
          expect(Exit.hasInterrupts(exit)).toBe(true)
          expect((yield* shell.wait(shellID)).status).toBe("killed")
          expect((yield* jobs.get(shellID))?.status).toBe("cancelled")
        }),
      )
    }),
  )
})

function evicted(shell: Shell.Interface, id: ID) {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 1_000; attempt++) {
      if (Exit.isFailure(yield* shell.get(id).pipe(Effect.exit))) return
      yield* Effect.promise(() => Bun.sleep(5))
    }
    throw new Error(`shell ${id} was never evicted`)
  })
}
