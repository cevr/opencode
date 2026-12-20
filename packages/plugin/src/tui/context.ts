import type {
  AgentInfo,
  CommandInfo,
  SessionFormCancelInput,
  FormInfo,
  SessionFormReplyInput,
  IntegrationInfo,
  JobInfo,
  LocationRef,
  McpResource,
  McpServer,
  ModelInfo,
  OpenCodeClient,
  OpenCodeEvent,
  PermissionSavedInfo,
  PermissionRequest,
  Project,
  ProviderInfo,
  ReferenceInfo,
  SessionInfo,
  SessionMessageInfo,
  SessionInboxInfo,
  ShellInfo,
  SkillInfo,
  VcsInfo,
} from "@opencode/client"
import type { ResolvedTheme } from "@opencode/theme/tui"
import type { CliRenderer, KeyEvent, MarkdownCodeBlockRenderer, ProgramStatus, Renderable, RGBA } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import type { Store } from "solid-js/store"

export interface Storage {
  /**
   * Durable JSON state: persisted to disk, survives hot reloads and TUI
   * restarts, and stays live-synced across running TUI instances.
   */
  store<Value extends object>(
    key: string,
    options: {
      readonly initial: Value
    },
  ): readonly [Store<Value>, (mutation: (draft: Value) => void) => Promise<void>]
  /**
   * Ephemeral in-memory state: survives plugin hot reloads (old and new
   * generations share the same live store) and is gone when the TUI exits.
   * Updates are synchronous and values need not be JSON-serializable.
   */
  memory<Value extends object>(
    key: string,
    options: {
      readonly initial: Value
    },
  ): readonly [Store<Value>, (mutation: (draft: Value) => void) => void]
}

interface LocationCollection<Value> {
  list(location?: LocationRef): Value[] | undefined
  sync(location?: LocationRef): Promise<void>
  invalidate(location?: LocationRef): void
}

type OpenCodeEventMap = { [Type in OpenCodeEvent["type"]]: Extract<OpenCodeEvent, { type: Type }> }

export interface Data {
  readonly on: <Type extends OpenCodeEvent["type"]>(
    type: Type,
    handler: (event: OpenCodeEventMap[Type]) => void,
  ) => () => void
  readonly listen: (handler: (event: { details: OpenCodeEvent }) => void) => () => void
  readonly session: {
    list(): SessionInfo[]
    get(sessionID: string): SessionInfo | undefined
    root(sessionID: string): string
    family(sessionID: string): string[]
    cost(sessionID: string): number
    status(sessionID: string): "idle" | "running"
    readonly pending: {
      list(sessionID: string): SessionInboxInfo[]
      sync(sessionID: string): Promise<void>
      invalidate(sessionID: string): void
    }
    sync(sessionID: string): Promise<void>
    invalidate(sessionID: string): void
    readonly message: {
      list(sessionID: string): SessionMessageInfo[]
      get(sessionID: string, messageID: string): SessionMessageInfo | undefined
      sync(sessionID: string): Promise<void>
      invalidate(sessionID: string): void
    }
    readonly permission: {
      list(sessionID: string): PermissionRequest[] | undefined
      sync(sessionID: string): Promise<void>
      invalidate(sessionID: string): void
    }
    readonly form: {
      list(sessionID: string, location?: LocationRef): Array<FormInfo & { readonly location?: LocationRef }> | undefined
      sync(sessionID: string, location?: LocationRef): Promise<void>
      invalidate(sessionID: string, location?: LocationRef): void
      reply(input: SessionFormReplyInput, location?: LocationRef): Promise<void>
      cancel(input: SessionFormCancelInput, location?: LocationRef): Promise<void>
    }
  }
  readonly project: {
    list(): Project[]
    get(projectID: string): Project | undefined
    sync(): Promise<void>
    invalidate(): void
    readonly permission: {
      list(projectID: string): PermissionSavedInfo[] | undefined
      sync(projectID: string): Promise<void>
      invalidate(projectID: string): void
    }
  }
  readonly job: {
    /** Running background jobs owned by the session or any session below it. Experimental. */
    list(sessionID: string): JobInfo[]
  }
  readonly shell: {
    list(location?: LocationRef): ShellInfo[]
    get(id: string): ShellInfo | undefined
    sync(location?: LocationRef): Promise<void>
    invalidate(location?: LocationRef): void
  }
  readonly location: {
    default(): LocationRef
    sync(location?: LocationRef): Promise<void>
    invalidate(location?: LocationRef): void
    readonly vcs: {
      info(location?: LocationRef): VcsInfo | undefined
      sync(location?: LocationRef): Promise<void>
      invalidate(location?: LocationRef): void
    }
    readonly agent: LocationCollection<AgentInfo>
    readonly command: LocationCollection<CommandInfo>
    readonly integration: LocationCollection<IntegrationInfo>
    readonly mcp: {
      readonly server: LocationCollection<McpServer>
      readonly resource: LocationCollection<McpResource>
    }
    readonly model: LocationCollection<ModelInfo>
    readonly provider: LocationCollection<ProviderInfo>
    readonly reference: LocationCollection<ReferenceInfo>
    readonly skill: LocationCollection<SkillInfo>
  }
}

