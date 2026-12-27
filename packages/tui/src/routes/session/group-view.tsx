import { createContext, createMemo, createSignal, For, Match, Show, splitProps, Switch } from "solid-js"
import { RGBA, type Renderable } from "@opentui/core"
import { useRenderer, type JSX } from "@opentui/solid"
import type { SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import { useTheme } from "../../context/theme"
import { reasoningSummary } from "../../context/thinking"
import { SplitBorder } from "../../ui/border"
import { Locale } from "../../util/locale"
import { EntryAnchor, GroupAnchor, visitEntries } from "./anchor-view"
import { groupID } from "./anchors"
import {
  instructionPaths,
  type PartRef,
  type SessionEntry,
  type SessionGroup,
  type SessionNode,
} from "./grouping/session"
import { summarizeActivity } from "./activity-summary"
import { InlineToolRow, ReasoningBody, reasoningContent, toolDisplay, useRowGutter } from "./message-parts"
import { use } from "./render-context"
import { resolvePart } from "./rows"
import { useRichMedia } from "../../config/flag"

export type ToolRef = { messageID: string; part: SessionMessageAssistantTool }

/** Whether a row draws among the rows of an opened activity row: a notice it counts tells its slot so. */
export const InActivity = createContext(false)

/** A row as the transcript's row gap rule sees it: an entry, or a group of any kind. */
export type GapRow = SessionEntry | { readonly type: "group" }

type Renderers = {
  message: (messageID: string) => SessionMessageInfo | undefined
  entry: (entry: SessionEntry, images?: boolean) => JSX.Element
  // An accessor, so a strip already shown takes new tools without being built again.
  images: (tools: () => readonly ToolRef[]) => JSX.Element
  /**
   * Blank rows above a row of an unfolded activity group, by the rule that
   * spaces the transcript's own rows, so they sit as they would ungrouped.
   * The first row's previous row is the group's own. Without a rule, 1.
   */
  gap?: (row: GapRow, previous: GapRow) => number
  // Whether a session is running, so a background subagent's summary stays active while its child works.
  running?: (sessionID: string) => boolean
}

type GroupProps = Renderers & {
  node: Extract<SessionNode, { type: "group" }>
  level: number
  completed: boolean
  pending: readonly PartRef[]
  pendingOutside?: boolean
  imagesOutside?: boolean
}

export function SessionGroupView(props: Renderers & { row: SessionGroup }) {
  return (
    <Group
      {...props}
      node={props.row}
      level={0}
      completed={props.row.completed}
      pending={props.row.kind === "exploration" || props.row.kind === "activity" ? props.row.pending : []}
    />
  )
}

function Group(props: GroupProps) {
  // Keep kind-specific hover/title state isolated during reconciliation.
  return (
    <Show when={props.node.kind} keyed>
      {(kind) => (
        <Switch fallback={<GroupContent {...props} />}>
          <Match when={kind === "activity"}>
            <ActivityGroup {...props} />
          </Match>
          <Match when={kind === "instructions"}>
            <InstructionsGroup {...props} />
          </Match>
        </Switch>
      )}
    </Show>
  )
}

function GroupContent(props: GroupProps) {
  const ctx = use()
  const theme = useTheme()
  const disclosure = useDisclosure(props)
  const gutter = useRowGutter()
  const id = disclosure.id
  const expanded = disclosure.expanded
  const [hover, setHover] = createSignal(false)
  const entries = createMemo(() => descendants(props.node))
  const refs = createMemo(() =>
    entries().flatMap((entry) => (entry.type === "part" && !isPending(entry, props.pending) ? [entry.ref] : [])),
  )
  const thoughts = createMemo(() =>
    props.node.kind !== "reasoning"
      ? []
      : refs().flatMap((ref) => {
          const message = props.message(ref.messageID)
          if (message?.type !== "assistant") return []
          const part = resolvePart(message, ref.partID)
          if (part?.type !== "reasoning" || !reasoningContent(part)) return []
          return [{ message, part }]
        }),
  )
  const tools = createMemo(() => (props.node.kind !== "exploration" ? [] : toolRefs(refs(), props.message)))
  const latest = createMemo((previous: string | null) => {
    const item = thoughts().at(-1)
    if (!item) return previous
    const title = reasoningSummary(reasoningContent(item.part)).title
    if (title) return title
    if (item.part.time?.completed !== undefined || item.message.time.completed !== undefined) return null
    return previous
  }, null)
  const duration = createMemo(() =>
    thoughts().reduce((total, item) => {
      const start = item.part.time?.created
      const end = item.part.time?.completed
      return total + (start === undefined || end === undefined ? 0 : Math.max(0, end - start))
    }, 0),
  )
  const grouped = () => (props.node.kind === "reasoning" ? ctx.thinkingMode() === "hide" : ctx.groupExploration())
  const completed = () =>
    props.node.kind === "reasoning"
      ? props.completed
      : props.completed || (tools().length > 0 && tools().every((tool) => tool.part.time.completed !== undefined))
  const label = createMemo(() => {
    const counts = tools().reduce<Record<string, number>>((result, item) => {
      const tool = toolDisplay(item.part.name)
      const name =
        tool === "grep" || tool === "glob" || tool === "websearch" ? "search" : tool === "webfetch" ? "fetch" : tool
      result[name] = (result[name] ?? 0) + 1
      return result
    }, {})
    const names = Object.entries(counts).map(
      ([name, count]) =>
        `${count} ${count === 1 ? name : name === "search" || name === "fetch" ? `${name}es` : `${name}s`}`,
    )
    return `${completed() ? "Explored" : "Exploring"}: ${names.join(", ")}`
  })
  const toggle = () => disclosure.toggle()
  const children = (mode: "normal" | "thought" | "tool") => (
    <Children {...props} nodes={props.node.children} mode={mode} />
  )

  return (
    <GroupAnchor
      groupID={id()}
      active={grouped() && (props.node.kind === "reasoning" ? thoughts().length > 0 : tools().length > 0)}
    >
      <Show
        when={props.node.kind === "reasoning"}
        fallback={
          <Show when={grouped()} fallback={children("normal")}>
            <Show when={tools().length > 0}>
              <InlineToolRow
                icon={completed() ? "→" : "✱"}
                color={hover() ? theme.text.base : theme.text.muted}
                complete={completed()}
                pending={label()}
                spinner={!completed()}
                onMouseOver={() => setHover(true)}
                onMouseOut={() => setHover(false)}
                onMouseUp={toggle}
              >
                {label()}
              </InlineToolRow>
            </Show>
            <Show when={expanded() && tools().length > 0}>{children("tool")}</Show>
            <Show when={!props.imagesOutside}>{props.images(tools)}</Show>
          </Show>
        }
      >
        <Show when={thoughts().length > 0}>
          <Show when={grouped()} fallback={children("normal")}>
            <InlineToolRow
              icon={expanded() ? "-" : "+"}
              color={
                !props.completed
                  ? theme.text.base
                  : hover() || expanded()
                    ? theme.text.feedback.warning.base
                    : RGBA.fromValues(
                        theme.text.feedback.warning.base.r,
                        theme.text.feedback.warning.base.g,
                        theme.text.feedback.warning.base.b,
                        0.6,
                      )
              }
              complete={props.completed}
              pending={latest() ? `Thinking: ${latest()}` : "Thinking"}
              spinner={!props.completed}
              onMouseOver={() => setHover(true)}
              onMouseOut={() => setHover(false)}
              onMouseUp={toggle}
            >
              {props.completed ? "Thought" : latest() ? `Thinking: ${latest()}` : "Thinking"}
              <Show when={props.completed && !expanded() && latest()}>: {latest()}</Show>
              <Show when={props.completed && thoughts().length > 1}> · {thoughts().length} steps</Show>
              <Show when={props.completed && duration()}> · {Locale.duration(duration())}</Show>
            </InlineToolRow>
            <Show when={expanded()}>
              <box paddingLeft={gutter()}>{children("thought")}</box>
            </Show>
          </Show>
        </Show>
      </Show>
      <PendingEntries {...props} entries={entries()} />
    </GroupAnchor>
  )
}

/** Low verbosity: one summary for a run of tools, thoughts and instruction loads. */
function ActivityGroup(props: GroupProps) {
  const ctx = use()
  const theme = useTheme()
  const disclosure = useDisclosure(props)
  // At the "thoughts" fold a closed group draws each thought in place, the rows between two thoughts one group each.
  const split = createMemo(() =>
    !disclosure.expanded() && ctx.activityFold?.() === "thoughts"
      ? thoughtSegments(props.node, props.message)
      : undefined,
  )
  const [hover, setHover] = createSignal(false)
  const entries = createMemo(() => descendants(props.node))
  const gutter = useRowGutter()
  // The label's room: the row's width past its gutter and icon.
  const summary = createMemo(() =>
    summarizeActivity(
      props.node,
      props.message,
      props.pending,
      props.completed,
      ctx.activityItem,
      ctx.width - gutter() - 2,
      props.running,
    ),
  )
  const richMedia = useRichMedia()
  // A collapsed summary shows its tools' media; once expanded, each tool shows its own.
  const tools = createMemo(() =>
    toolRefs(
      entries().flatMap((entry) => (entry.type === "part" && !isPending(entry, props.pending) ? [entry.ref] : [])),
      props.message,
    ),
  )
  // The folding header row is the group's first row whenever it is drawn (no thoughts split it).
  const fold = createMemo(() =>
    !split() && summary().label
      ? {
          words: () => summary().label,
          // Room for its largest count and "…": what the row keeps longest when it narrows.
          narrow: () =>
            summarizeActivity(
              props.node,
              props.message,
              props.pending,
              props.completed,
              ctx.activityItem,
              (summary().pieces[0]?.text.length ?? 0) + 3,
            ).label,
        }
      : undefined,
  )
  return (
    <GroupAnchor groupID={disclosure.id()} active={summary().label !== ""} fold={fold()}>
      <InActivity.Provider value={true}>
        <Show when={split()}>{(nodes) => <Children {...props} nodes={nodes()} mode="normal" />}</Show>
      </InActivity.Provider>
      <Show when={!split() && summary().label}>
        <InlineToolRow
          icon={disclosure.expanded() ? "−" : "+"}
          color={hover() ? theme.text.base : theme.text.muted}
          complete={true}
          pending={summary().label}
          spinner={!disclosure.expanded() && summary().spinner}
          onMouseOver={() => setHover(true)}
          onMouseOut={() => setHover(false)}
          onMouseUp={(event) => disclosure.toggle(event.currentTarget)}
        >
          {/* A failure or a cancel keeps its tone. */}
          <For each={summary().pieces}>
            {(piece, index) => (
              <>
                {index() > 0 ? ", " : ""}
                <span style={{ fg: piece.tone ? theme.text.feedback[piece.tone].base : undefined }}>{piece.text}</span>
              </>
            )}
          </For>
        </InlineToolRow>
        <Show when={disclosure.expanded()}>
          <InActivity.Provider value={true}>
            <Children {...props} nodes={props.node.children} mode="normal" spaced />
          </InActivity.Provider>
        </Show>
        <Show when={richMedia() && !disclosure.expanded() && !props.imagesOutside && tools().length > 0}>
          {props.images(tools)}
        </Show>
      </Show>
      <PendingEntries {...props} entries={entries()} />
    </GroupAnchor>
  )
}

/**
 * An activity group's rows split at its thoughts: each run of thoughts apart, each run of other rows between two
 * of them an activity group of its own, which holds no thought and so draws as one summary. None without a thought.
 */
function thoughtSegments(node: Extract<SessionNode, { type: "group" }>, message: Renderers["message"]) {
  const words = (entry: SessionEntry) => {
    const item = entry.type === "part" ? message(entry.ref.messageID) : undefined
    const part = item?.type === "assistant" && entry.type === "part" ? resolvePart(item, entry.ref.partID) : undefined
    return part?.type === "reasoning" && reasoningContent(part) !== ""
  }
  const thought = (child: SessionNode) =>
    child.type === "group" &&
    child.kind === "reasoning" &&
    child.children.some((each) => each.type === "entry" && words(each.entry))
  if (!node.children.some(thought)) return
  return node.children.reduce<SessionNode[]>((segments, child) => {
    const last = segments.at(-1)
    if (thought(child) || last?.type !== "group" || last.kind !== "activity")
      return [
        ...segments,
        thought(child) ? child : { type: "group", kind: "activity", size: child.size, children: [child] },
      ]
    return [...segments.slice(0, -1), { ...last, size: last.size + child.size, children: [...last.children, child] }]
  }, [])
}

/** Consecutive instruction loads, summarized by the number of distinct files. */
function InstructionsGroup(props: GroupProps) {
  const theme = useTheme()
  const disclosure = useDisclosure(props)
  const [hover, setHover] = createSignal(false)
  const files = createMemo(
    () =>
      new Set(
        descendants(props.node).flatMap((entry) =>
          entry.type === "message" ? instructionPaths(props.message(entry.messageID)) : [],
        ),
      ).size,
  )
  return (
    <GroupAnchor groupID={disclosure.id()} active={files() > 0}>
      <InlineToolRow
        icon="◈"
        color={hover() ? theme.text.base : theme.text.muted}
        complete={true}
        pending=""
        onMouseOver={() => setHover(true)}
        onMouseOut={() => setHover(false)}
        onMouseUp={() => disclosure.toggle()}
      >
        Instructions: {files()} {files() === 1 ? "file" : "files"}
      </InlineToolRow>
      <Show when={disclosure.expanded()}>
        <Children {...props} nodes={props.node.children} mode="normal" />
      </Show>
    </GroupAnchor>
  )
}

function useDisclosure(props: GroupProps) {
  const ctx = use()
  const renderer = useRenderer()
  const id = createMemo(() => groupID(props.node, props.level))
  const expanded = () => {
    const key = id()
    return key ? ctx.groupExpanded(key, props.node.kind) : false
  }
  return {
    id,
    expanded,
    toggle(anchor?: Renderable | null) {
      if (renderer.getSelection()?.getSelectedText()) return
      const key = id()
      if (key) ctx.setGroupExpanded(key, !expanded(), anchor)
    },
  }
}

function toolRefs(refs: readonly PartRef[], message: Renderers["message"]) {
  return refs.flatMap((ref): ToolRef[] => {
    const item = message(ref.messageID)
    if (item?.type !== "assistant") return []
    const part = resolvePart(item, ref.partID)
    return part?.type === "tool" ? [{ messageID: ref.messageID, part }] : []
  })
}

function descendants(node: Extract<SessionNode, { type: "group" }>) {
  const result: SessionEntry[] = []
  visitEntries(node.children, (entry) => result.push(entry))
  return result
}

/** Permission-blocked tools stay visible below the root group, even when collapsed. */
function PendingEntries(props: GroupProps & { entries: readonly SessionEntry[] }) {
  return (
    <Show when={!props.pendingOutside}>
      <For each={props.pending}>
        {(ref) => {
          const leaf = createMemo(() =>
            props.entries.find(
              (entry) =>
                entry.type === "part" && entry.ref.messageID === ref.messageID && entry.ref.partID === ref.partID,
            ),
          )
          return <Show when={leaf()}>{(item) => <EntryAnchor entry={item()}>{props.entry(item())}</EntryAnchor>}</Show>
        }}
      </For>
    </Show>
  )
}

/** A node as the row gap rule sees it. */
function gapRow(node: SessionNode): GapRow {
  return node.type === "entry" ? node.entry : { type: "group" }
}

/**
 * The rows of a group. `spaced` puts the row gap rule's blank rows above each,
 * the first counted from the group's own row.
 */
function Children(
  input: GroupProps & { nodes: readonly SessionNode[]; mode: "normal" | "thought" | "tool"; spaced?: boolean },
) {
  // Nested groups lay out their own rows: the flag stays with these. A call site sets it once.
  const [own, props] = splitProps(input, ["spaced"])
  const spaced = own.spaced
  const gap = (index: number) => {
    const node = props.nodes[index]
    if (!node) return 0
    const previous = props.nodes[index - 1]
    return props.gap?.(gapRow(node), previous ? gapRow(previous) : { type: "group" }) ?? 1
  }
  return (
    <For each={props.nodes}>
      {(node, index) => {
        const row = (
          <Switch>
            <Match when={node.type === "group" ? node : undefined}>
              {(node) => (
                <Group
                  {...props}
                  node={node()}
                  level={props.level + 1}
                  pendingOutside
                  imagesOutside={props.imagesOutside || props.mode === "tool"}
                  completed={
                    props.completed ||
                    props.nodes
                      .slice(index() + 1)
                      .some((next) => next.type === "group" || !isPending(next.entry, props.pending)) ||
                    (node().kind === "reasoning" && reasoningCompleted(node().children, props.message))
                  }
                />
              )}
            </Match>
            <Match when={node.type === "entry" ? node : undefined}>
              {(node) => (
                <Show when={!isPending(node().entry, props.pending)}>
                  <Show
                    when={props.mode === "thought"}
                    fallback={
                      <EntryAnchor entry={node().entry}>
                        {props.entry(node().entry, props.mode === "tool" ? false : undefined)}
                      </EntryAnchor>
                    }
                  >
                    <ThoughtEntry entry={node().entry} message={props.message} />
                  </Show>
                </Show>
              )}
            </Match>
          </Switch>
        )
        if (!spaced) return row
        return (
          <box marginTop={gap(index())} flexShrink={0}>
            {row}
          </box>
        )
      }}
    </For>
  )
}

function ThoughtEntry(props: { entry: SessionEntry; message: Renderers["message"] }) {
  const theme = useTheme()
  const message = createMemo(() => {
    if (props.entry.type !== "part") return
    const item = props.message(props.entry.ref.messageID)
    return item?.type === "assistant" ? item : undefined
  })
  const part = createMemo(() => {
    const item = message()
    if (!item || props.entry.type !== "part") return
    const part = resolvePart(item, props.entry.ref.partID)
    return part?.type === "reasoning" ? part : undefined
  })
  const content = createMemo(() => {
    const item = part()
    return item ? reasoningContent(item) : ""
  })
  const streaming = () => part()?.time?.completed === undefined && message()?.time.completed === undefined
  return (
    <Show when={content()}>
      <EntryAnchor entry={props.entry} marginTop={1}>
        <box
          border={["left"]}
          customBorderChars={SplitBorder.customBorderChars}
          borderColor={theme.decrease(theme.background.raised.base)}
          paddingLeft={1}
        >
          <ReasoningBody content={content()} streaming={streaming()} sourceStreaming={streaming()} />
        </box>
      </EntryAnchor>
    </Show>
  )
}

function isPending(entry: SessionEntry, pending: readonly PartRef[]) {
  return (
    entry.type === "part" &&
    pending.some((ref) => ref.messageID === entry.ref.messageID && ref.partID === entry.ref.partID)
  )
}

function reasoningCompleted(nodes: readonly SessionNode[], message: Renderers["message"]): boolean {
  return nodes.every((node) => {
    if (node.type === "group") return reasoningCompleted(node.children, message)
    if (node.entry.type !== "part") return false
    const item = message(node.entry.ref.messageID)
    if (item?.type !== "assistant") return false
    const part = resolvePart(item, node.entry.ref.partID)
    return part?.type === "reasoning" && part.time?.completed !== undefined
  })
}
