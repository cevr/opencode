import type { KeymapActive, KeymapCommand, KeymapLayer, KeymapPending } from "@opencode/plugin/tui/context"
import { InputRenderable, TextareaRenderable, type KeyEvent, type Renderable } from "@opentui/core"
import {
  stringifyKeyStroke,
  type Binding,
  type CommandContext,
  type KeyLike,
  type KeySequencePart,
} from "@opentui/keymap"
import {
  createTextareaBindings,
  registerBackspacePopsPendingSequence,
  registerBaseLayoutFallback,
  registerCommaBindings,
  registerEditBufferCommands,
  registerEscapeClearsPendingSequence,
  registerLeader,
  registerTextareaMappingSuspension,
} from "@opentui/keymap/addons/opentui"
import { formatCommandBindings, formatKeySequence } from "@opentui/keymap/extras"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { KeymapProvider, reactiveMatcherFromSignal, useBindings } from "@opentui/keymap/solid"
import { useRenderer } from "@opentui/solid"
import {
  createComputed,
  createContext,
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
  useContext,
  type Accessor,
  type ParentProps,
} from "solid-js"
import { useConfig } from "../config"
import { TuiKeybind } from "../config/keybind"
import { resolveInteractivity, useInteractivity } from "./interactivity"

declare module "@opentui/keymap" {
  interface Command {
    opencode?: KeymapCommand
    slash?: {
      name: string
      aliases?: string[]
      arguments?: true
    }
  }
}

const MODE = { key: "opencode.mode", base: "base" } as const

type OpenTuiKeymap = Parameters<typeof KeymapProvider>[0]["keymap"]
type Mode = ReturnType<typeof createMode>
type KeymapConfig = {
  readonly keybinds: {
    get(command: string): readonly Binding<Renderable, KeyEvent>[]
  }
  readonly leader?: { readonly timeout: number }
  readonly leader_timeout?: number
}

export const COMMAND_PALETTE_COMMAND = "command.palette.show"

// What a keymap whose host is gone throws; a view keeps its last value then.
const DESTROYED = "Cannot use a keymap after its host was destroyed"

const Context = createContext<{
  readonly keymap: OpenTuiKeymap
  readonly config: KeymapConfig
  readonly mode: Mode
  readonly dispatch: (id: string, input?: string) => void
  readonly input: (id: string) => string | undefined
  readonly view: <T>(name: string, selector: (keymap: OpenTuiKeymap) => T) => Accessor<T>
}>()

function Provider(props: ParentProps<{ config?: KeymapConfig }>) {
  const renderer = useRenderer()
  const config: KeymapConfig = props.config ?? useConfig().data
  const keymap = createDefaultOpenTuiKeymap(renderer)
  const mode = createMode(keymap)
  let invocation: { readonly id: string; readonly input?: string } | undefined
  const dispatch = (id: string, input?: string) => {
    const previous = invocation
    invocation = { id, input }
    try {
      keymap.dispatchCommand(id)
    } finally {
      invocation = previous
    }
  }
  const dispose = [
    registerCommaBindings(keymap),
    keymap.appendBindingExpander((context) => {
      const key = Object.entries({ enter: "return", esc: "escape", pgdown: "pagedown", pgup: "pageup" }).reduce(
        (result, [alias, value]) =>
          result.replace(new RegExp(`(^|[+,\\s>])${alias}(?=$|[+,\\s<])`, "gi"), `$1${value}`),
        context.input,
      )
      if (key === context.input) return
      return [{ key, displays: context.displays }]
    }),
    registerBaseLayoutFallback(keymap),
    registerEscapeClearsPendingSequence(keymap),
    registerBackspacePopsPendingSequence(keymap),
    registerEditBufferCommands(keymap, renderer),
    registerTextareaMappingSuspension(keymap, renderer),
  ]
  const leader = config.keybinds.get("leader")?.[0]?.key
  if (leader) {
    dispose.push(
      registerLeader(keymap, { trigger: leader, name: "leader" }),
      registerLeaderTimeout(
        keymap,
        leader,
        config.leader?.timeout ?? ("leader_timeout" in config ? config.leader_timeout : undefined) ?? 2000,
      ),
      // A leader sequence with no reachable command must not type its last key into the focused input.
      keymap.intercept("key:after", (context) => {
        if (context.reason === "sequence-miss" && context.sequence[0]?.tokenName === "leader") context.consume()
      }),
    )
  }
  onCleanup(() => {
    dispose.reverse().forEach((item) => item())
    mode.dispose()
  })
  // Views of the keymap's state (shortcuts, commands, pending and active keys), one of each for the
  // whole app, made on first use: every change to the keymap recomputes each view once, not once
  // per component that reads it (a footer per assistant message, each plugin's API).
  const owner = getOwner()
  const [version, setVersion] = createSignal(0)
  onCleanup(keymap.on("state", () => setVersion((value) => value + 1)))
  const views = new Map<string, Accessor<unknown>>()
  const view = <T,>(name: string, selector: (keymap: OpenTuiKeymap) => T): Accessor<T> => {
    const found = views.get(name)
    if (found) return found as Accessor<T>
    const made = runWithOwner(owner, () =>
      createMemo<T | undefined>((previous) => {
        version()
        try {
          return selector(keymap)
        } catch (error) {
          if (previous !== undefined && error instanceof Error && error.message === DESTROYED) return previous
          throw error
        }
      }),
    ) as Accessor<T>
    views.set(name, made)
    return made
  }
  return (
    <KeymapProvider keymap={keymap}>
      <Context.Provider
        value={{
          keymap,
          config,
          mode,
          dispatch,
          input: (id) => (invocation?.id === id ? invocation.input : undefined),
          view,
        }}
      >
        <TextareaBindings />
        {props.children}
      </Context.Provider>
    </KeymapProvider>
  )
}