export type Route =
  | { readonly type: "home" }
  | { readonly type: "session"; readonly sessionID: string }
  | {
      readonly type: "plugin"
      readonly id: string
      readonly name: string
      readonly data?: Record<string, any>
    }

export type Destination = Route | Omit<Extract<Route, { readonly type: "plugin" }>, "id">

export interface Page {
  readonly name: string
  readonly render: (input: { readonly data?: Record<string, any> }) => JSX.Element
}

type PromptFooterInput = {
  readonly sessionID?: string
  readonly mode: "normal" | "shell"
  readonly showDetails: boolean
}

/** One message of a session transcript. */
export interface SessionMessageInput {
  readonly sessionID: string
  readonly messageID: string
  /** Set on a notice drawn among the rows of an opened activity row it counts in (the layout's `activityItem`). */
  readonly activity?: boolean
}

export interface CompactionInput extends SessionMessageInput {
  /**
   * Set when the compaction's summary folds (a finished summary, with the compaction_fold experiment on): whether it
   * is open, and the toggle a click calls. The palette's "Toggle compaction summary" flips the same state, so a
   * replacement that draws the summary only while `open` opens and closes with it.
   */
  readonly fold?: { readonly open: boolean; readonly toggle: () => void }
}

/** The words a notice counts by in an activity row (the layout's `transcript.activityItem`). */
export interface ActivityNoun {
  readonly one: string
  readonly other: string
  readonly count?: number
  readonly tone?: "error" | "warning"
}

/** One part of an assistant message; read it with data.session.message.get. */
export interface SessionPartInput extends SessionMessageInput {
  readonly partID: string
}

/** Where the reader is in a session's transcript, for the session.transcript.overlay slot. */
export interface TranscriptOverlayInput {
  readonly sessionID: string
  /** True while the transcript is scrolled away from its newest row. */
  readonly away: boolean
  /**
   * Each mounted message's first row, relative to the viewport's top row
   * (negative: above it), in transcript order. Older rows the host has not
   * mounted are absent. Measured after each scroll and layout settles.
   */
  readonly messages: readonly { readonly messageID: string; readonly row: number }[]
  /**
   * Scrolls the transcript so the message's first row is the viewport's top row, as far as the
   * transcript allows. A message older than the pages loaded is read back to first (the transcript's
   * top says earlier messages are loading meanwhile); a message the session does not hold ends at
   * the session's start.
   */
  readonly reveal: (messageID: string) => void
  /**
   * The open folds (activity rows a reader opened) that reach into the viewport, in transcript order: those of
   * the mounted rows only. Absent on hosts without folds. Measured with `messages`.
   */
  readonly folds?: readonly TranscriptOverlayFold[]
}

/** An open fold of the transcript, as `TranscriptOverlayInput.folds` lists it. */
export interface TranscriptOverlayFold {
  readonly id: string
  /** Its header row (the row it folds back to), relative to the viewport's top row (negative: above it). */
  readonly header: number
  /** Its last row, relative to the viewport's top row. */
  readonly last: number
  /** What its folded row reads (`2 commands, 4 tools`). */
  readonly words: string
  /** The shortest form of the same words, for a narrow row. */
  readonly narrow: string
  /**
   * Folds it. A header above the viewport scrolls the folded row to viewport row `covered` (default 0, the top;
   * clamped to the viewport), so an overlay covering the top `covered` rows leaves it in view.
   */
  readonly toggle: (covered?: number) => void
}

/** A tab of the background-work panel (Down on an empty prompt): the host's and the plugins' (`ui.composerTab`). */
export interface ComposerPanelTab {
  /** `subagents`, `shell`, `terminals`, or a plugin tab's id. */
  readonly id: string
  readonly label: string
}

/** A key the panel's active tab binds, as its footer names it. */
export interface ComposerPanelHint {
  readonly label: string
  readonly shortcut: string
}

export interface ComposerPanelTabsInput {
  readonly sessionID: string
  /** Whether the panel shows: the tab bar stays mounted while it is put away. */
  readonly open: boolean
  /** Every tab, in the order ←/→ cycles them. */
  readonly tabs: readonly ComposerPanelTab[]
  /** The active tab's id. */
  readonly active: string
  /** Makes a tab the active one, as a click on its name does. */
  readonly select: (id: string) => void
  /** Puts the panel away, as Escape does. */
  readonly dismiss: () => void
}

/** What a Terminals row knows of its terminal: the host's persistent PTY record, without its start time (the PTY service keeps none). */
export interface ComposerPanelTerminal {
  /** The terminal's own title, or the one its user gave it. */
  readonly title: string
  readonly command: string
  readonly cwd: string
  readonly status: "running" | "exited"
  /** Set once it exited. */
  readonly exitCode?: number
  /** The process in front, while one other than the shell runs. */
  readonly foregroundProcess?: string
}

