import { createMemo, For, Show, createEffect, onMount, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { TextAttributes, ScrollBoxRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import type { SessionInfo } from "@opencode/client"
import { useRoute, useRouteData } from "../../../context/route"
import { useData } from "../../../context/data"
import { useClient } from "../../../context/client"
import { useTheme } from "../../../context/theme"
import { useStorage } from "../../../context/storage"
import { Locale } from "../../../util/locale"
import { Keymap } from "../../../context/keymap"
import { useComposerTab } from "./context"
import { PanelSlot as Slot } from "./panel-slot"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { ownedJobs, sessionActivity, sessionFamily, type SessionActivity } from "../../../util/session"

interface SubagentEntry {
  sessionID: string
  agent: string
  title: string
  activity: SessionActivity | undefined
  // Running jobs in its tree. A subagent stays active while any of them runs.
  jobs: string[]
  current: boolean
  prefix: string
}

const subagentTabMoney = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })

export function SubagentsTab(props: { sessionID: string }) {
  const renderer = useRenderer()
  const route = useRouteData("session")
  const data = useData()
  const client = useClient()
  const theme = useTheme()
  const navigate = useRoute().navigate
  const composer = useComposerTab()
  const shortcuts = Keymap.useShortcuts()

  const session = createMemo(() => data.session.get(props.sessionID))
  const [store, setStore] = createStore({ selected: 0 })
  // The session route remounts on navigation, so the filter lives in TUI memory and only ctrl+a changes it.
  const [filter, updateFilter] = useStorage().memory("subagents-filter", { initial: { active: true } })

  const entries = createMemo<SubagentEntry[]>(() => {
    // Every session's activity, walked again on each status change in any session: only while the tab shows.
    // Closed, the panel mounts with each session view and would pay the walk on every tab switch.
    if (!composer.active("subagents")) return []
    const current = session()
    if (!current) return []

    const sessions = data.session.list()
    const activity = sessionActivity(
      sessions,
      data.session.status,
      (sessionID) => data.shell.listBySession(sessionID).filter((shell) => shell.status === "running").length,
    )
    const jobs = data.job.list(data.session.root(current.id))
    const result = sessionFamily<SessionInfo>(sessions, current.id).map(({ session, prefix }): SubagentEntry => {
      const title = withTimestampedFallback(session)
      const agentMatch = title.match(/@(\w+) subagent/)
      const owned = ownedJobs(jobs, session.id, (id) => data.session.get(id)?.parentID).map((job) => job.id)
      return {
        sessionID: session.id,
        agent: session.agent
          ? Locale.titlecase(session.agent)
          : agentMatch
            ? Locale.titlecase(agentMatch[1])
            : "Subagent",
        title: agentMatch ? title.replace(agentMatch[0], "").trim() || title : title,
        // A running job in its tree (a script, a subagent's work) keeps it active, waiting on that job.
        activity: activity(session.id) ?? (owned.length > 0 ? "waiting" : undefined),
        jobs: owned,
        current: session.id === route.sessionID,
        prefix,
      }
    })

    // Active: its turn runs, or it waits on a shell or subagent of its own that still runs.
    return result.filter((entry) => (entry.activity !== undefined) === filter.active)
  })

  let selectedSessionID = ""
  let wasActive = false
  let scroll: ScrollBoxRenderable | undefined

  const selectedEntry = createMemo(() => entries()[store.selected])
  const ids = createMemo(() => entries().map((entry) => entry.sessionID))

  createEffect(() => {
    const active = composer.active("subagents")
    if (!active) {
      if (wasActive) {
        selectedSessionID = ""
        setStore("selected", 0)
      }
      wasActive = false
      return
    }
    const list = entries()
    if (selectedSessionID !== route.sessionID && list.length > 0) {
      const currentIdx = list.findIndex((e) => e.current)
      const next = currentIdx >= 0 ? currentIdx : 0
      selectedSessionID = route.sessionID
      setStore("selected", next)
      const scrollCurrentIntoView = () => scrollToIndex(next, true)
      scrollCurrentIntoView()
      // The remounted scrollbox finishes layout on the next frame and resets its scroll position.
      renderer.requestAnimationFrame(() => renderer.requestAnimationFrame(scrollCurrentIntoView))
    }
    wasActive = true
    if (store.selected >= list.length) moveTo(Math.max(0, list.length - 1))
  })

  function moveTo(next: number, center = false) {
    setStore("selected", next)
    scrollToIndex(next, center)
  }

  function scrollToIndex(index: number, center: boolean) {
    if (!scroll) return
    if (center) {
      scroll.scrollTo(Math.max(0, index - Math.floor(scroll.viewport.height / 2)))
      return
    }
    if (index >= scroll.scrollTop + scroll.viewport.height) {
      scroll.scrollTo(index - scroll.viewport.height + 1)
    }
    if (index < scroll.scrollTop) {
      scroll.scrollTo(index)
      if (index === 0) scroll.scrollTo(0)
    }
  }

  onMount(() => {
    const cleanup = composer.register({
      id: "subagents",
      label: "Subagents",
      hints: () => {
        const entry = selectedEntry()
        return [
          ...(entry && (entry.activity === "running" || entry.jobs.length > 0)
            ? [{ label: "interrupt", shortcut: shortcuts.get("composer.subagent.interrupt") ?? "" }]
            : []),
          {
            label: `show ${filter.active ? "inactive" : "active"}`,
            shortcut: shortcuts.get("composer.subagent.toggle-activity") ?? "",
          },
        ]
      },
    })
    onCleanup(cleanup)
  })

  Keymap.createLayer(() => ({
    mode: "composer",
    enabled: () => composer.active("subagents"),
    priority: 1,
    commands: [
      {
        id: "composer.subagent.up",
        title: "Previous subagent",
        group: "Composer",
        run() {
          if (store.selected === 0) {
            composer.close()
            return
          }
          moveTo(store.selected - 1, true)
        },
      },
      {
        id: "composer.subagent.down",
        title: "Next subagent",
        group: "Composer",
        run() {
          const list = entries()
          if (list.length === 0) return
          moveTo((store.selected + 1) % list.length, true)
        },
      },
      {
        id: "composer.subagent.select",
        title: "Navigate to subagent",
        group: "Composer",
        run() {
          const entry = entries()[store.selected]
          if (entry) navigate({ type: "session", sessionID: entry.sessionID })
        },
      },
      {
        id: "composer.subagent.toggle-activity",
        title: "Toggle active subagents",
        group: "Composer",
        bind: "ctrl+a",
        run() {
          updateFilter((draft) => (draft.active = !draft.active))
          setStore("selected", 0)
          scroll?.scrollTo(0)
        },
      },
      {
        id: "composer.subagent.interrupt",
        title: "Interrupt subagent",
        group: "Composer",
        run() {
          const entry = selectedEntry()
          if (!entry) return
          if (entry.activity === "running") void client.api.session.interrupt({ sessionID: entry.sessionID })
          entry.jobs.forEach((id) => void client.api.experimental.job.cancel({ id }))
        },
      },
    ],
  }))

  return (
    <Show when={composer.active("subagents")}>
      <scrollbox scrollbarOptions={{ visible: false }} maxHeight={5} ref={(r: ScrollBoxRenderable) => (scroll = r)}>
        <Show
          when={entries().length > 0}
          fallback={<text fg={theme.text.muted}> No {filter.active ? "active" : "inactive"} subagents</text>}
        >
          <For each={entries()}>
            {(entry, index) => {
              const active = createMemo(() => index() === store.selected)
              const cost = createMemo(() => data.session.cost(entry.sessionID))
              const status = createMemo(() => {
                const parts: string[] = []
                if (cost() > 0) parts.push(subagentTabMoney.format(cost()))
                if (entry.activity === "running") parts.push("Running")
                if (entry.activity === "waiting") parts.push("Waiting")
                return parts.join(" · ")
              })
              return (
                <box
                  flexDirection="row"
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={
                    active()
                      ? theme.background.action.primary.focused
                      : entry.current
                        ? theme.background.action.primary.selected
                        : theme.background.action.primary.base
                  }
                  onMouseMove={() => setStore("selected", index())}
                  onMouseUp={() => {
                    setStore("selected", index())
                    navigate({ type: "session", sessionID: entry.sessionID })
                  }}
                >
                  <Slot
                    path="session.composer.panel.row"
                    input={{
                      sessionID: props.sessionID,
                      tab: "subagents",
                      id: entry.sessionID,
                      get ids() {
                        return ids()
                      },
                      label: `${entry.agent}: ${entry.title}`,
                      get selected() {
                        return active()
                      },
                      current: entry.current,
                    }}
                  >
                    <box flexGrow={1} minWidth={0} flexDirection="row">
                      <text
                        fg={
                          active()
                            ? theme.text.action.primary.focused
                            : entry.current
                              ? theme.text.action.primary.selected
                              : theme.text.action.primary.base
                        }
                        attributes={active() ? TextAttributes.BOLD : undefined}
                        wrapMode="none"
                      >
                        {entry.prefix}
                        {entry.agent}: {entry.title}
                      </text>
                    </box>
                    <Show when={status()}>
                      <text fg={active() ? theme.text.action.primary.focused : theme.text.muted} wrapMode="none">
                        {status()}
                      </text>
                    </Show>
                  </Slot>
                </box>
              )
            }}
          </For>
        </Show>
      </scrollbox>
    </Show>
  )
}