function TextareaBindings() {
  const renderer = useRenderer()
  const config = useValue().config
  useBindings(() => ({
    enabled: () => {
      const editor = renderer.currentFocusedEditor
      return editor instanceof TextareaRenderable && !(editor instanceof InputRenderable)
    },
    // opentui 0.9.12 types createTextareaBindings' overrides as Binding<object, KeymapEvent>; the host's are Renderable ones.
    bindings: createTextareaBindings(
      [
        "input.move.left",
        "input.move.right",
        "input.move.up",
        "input.move.down",
        "input.select.left",
        "input.select.right",
        "input.select.up",
        "input.select.down",
        "input.line.home",
        "input.line.end",
        "input.select.line.home",
        "input.select.line.end",
        "input.visual.line.home",
        "input.visual.line.end",
        "input.select.visual.line.home",
        "input.select.visual.line.end",
        "input.buffer.home",
        "input.buffer.end",
        "input.select.buffer.home",
        "input.select.buffer.end",
        "input.delete.line",
        "input.delete.to.line.end",
        "input.delete.to.line.start",
        "input.backspace",
        "input.delete",
        "input.newline",
        "input.undo",
        "input.redo",
        "input.word.forward",
        "input.word.backward",
        "input.select.word.forward",
        "input.select.word.backward",
        "input.delete.word.forward",
        "input.delete.word.backward",
        "input.select.all",
        "input.submit",
      ].flatMap((command) => config.keybinds.get(command)) as unknown as readonly Binding[],
    ),
  }))
  return null
}

export type { KeymapCommand, KeymapLayer } from "@opencode/plugin/tui/context"

export interface Keymap {
  /** Dispatches a reachable command by ID. */
  dispatch(id: string, input?: string): void
  /** Controls mutually exclusive OpenCode input modes. */
  readonly mode: {
    /** Returns the active mode. */
    current(): string
    /** Pushes a mode until the returned cleanup is called. The mode only claims input while `active` is true. */
    push(mode: string, active?: Accessor<boolean>): () => void
  }
  /** Registers a low-level keymap interceptor. */
  intercept: OpenTuiKeymap["intercept"]
  /** Returns whether an event matches the configured leader key. */
  isLeader(event: KeyEvent): boolean
}

function use(): Keymap {
  const value = useValue()
  const enabled = useInteractivity()
  const leader = value.config.keybinds.get("leader")?.[0]?.key
  const isLeader = leader ? value.keymap.createKeyMatcher(leader) : () => false
  return {
    dispatch(id, input) {
      value.dispatch(id, input)
    },
    mode: {
      current: value.mode.current,
      push: (mode, active) => {
        const interactive = resolveInteractivity(enabled)
        return value.mode.push(mode, active ? () => interactive() && active() : interactive)
      },
    },
    intercept: value.keymap.intercept.bind(value.keymap),
    isLeader,
  }
}