/** One row of the panel: its tab, and what that tab's row is about. */
export type ComposerPanelRowInput =
  | (ComposerPanelRowBase & { readonly tab: "subagents" | "shell" })
  | (ComposerPanelRowBase & {
      readonly tab: "terminals"
      /** The row's terminal; absent on the tab's `+ New terminal` row. */
      readonly terminal?: ComposerPanelTerminal
    })

export interface ComposerPanelRowBase {
  readonly sessionID: string
  /** The row's subject: a session ID, a shell ID or a terminal ID; empty for the Terminals tab's new-terminal row. */
  readonly id: string
  /** The IDs of every row the tab lists now, in order, so a replacement can line its columns up across them. */
  readonly ids: readonly string[]
  /** The words the host draws for the row: `Implementor: Fix CSV quoting`, a shell's command, a terminal's process. */
  readonly label: string
  /** Under the keyboard's highlight: the host paints the row's background in the theme's focused colour. */
  readonly selected: boolean
  /** The session or terminal on screen. */
  readonly current: boolean
}

export interface ComposerPanelFooterInput {
  readonly sessionID: string
  /** The active tab's hints. */
  readonly hints: readonly ComposerPanelHint[]
  /** How many tabs there are: ←/→ switches them when more than one. */
  readonly tabs: number
}

/**
 * One collapsed turn of the transcript map (`session.timeline`: ctrl+x g, /map), which shows the transcript with
 * every turn folded to one line. The host keeps the row's box, its place, its selected background and its click; a
 * replacement draws the line in the look its transcript rows have.
 */
export interface TranscriptMapTurnInput {
  readonly sessionID: string
  /** The turn's first message: the prompt, the notice, or the first step of an agent's run. */
  readonly messageID: string
  /** A prompt (also `!shell` and `/skill`), an agent's run of steps, a notice, or a compaction. */
  readonly kind: "user" | "agent" | "notice" | "compaction"
  /**
   * One line: a prompt's first line, a notice's title (`Implementor finished · fix csv`, `Queue check: …`), the
   * first sentence of a run's final text (empty when it wrote none).
   */
  readonly text: string
  /** A notice's sender (`subagent`, `shell`, `mail`, `wake`, …), when the server named one. */
  readonly source?: string
  /** A run's thoughts and tool calls, summed over its steps. */
  readonly thoughts: number
  readonly tools: number
  /**
   * The notices the line counts, as the transcript's line counts them: a run's (they stand in its stretch) or a notice
   * run's, by who sent them and how a stop notice ended, largest first and what ended badly last (`2 notices`,
   * `1 shell failed` in the error tone). Absent for a lone notice and a run that counts none.
   */
  readonly notices?: ReadonlyArray<{ readonly text: string; readonly tone?: "error" | "warning" }>
  /** When the turn reads as happening, in ms: a prompt or notice when sent, a run when its last step ended. */
  readonly time: number
  /** Under the keyboard's highlight: the host paints the row's background. */
  readonly selected: boolean
}

export type PanelPresentation = "panel" | "fullscreen"

/** Client-local state of the selected session panel. The host owns its layout and input scope. */
export interface PanelInput {
  /** Selected content name, set by ui.panel.open. Contributions decide whether to render it. */
  readonly name: string
  readonly sessionID: string
  readonly width: number
  readonly presentation: PanelPresentation
  readonly focused: boolean
  readonly focus: () => void
  readonly close: () => void
  readonly toggleFullscreen: () => void
}

/**
 * The host UI's slot tree. Every path is one slot: a named boundary a plugin
 * may render around, inside, or take over. Paths are absolute and
 * dot-separated, and a path contains every path it prefixes — replacing
 * `prompt.footer` owns everything under `prompt.footer.*`.
 *
 * Each slot publishes an input: reactive props passed to every claim render
 * targeting it. Inputs carry only what the SDK cannot answer — instance
 * identity and client-local state. Paths and their inputs are documented
 * API: coarse, few, and kept stable across host refactors.
 */