function createLayer(input: () => KeymapLayer) {
  const value = useValue()
  const enabled = useInteractivity()
  // The keymap rebuilds a re-registered layer when a command's `opencode` object is new,
  // so each command keeps one object while its data is unchanged.
  const stable = new Map<string, KeymapCommand & { readonly id: string }>()
  // The layer's switch goes to the keymap as a reactive matcher: interactivity, or a layer's own
  // `enabled` accessor, turning it on or off notifies the keymap without registering the layer
  // again, which would rebuild its commands and every view of the active keys (tens of ms for
  // the prompt's layers, on each form, dialog or run that starts or ends).
  const switchOf = (own: KeymapLayer["enabled"]) => {
    if (own === false) return false
    return reactiveMatcherFromSignal(typeof own === "function" ? () => enabled() && own() : enabled)
  }
  useBindings(() => {
    const layer = input()
    const { commands, bindings, mode, ...options } = layer
    const grouped = groupCommands(commands)
    return {
      ...options,
      enabled: switchOf(options.enabled),
      ...(mode === "global" ? {} : { mode: mode ?? MODE.base }),
      commands: grouped.named.map((command) => {
        const previous = stable.get(command.id)
        if (previous && sameData(previous, command))
          Object.assign(
            previous,
            Object.fromEntries(Object.entries(command).filter(([, value]) => typeof value === "function")),
          )
        else stable.set(command.id, command)
        const kept = stable.get(command.id)!
        const { id, description, group, palette, bind, run, ...definition } = kept
        return {
          ...definition,
          // A command's own accessor, reactive as the layer's: it reads the latest closure.
          ...(typeof kept.enabled === "function"
            ? { enabled: reactiveMatcherFromSignal(() => (kept.enabled as () => boolean)()) }
            : {}),
          name: id,
          opencode: kept,
          run: (context: CommandContext<Renderable, KeyEvent>) => run(value.input(id), context.event),
          ...(description === undefined ? {} : { desc: description }),
          ...(group === undefined ? {} : { category: group }),
          ...(palette === undefined ? {} : { namespace: "palette" }),
        }
      }),
      bindings: [
        ...grouped.inline.map((command) => ({
          key: command.bind,
          cmd: () => {
            if (command.enabled === false) return false
            if (typeof command.enabled === "function" && !command.enabled()) return false
            return command.run()
          },
          ...(command.title === undefined && command.description === undefined
            ? {}
            : { desc: command.title ?? command.description }),
          ...(command.group === undefined ? {} : { group: command.group }),
        })),
        ...grouped.named.flatMap((command) => {
          if (command.bind === false) return []
          const configured = value.config.keybinds.get(command.id)
          if (configured.length) return configured
          if (typeof command.bind !== "string") return []
          return [{ key: command.bind, cmd: command.id }]
        }),
        ...(bindings ?? []).flatMap((id) => value.config.keybinds.get(id)),
      ],
    }
  })
}

// Compares data fields only; functions are new closures on every run and take the latest by assignment.
function sameData(previous: KeymapCommand, next: KeymapCommand) {
  const keys = Object.keys(next) as (keyof KeymapCommand)[]
  return (
    keys.length === Object.keys(previous).length &&
    keys.every((key) =>
      typeof next[key] === "function"
        ? typeof previous[key] === "function"
        : Object.hasOwn(previous, key) && sameValue(previous[key], next[key]),
    )
  )
}

// Layers write `slash` inline, so its objects and arrays compare by their fields.
function sameValue(previous: unknown, next: unknown): boolean {
  if (Object.is(previous, next)) return true
  if (typeof previous !== "object" || typeof next !== "object" || previous === null || next === null) return false
  if (Array.isArray(previous) !== Array.isArray(next)) return false
  const before = previous as Record<string, unknown>
  const after = next as Record<string, unknown>
  const keys = Object.keys(after)
  return (
    keys.length === Object.keys(before).length &&
    keys.every((key) => Object.hasOwn(before, key) && sameValue(before[key], after[key]))
  )
}