export interface SlotMap {
  readonly app: Readonly<Record<string, never>>
  readonly "home.footer": Readonly<Record<string, never>>
  readonly "home.footer.status": Readonly<Record<string, never>>
  readonly "prompt.footer": PromptFooterInput
  readonly "prompt.footer.status": PromptFooterInput
  readonly "prompt.footer.file": PromptFooterInput
  readonly "session.composer.top": { readonly sessionID: string }
  /**
   * The queued-prompts box above the composer (`N queued · …`, a click opens
   * the Queued prompts picker), drawn while prompts wait for the turn to end.
   * Published whether or not any wait, so a replacement may draw its own list.
   */
  readonly "session.composer.queued": { readonly sessionID: string }
  /** The background-work panel's tab bar: each tab's name, the active one marked, and `esc`. */
  readonly "session.composer.panel.tabs": ComposerPanelTabsInput
  /**
   * One row of the panel's Subagents, Shell or Terminals tab, inside the
   * host's row box: the host keeps the row's background, pointer and keys, a
   * replacement draws what the row says.
   */
  readonly "session.composer.panel.row": ComposerPanelRowInput
  /** The panel's footer: the active tab's key hints, and how to switch tabs. */
  readonly "session.composer.panel.footer": ComposerPanelFooterInput
  /** Above the transcript, full width. Empty by default. */
  readonly "session.header": { readonly sessionID: string }
  /** First child of the transcript scroll area. Empty by default. */
  readonly "session.transcript.start": { readonly sessionID: string }
  /** After the newest transcript row, while it is in view. Empty by default. */
  readonly "session.transcript.end": { readonly sessionID: string }
  /**
   * Drawn over the transcript's top rows, outside its scroll area, so it stays
   * put as the transcript scrolls. Give it a background: the rows under it
   * show through blank cells. Empty by default.
   */
  readonly "session.transcript.overlay": TranscriptOverlayInput
  /** One collapsed turn of the transcript map, which takes the transcript's place while it is open. */
  readonly "session.map.turn": TranscriptMapTurnInput
  /** A user prompt in the transcript. */
  readonly "session.message.user": SessionMessageInput
  /** The agent, model and duration line closing an assistant turn. */
  readonly "session.message.assistant.footer": SessionMessageInput
  /** A background subagent's or shell's completion notice (`↳ Subagent finished · …`). */
  readonly "session.message.completion": SessionMessageInput
  /** Any other notice another program put in the session (`◈ …`, a goal's `◎`, mail's `✉`): one row. */
  readonly "session.message.notice": SessionMessageInput
  /** A compaction: its rule, label and usage, then its summary or its error. */
  readonly "session.message.compaction": CompactionInput
  readonly "session.part.text": SessionPartInput
  readonly "session.part.reasoning": SessionPartInput
  /** One tool call; `tool` is the canonical tool name (shell, patch, subagent, read, ...). */
  readonly "session.part.tool": SessionPartInput & { readonly tool: string }
  readonly "session.panel": PanelInput
  readonly "sidebar.content": { readonly sessionID: string }
  readonly "sidebar.footer": { readonly sessionID: string }
}
export type SlotPath = keyof SlotMap

/**
 * One contribution to the slot tree. Exactly one placement key names an
 * absolute target path:
 * - `prepend` / `append`: first/last inside the target's boundary
 * - `before` / `after`: siblings adjacent to the target, outside its boundary
 * - `replace`: take over the target. The boundary itself survives — siblings
 *   anchored `before`/`after` it still compose — but the original content and
 *   every claim inside the boundary are suppressed and recorded, never
 *   silently dropped. At the same target the last-enabled claim wins; an
 *   ancestor replacement beats a descendant one regardless of enable order.
 *
 * A claim aimed at a path the host no longer publishes degrades: additive
 * claims append to the nearest surviving ancestor, replacements are
 * suppressed. Several claims at one anchor coexist in plugin enable order.
 *
 * `render` receives the target slot's input, reactively. The `?: never`
 * fields make the variants mutually exclusive: a claim with two placement
 * keys is a type error, not a silent priority pick.
 */
export type SlotClaim<Path extends SlotPath = SlotPath> = Path extends SlotPath
  ? { readonly render: (input: SlotMap[Path]) => JSX.Element } & (
      | {
          readonly prepend: Path
          readonly append?: never
          readonly before?: never
          readonly after?: never
          readonly replace?: never
        }
      | {
          readonly append: Path
          readonly prepend?: never
          readonly before?: never
          readonly after?: never
          readonly replace?: never
        }
      | {
          readonly before: Path
          readonly prepend?: never
          readonly append?: never
          readonly after?: never
          readonly replace?: never
        }
      | {
          readonly after: Path
          readonly prepend?: never
          readonly append?: never
          readonly before?: never
          readonly replace?: never
        }
      | {
          readonly replace: Path
          readonly prepend?: never
          readonly append?: never
          readonly before?: never
          readonly after?: never
        }
    )
  : never

export interface App {
  readonly version: string
  readonly channel: string
}

export type ToastVariant = "info" | "success" | "warning" | "error"

export interface ToastOptions {
  readonly title?: string
  readonly message: string
  readonly variant?: ToastVariant
  readonly duration?: number
  /** When this session's family is not open, the title defaults to the session title and the toast offers to open it. */
  readonly sessionID?: string
}

export interface Toast {
  show(options: ToastOptions): void
}

export type AttentionWhen = "always" | "focused" | "blurred"
export type AttentionSoundName = "default" | "question" | "permission" | "error" | "done" | "subagent_done"

export type AttentionNotification =
  | boolean
  | {
      readonly when?: AttentionWhen
    }

export type AttentionSound =
  | boolean
  | {
      readonly name?: AttentionSoundName
      readonly volume?: number
      readonly when?: AttentionWhen
    }

export interface AttentionNotifyOptions {
  readonly title?: string
  readonly message: string
  readonly notification?: AttentionNotification
  readonly sound?: AttentionSound
}

export type AttentionNotifySkipReason =
  | "attention_disabled"
  | "empty_message"
  | "blurred"
  | "focused"
  | "focus_unknown"
  | "renderer_destroyed"

export interface AttentionNotifyResult {
  readonly ok: boolean
  readonly notification: boolean
  readonly sound: boolean
  readonly skipped?: AttentionNotifySkipReason
}

export interface Attention {
  notify(options: AttentionNotifyOptions): Promise<AttentionNotifyResult>
}

export type DialogSize = "medium" | "large" | "xlarge"

export interface DialogOptions {
  readonly size?: DialogSize
  readonly centered?: boolean
}

export interface DialogAlertOptions {
  readonly title: string
  readonly message: string
}

export interface DialogConfirmOptions {
  readonly title: string
  readonly message: string
  readonly label?: {
    readonly confirm?: string
    readonly cancel?: string
  }
}

export interface DialogPromptOptions {
  readonly title: string
  readonly description?: string
  readonly placeholder?: string
  readonly value?: string
}

export interface DialogSelectOption<Value> {
  readonly title: string
  readonly value: Value
  readonly description?: string
  readonly footer?: string
  readonly category?: string
  readonly disabled?: boolean
}

export type DialogSelectAction<Value> = {
  readonly bind: string
  readonly title: string
  readonly side?: "left" | "right"
} & (
  | {
      /** Unavailable while no option is selected. */
      readonly selection?: "required"
      readonly onTrigger: (value: Value) => void
    }
  | {
      readonly selection: "none"
      readonly onTrigger: () => void
    }
)

export interface DialogSelectOptions<Value> {
  readonly title: string
  readonly placeholder?: string
  readonly options: readonly DialogSelectOption<Value>[]
  readonly current?: Value
  /** Returns matching options in display order, including for an empty query. Receives only enabled options. Results are listed flat. */
  readonly search?: (
    query: string,
    options: readonly DialogSelectOption<Value>[],
  ) => readonly DialogSelectOption<Value>[]
  /** Footer actions, also triggered by their bindings. Triggering one does not close the dialog. */
  readonly actions?: readonly DialogSelectAction<Value>[]
}

export interface Dialog {
  /** Shows a dialog. */
  show(render: () => JSX.Element, onClose?: () => void): void
  /** Sets the active dialog's presentation options. */
  set(options: DialogOptions): void
  /** Closes the active dialog. */
  clear(): void
  alert(options: DialogAlertOptions): Promise<void>
  confirm(options: DialogConfirmOptions): Promise<boolean | undefined>
  prompt(options: DialogPromptOptions): Promise<string | undefined>
  select<Value>(options: DialogSelectOptions<Value>): Promise<Value | undefined>
}

export interface KeymapCommand {
  /** Stable command and config keybind identifier. Omit for an inline command. */
  readonly id?: string
  /** Optional label used by command discovery and keyboard-help UI. */
  readonly title?: string
  /** Optional longer description. */
  readonly description?: string
  /** Groups the command in discovery and keyboard-help UI. */
  readonly group?: string
  /** Enables or disables the command. */
  readonly enabled?: boolean | (() => boolean)
  /** Configures automatic binding, or disables it for a named command. */
  readonly bind?: false | string
  /** Adds a named command to the command palette. */
  readonly palette?: true
  /** Adds a named command to prompt slash completion. */
  readonly slash?: {
    readonly name: string
    readonly aliases?: string[]
    /** Keeps the slash command in the prompt and passes its raw input to run. */
    readonly arguments?: true
  }
  /** Promotes the command in discovery UI. */
  readonly suggested?: boolean | (() => boolean)
  /** Executes the command. Keyboard dispatch includes its event; programmatic dispatch does not. Return false to continue. */
  readonly run: (input?: string, event?: KeyEvent) => void | false | Promise<void>
}

export interface KeymapLayer {
  /** Limits the layer to one OpenCode input mode. Use global to opt out; defaults to base. */
  readonly mode?: string
  /** Enables or disables the complete layer. */
  readonly enabled?: boolean | (() => boolean)
  /** Limits the layer to a focused renderable. */
  readonly target?: () => Renderable | null | undefined
  /** Resolves conflicts with other active layers. */
  readonly priority?: number
  /** Commands owned by this layer. */
  readonly commands?: readonly KeymapCommand[]
  /** IDs of commands whose configured bindings should be active in this layer. */
  readonly bindings?: readonly string[]
}

export interface KeymapPending {
  readonly key: string
  readonly token?: string
}

export interface KeymapActive {
  readonly key: string
  readonly title?: string
  readonly description?: string
  readonly group?: string
  readonly continues: boolean
}