function groupCommands(commands: readonly KeymapCommand[] = []) {
  return commands.reduce(
    (result, command) => {
      if (command.id !== undefined) {
        if (!command.id) throw new Error("Keymap command IDs cannot be empty")
        if (typeof command.bind === "string" && !command.bind)
          throw new Error("Keymap command bindings cannot be empty")
        result.named.push({ ...command, id: command.id })
        return result
      }
      if (command.palette) throw new Error("Palette commands require an ID")
      if (command.slash) throw new Error("Slash commands require an ID")
      if (typeof command.bind !== "string") throw new Error("Inline keymap commands require bind")
      if (!command.bind) throw new Error("Keymap command bindings cannot be empty")
      result.inline.push({ ...command, id: undefined, bind: command.bind })
      return result
    },
    {
      named: [] as Array<KeymapCommand & { readonly id: string }>,
      inline: [] as Array<KeymapCommand & { readonly id?: undefined; readonly bind: string }>,
    },
  )
}

function useShortcuts() {
  const value = useValue()
  const shortcuts = value.view("shortcuts", (keymap) => {
    const commands = keymap.getCommands({ visibility: "registered" }).map((command) => command.name)
    const bindings = keymap.getCommandBindings({ visibility: "registered", commands })
    return new Map(
      commands.map((id) => {
        const current = bindings.get(id) ?? []
        return [
          id,
          {
            first: formatKeySequence(current[0]?.sequence, formatOptions(value.config)),
            all: formatCommandBindings(current, formatOptions(value.config)),
            list: current
              .map((binding) => formatKeySequence(binding.sequence, formatOptions(value.config)))
              .filter((shortcut): shortcut is string => shortcut !== undefined),
          },
        ]
      }),
    )
  })
  return {
    get(id: string) {
      return shortcuts().get(id)?.first
    },
    all(id: string) {
      return shortcuts().get(id)?.all
    },
    list(id: string) {
      return shortcuts().get(id)?.list ?? []
    },
  }
}

function useShortcut(id: string) {
  const shortcuts = useShortcuts()
  return () => shortcuts.get(id)
}

function useLeaderActive() {
  const pending = usePendingSequence()
  return () => pending()[0]?.tokenName === "leader"
}

/** The pending sequence in the host's words (`ctrl+x`) while it starts with the leader, else undefined. */
function useLeaderPending() {
  const value = useValue()
  const pending = usePendingSequence()
  return () => {
    const sequence = pending()
    if (sequence[0]?.tokenName !== "leader") return undefined
    return formatKeySequence(sequence, formatOptions(value.config))
  }
}

function useCommands(): Accessor<readonly KeymapCommand[]> {
  const value = useValue()
  return value.view("commands", (keymap) =>
    keymap
      .getCommandEntries({
        visibility: "reachable",
      })
      .map((entry) => {
        const command = entry.command.opencode ?? {
          id: entry.command.name,
          title: typeof entry.command.title === "string" ? entry.command.title : undefined,
          description: typeof entry.command.desc === "string" ? entry.command.desc : undefined,
          group: typeof entry.command.category === "string" ? entry.command.category : undefined,
          enabled:
            typeof entry.command.enabled === "boolean" || typeof entry.command.enabled === "function"
              ? (entry.command.enabled as boolean | (() => boolean))
              : undefined,
          palette: entry.command.namespace === "palette" ? true : undefined,
          slash: entry.command.slash,
          suggested:
            typeof entry.command.suggested === "boolean" || typeof entry.command.suggested === "function"
              ? (entry.command.suggested as boolean | (() => boolean))
              : undefined,
        }
        return {
          ...command,
          run: (input?: string) => {
            value.dispatch(entry.command.name, input)
          },
        }
      }),
  )
}

function usePendingSequence() {
  return useValue().view("pending", (keymap) => keymap.getPendingSequence())
}

function useActiveKeys() {
  return useValue().view("active", (keymap) => keymap.getActiveKeys({ includeMetadata: true }))
}