export interface Keymap {
  /**
   * Creates a reactive keymap layer. It is removed when the plugin deactivates, or earlier when the component or reactive
   * computation that created it is disposed. The factory must be pure. It runs once untracked for initial command-shape
   * validation, then reactively. Initial command-shape errors throw synchronously. OpenTUI handles binding-parse errors.
   * Errors from later reactive updates follow Solid's error handling.
   */
  layer(factory: () => KeymapLayer): void
  /** Dispatches a reachable command by ID. */
  dispatch(id: string, input?: string): void
  /** Returns every formatted shortcut for a registered command. */
  shortcuts(id: string): readonly string[]
  /** Returns the currently reachable commands. Reactive when read in a Solid computation. */
  commands(): readonly KeymapCommand[]
  /** Returns the pending key sequence. Reactive when read in a Solid computation. */
  pending(): readonly KeymapPending[]
  /** Returns bindings reachable from the pending key sequence. Reactive when read in a Solid computation. */
  active(): readonly KeymapActive[]
  /** Controls mutually exclusive OpenCode input modes. */
  readonly mode: {
    /** Returns the active mode. */
    current(): string
    /** Pushes a mode until the returned cleanup is called. */
    push(mode: string): () => void
  }
}

/** The kind of one transcript row, as layout rules see it. */
/** A "notice" is a system or synthetic message: a completion, an instruction load, a goal update. */
export type TranscriptRowKind = "user" | "text" | "reasoning" | "tool" | "group" | "footer" | "notice" | "other"

/**
 * Host layout knobs a plugin may set. Every field is optional; an unset field
 * keeps the host default. When several active plugins set one field, the
 * last-enabled plugin wins.
 */
export interface Layout {
  /**
   * Blank rows above a transcript row. The host default is 1. `messageID` is
   * the message the row draws (a message, one of its parts or its footer;
   * none for a group), so a plugin whose slot draws nothing for a message
   * can give its row no gap either.
   */
  readonly rowGap?: (row: {
    readonly kind: TranscriptRowKind
    readonly previous?: TranscriptRowKind
    readonly messageID?: string
  }) => number
  /** Horizontal padding of the transcript and the dock, in cells. The host default is 2. */
  readonly inset?: number
  /**
   * Cells from the inset to where a transcript row starts: the glyph of a tool
   * call, a group or a notice, and the first letter of prose. Every row the
   * host draws starts there, so a plugin that draws its own rows at another
   * column sets this to keep the host's rows in line. The host default is 3.
   */
  readonly gutter?: number
  /**
   * The composer's chrome. "bar" is the host default: a left accent bar and a
   * metadata row. "rail" is a bare
   * left rail in the text colour (the warning colour in shell mode) with no
   * fill, padding or metadata row.
   *
   * `subagentPicker` is how a subagent's view opens. "open" is the host
   * default: on the background-work panel's Subagents tab, in place of the
   * prompt. "closed" opens it on the prompt, as a root session's view opens;
   * Down on the empty prompt still shows the panel.
   */
  readonly composer?: { readonly chrome?: "bar" | "rail"; readonly subagentPicker?: "open" | "closed" }
  /**
   * Transcript defaults for users who have not chosen. The user's `session`
   * config wins over them. Fields merge across plugins one by one.
   */
  readonly transcript?: {
    /** "auto" groups related tool calls into one row; "none" shows each call. The host default is "auto". */
    readonly grouping?: "auto" | "none"
    /** Whether reasoning shows in full. The host default is "hide". */
    readonly thinking?: "show" | "hide"
    /**
     * How much of a low-verbosity activity row shows, read as it draws: "collapsed" (the host default) one
     * summary; "thoughts" each thought in place and the calls between two thoughts one summary each; "open"
     * every row. A row the reader opened or closed keeps that.
     */
    readonly fold?: () => "collapsed" | "thoughts" | "open"
    /**
     * A notice that reads as one more item of a low-verbosity activity row: the words its count takes, `one` for a
     * count of 1 ("1 shell finished") and `other` for more ("2 shells finished"), `count` what it adds (1 unless
     * named), `tone` a failure's or a cancel's; a list when one notice counts several kinds. Each stretch of work
     * between two drawn rows that are not work (a prompt, answer text, a question, a step that failed or was
     * interrupted) is one row: every call, thought and named notice of it counts in that row, and a step's footer
     * that ended well draws after it. The row draws a named notice among its rows when opened, its slot input
     * `activity` set. A stretch with no call or thought, and a notice this names nothing for, keep their own rows.
     * Unset, every notice keeps its own row.
     */
    readonly activityItem?: (message: SessionMessageInfo) => ActivityNoun | ReadonlyArray<ActivityNoun> | undefined
  }
}

/** One row of a plugin's composer popup. */
export interface AutocompleteItem {
  /** What selecting inserts after the trigger, and what the typed filter matches. */
  readonly value: string
  readonly description?: string
  /** A short tag drawn at the row's right edge. */
  readonly label?: string
  /**
   * Attaches a prompt part, drawn in the composer like an `@` mention of it.
   * Without one, selecting inserts the trigger and value as plain text.
   */
  readonly part?: { readonly type: "skill"; readonly id: string }
}