function useState() {
  const value = useValue()
  const commands = useCommands()
  const pending = usePendingSequence()
  const active = useActiveKeys()
  return {
    commands,
    pending: (): readonly KeymapPending[] =>
      pending().map((item) => ({
        key: formatKeySequence([item], formatOptions(value.config)) ?? "",
        ...(item.tokenName ? { token: item.tokenName } : {}),
      })),
    active: (): readonly KeymapActive[] =>
      active().map((item) => ({
        key:
          formatKeySequence(
            [{ stroke: item.stroke, display: item.display, tokenName: item.tokenName }],
            formatOptions(value.config),
          ) ?? "",
        ...(typeof item.commandAttrs?.title === "string" ? { title: item.commandAttrs.title } : {}),
        ...(typeof item.bindingAttrs?.desc === "string"
          ? { description: item.bindingAttrs.desc }
          : typeof item.commandAttrs?.desc === "string"
            ? { description: item.commandAttrs.desc }
            : {}),
        ...(typeof item.commandAttrs?.category === "string"
          ? { group: item.commandAttrs.category }
          : typeof item.bindingAttrs?.group === "string"
            ? { group: item.bindingAttrs.group }
            : {}),
        continues: item.continues,
      })),
  }
}

function useValue() {
  const value = useContext(Context)
  if (!value) throw new Error("Keymap.Provider is missing")
  return value
}

export const Keymap = {
  Provider,
  use,
  createLayer,
  validateCommands: (commands?: readonly KeymapCommand[]) => void groupCommands(commands),
  useShortcuts,
  useShortcut,
  useLeaderActive,
  useLeaderPending,
  useCommands,
  usePendingSequence,
  useActiveKeys,
  useState,
} as const

function createMode(keymap: OpenTuiKeymap) {
  const [stack, setStack] = createSignal<
    { readonly id: symbol; readonly mode: string; readonly enabled: Accessor<boolean> }[]
  >([])
  const current = createMemo(() => stack().findLast((item) => item.enabled())?.mode ?? MODE.base)
  // Publish mode changes before another command can be dispatched in the same callback.
  createComputed(() => keymap.setData(MODE.key, current()))
  const unregister = keymap.registerLayerFields({
    mode(value, context) {
      context.require(MODE.key, value)
    },
  })
  let disposed = false

  return {
    current,
    push(mode: string, enabled: Accessor<boolean>) {
      if (disposed) return () => {}
      const id = Symbol(mode)
      // Inactive scopes retain their stack position beneath any newer modes.
      setStack((items) => [...items, { id, mode, enabled }])
      return () => {
        setStack((items) => items.filter((item) => item.id !== id))
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      setStack([])
      unregister()
      keymap.setData(MODE.key, undefined)
    },
  }
}

// How long the leader's expiry waits after its timeout, for the input that waited behind a stall to be read.
const LEADER_SETTLE_MS = 16

// Clears a pending leader `timeoutMs` after it, as opentui's `registerTimedLeader` does, except that the clear
// waits one more short timer: the event loop reads the input that is waiting before it runs a timer set after the
// timeout fired. opentui clears from the timeout's own callback, so when the thread stalls past the timeout (a
// loaded machine, a long input callback), the expired timer runs before the key typed in time is read, and that
// key is typed as text. Drop this for `registerTimedLeader` once opentui defers its clear the same way.
function registerLeaderTimeout(keymap: OpenTuiKeymap, trigger: KeyLike, timeoutMs: number) {
  const matches = keymap.createKeyMatcher(trigger)
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    clearTimeout(timer)
    timer = undefined
  }
  const sync = (sequence: readonly KeySequencePart[]) => {
    stop()
    if (!matches(sequence[0])) return
    timer = setTimeout(() => {
      timer = setTimeout(() => {
        timer = undefined
        keymap.clearPendingSequence()
      }, LEADER_SETTLE_MS)
    }, timeoutMs)
  }
  const off = keymap.on("pendingSequence", sync)
  sync(keymap.getPendingSequence())
  return () => {
    stop()
    off()
  }
}

function formatOptions(config: KeymapConfig) {
  const leader = config.keybinds.get("leader")?.[0]?.key
  return {
    tokenDisplay: {
      leader: leader ? (typeof leader === "string" ? leader : stringifyKeyStroke(leader)) : TuiKeybind.LeaderDefault,
    },
    keyNameAliases: {
      up: "↑",
      down: "↓",
      left: "←",
      right: "→",
      pageup: "pgup",
      pagedown: "pgdn",
      delete: "del",
    },
    modifierAliases: {
      meta: "alt",
    },
  } as const
}