/**
 * A composer popup opened by one character typed at the start of a word, with
 * the same keys and look as the host's `/` and `@` popups. The host's own
 * triggers (`/`, `@`) cannot be claimed. The popup filters the rows by what
 * follows the trigger and closes while none matches, so a trigger followed by
 * text no row names (`$5`) stays plain text.
 */
export interface AutocompleteSource {
  /** One character other than `/` and `@`. */
  readonly trigger: string
  /** The rows, read when the popup opens and as the typed filter changes. Reactive. */
  readonly options: () => readonly AutocompleteItem[]
}

/** A key hint in the composer panel's footer: `label shortcut`. */
export interface ComposerTabHint {
  readonly label: string
  readonly shortcut: string
}

/** What a plugin's composer tab draws for. */
export interface ComposerTabInput {
  /** The session whose panel shows the tab. */
  readonly sessionID: string
  /** Closes the panel, as Escape does. */
  readonly close: () => void
}

/**
 * A tab of the session's composer panel (the Subagents panel, opened by ↓ on
 * an empty prompt), after the host's own tabs. Its content mounts only while
 * the tab is the active one in an open panel, so a keymap layer it creates
 * with `mode: "composer"` acts only then and goes when it unmounts. The panel
 * keeps ←/→ (tabs) and Escape (close) for itself.
 */
export interface ComposerTab {
  /** Unique among the panel's tabs; the host's are `subagents`, `shell` and `terminals`. */
  readonly id: string
  /** The tab's name in the panel's tab row. */
  readonly title: string
  /** The footer's key hints while the tab is active. Reactive. */
  readonly hints?: () => readonly ComposerTabHint[]
  readonly render: (input: ComposerTabInput) => JSX.Element
}

/** A model as the host's model picker lists it. */
export interface ModelPickerModel {
  readonly providerID: string
  readonly modelID: string
}

/**
 * An action in the footer of the host's model picker, on the highlighted
 * model, beside the host's own (favorite, connect). The host decides nothing
 * with it: it lists the action, binds its key while the picker is open, and
 * calls `onTrigger` with the highlighted model.
 */
export interface ModelPickerAction {
  /** Unique among this plugin's picker actions: letters, digits, ".", "_" or "-". */
  readonly id: string
  /** The key that triggers it while the picker is open, such as "ctrl+n". Pick one the picker leaves free. */
  readonly bind: string
  /** Its label in the picker's footer. */
  readonly title: string
  /**
   * Runs with the highlighted model. The picker stays open and the prompt's
   * model is unchanged; close it with `ui.dialog.clear()`, or show a dialog of
   * your own in its place. `ui.router.current()` names the session on screen.
   */
  readonly onTrigger: (model: ModelPickerModel) => void
}

/** Host markdown, styled with the current theme's syntax and every registered code-block renderer. */
export type MarkdownProps = {
  readonly content: string
  /** True while the text may still grow, so a trailing block is not finalized. */
  readonly streaming?: boolean
  /** Text colour. The theme's markdown text by default. */
  readonly fg?: RGBA
  /** Background. The theme's base background by default. */
  readonly bg?: RGBA
}

/** Host source code, highlighted with the current theme's syntax. */
export type CodeProps = {
  readonly content: string
  /** The file the code comes from; its extension picks the highlighter. */
  readonly path?: string
  /** Text colour for unhighlighted code. The theme's base text by default. */
  readonly fg?: RGBA
  /** Background. Transparent by default. */
  readonly bg?: RGBA
}

/** The host's spinner glyph, alone. */
export type SpinnerProps = {
  /** Glyph colour. The theme's muted text by default. */
  readonly color?: RGBA
}

/** A plugin's hold on the terminal's program status; see UI.programStatus. */
export interface ProgramStatusClaim {
  /** Writes one OSC 7501 report while the claim holds; false once released, or when the renderer did not queue it. */
  report(status: ProgramStatus): boolean
  /** Hands program status back to the host, once. */
  release(): void
}

export interface UI {
  readonly dialog: Dialog
  readonly toast: Toast
  readonly format: {
    path(value: string): string
  }
  readonly router: {
    register(page: Page): () => void
    navigate(destination: Destination): void
    current(): Route
  }
  readonly panel: {
    /** Opens the session.panel slot in the current session. */
    open(name: string, options?: { readonly presentation?: PanelPresentation }): boolean
    /** Closes this plugin's active panel. Other plugins' panels are unaffected. */
    close(): void
    /** This plugin's active panel, if any. Reactive when read in a Solid computation. */
    current(): { readonly name: string; readonly sessionID: string } | undefined
  }
  readonly sidebar: {
    /**
     * Whether the session's frame shows the sidebar in its right pane now: false
     * while it is hidden, too narrow for auto, or replaced by a panel or terminal.
     * Reactive when read in a Solid computation.
     */
    visible(sessionID: string): boolean
  }
  readonly tabs: {
    /** Returns whether session tabs are enabled for this TUI. */
    enabled(): boolean
    /** Returns the currently open root-session tabs. Reactive when read in a Solid computation. */
    list(): readonly {
      readonly sessionID: string
      readonly title?: string
      readonly active: boolean
      readonly busy: boolean
      readonly attention: boolean
      readonly unread?: "activity" | "error"
    }[]
    /** Opens a tab for a session without focusing it. Returns false when tabs are disabled. */
    open(sessionID: string): boolean
    /** Opens a tab when needed, then focuses it. Returns false when tabs are disabled. */
    focus(sessionID: string): boolean
    /** Moves an open tab to an index and returns false when it is not open. */
    move(sessionID: string, index: number): boolean
    /** Closes an open tab, or the active tab when omitted, and returns false when no tab matched. */
    close(sessionID?: string): boolean
  }
  readonly model: {
    /** The prompt's selected model; variant is undefined for the model default. Reactive when read in a Solid computation. */
    current(): { readonly providerID: string; readonly modelID: string; readonly variant?: string } | undefined
    readonly variant: {
      /** Variant IDs of the selected model. Reactive when read in a Solid computation. */
      list(): readonly string[]
      /** Selects a variant of the selected model, or the model default when undefined. Returns false when no model is selected or the variant is unavailable. */
      set(variant: string | undefined): boolean
    }
  }
  readonly composer: {
    /**
     * Takes pending user prompts back out of a session's inbox into its composer, attachments and all, as the host's
     * undo takes one: each is read back (its images as bytes), then cancelled, and the ones the server cancelled are
     * appended in `inboxIDs` order, joined by `separator` (a blank line by default), after anything already in the
     * composer, or its stashed draft when no composer is mounted. Resolves the ids taken and the ids left: no longer
     * pending, unreadable, or not cancelled by the server.
     */
    takeBack(input: {
      readonly sessionID: string
      readonly inboxIDs: readonly string[]
      readonly separator?: string
    }): Promise<{ readonly taken: readonly string[]; readonly left: readonly string[] }>
  }
  /** Claims a place in the slot tree; see SlotClaim. */
  readonly slot: (claim: SlotClaim) => () => void
  /** Sets host layout knobs until the returned cleanup runs; see Layout. */
  readonly layout: (layout: Layout) => () => void
  /**
   * Adds a composer popup for one trigger character until the returned cleanup
   * runs; see AutocompleteSource. When several active plugins claim one
   * trigger, the last-enabled one wins.
   */
  readonly autocomplete: (source: AutocompleteSource) => () => void
  /**
   * Adds a tab to the session's composer panel until the returned cleanup
   * runs; see ComposerTab. Tabs follow the host's, in enable order.
   */
  readonly composerTab: (tab: ComposerTab) => () => void
  /**
   * Adds an action to the host's model picker until the returned cleanup
   * runs; see ModelPickerAction. Actions follow the host's, in enable order.
   */
  readonly modelPickerAction: (action: ModelPickerAction) => () => void
  /**
   * The terminal's OSC 7501 program status. The host reports its sessions
   * there (working, blocked, idle); `claim()` takes that over: every record is
   * cleared, the host writes none while any claim holds, and the claimant
   * reports instead. Releasing it (or the plugin being disabled) clears the
   * claimant's records and the host reports again.
   */
  readonly programStatus: {
    claim(): ProgramStatusClaim
  }
  /** The host's markdown renderer, for text that should read like the transcript. */
  readonly Markdown: (props: MarkdownProps) => JSX.Element
  /** The host's code renderer, for source that should read like the transcript's. */
  readonly Code: (props: CodeProps) => JSX.Element
  /** The host's spinner, on the renderer's clock: every spinner on screen, the host's and plugins', shows the same frame. */
  readonly Spinner: (props: SpinnerProps) => JSX.Element
}

/** Inline math's TeX, without delimiters, as one row of text; undefined shows the TeX as typed. */
export type InlineMathRenderer = (tex: string) => string | undefined

export interface Context {
  readonly options: Readonly<Record<string, any>>
  /** The terminal's OSC 7577 program resume token, when it gave one: for the TUI's reporting alone, never a child. */
  readonly resumeToken?: string
  readonly location: LocationRef | undefined
  readonly app: App
  readonly renderer: CliRenderer
  readonly client: OpenCodeClient
  readonly data: Data
  readonly attention: Attention
  readonly theme: ResolvedTheme
  readonly themeMode: "dark" | "light"
  readonly markdown: {
    registerCodeBlockRenderer(language: string, render: MarkdownCodeBlockRenderer): () => void
    /**
     * Draws inline math, `$…$` and `\(…\)`, in rendered Markdown; `$$…$$` and `\[…\]` reach the `math`
     * code-block renderer. The last plugin to register wins. The returned function unregisters it.
     */
    registerInlineMathRenderer(render: InlineMathRenderer): () => void
  }
  readonly keymap: Keymap
  readonly storage: Storage
  readonly ui: UI
}
