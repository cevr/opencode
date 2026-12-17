export function canonicalToolName(name: string) {
  if (name === "bash") return "shell"
  if (name === "task") return "subagent"
  if (name === "apply_patch") return "patch"
  return name
}

export function finiteNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return
  return value
}

function primitiveEntries(input: Record<string, unknown>, omit: readonly string[] = []) {
  return Object.entries(input).filter(
    ([key, value]) =>
      !omit.includes(key) && (typeof value === "string" || typeof value === "number" || typeof value === "boolean"),
  )
}

export function primitiveInputSummary(input: Record<string, unknown>, omit: readonly string[] = []) {
  const entries = primitiveEntries(input, omit)
  if (entries.length === 0) return ""
  return `[${entries.map(([key, value]) => `${key}=${String(value)}`).join(", ")}]`
}

export type ExecuteCall = {
  tool: string
  status: "running" | "completed" | "error" | "interrupted"
  input?: Record<string, unknown>
}

export function executeCalls(value: unknown): ExecuteCall[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((call) => {
    if (!isRecord(call)) return []
    const tool = call.tool
    const status = call.status
    if (
      typeof tool !== "string" ||
      (status !== "running" && status !== "completed" && status !== "error" && status !== "interrupted")
    )
      return []
    return [{ tool, status, input: isRecord(call.input) ? call.input : undefined }]
  })
}

export function executeCallSummary(call: ExecuteCall) {
  const args = primitiveInputSummary(call.input ?? {}).replace(/\s+/g, " ")
  return `${call.tool}${args ? ` ${args}` : ""}`
}

type HttpUrl = { head: string; rest: string }

export function fitExecuteCallSummary(call: ExecuteCall, maxWidth: number) {
  const full = executeCallSummary(call)
  if (!Number.isFinite(maxWidth) || maxWidth <= 0) return full
  let overflow = stringWidth(full) - maxWidth
  if (overflow <= 0) return full

  const entries = primitiveEntries(call.input ?? {}).map(([key, value]) => {
    const raw = String(value).replace(/\s+/g, " ")
    return { label: key.replace(/\s+/g, " "), raw, url: parseHttpUrl(raw) }
  })
  if (!entries.some((entry) => entry.url !== undefined)) return full

  const values = entries.map((entry) => entry.raw)
  const trim = (mode: "url-path" | "other" | "url-host") => {
    entries.forEach((entry, index) => {
      if (overflow <= 0 || (mode === "other") === Boolean(entry.url)) return
      const width = stringWidth(values[index]!)
      const min =
        mode === "url-path"
          ? Math.min(
              width,
              stringWidth(entry.url!.head) + (entry.url!.rest.startsWith("/") ? 2 : entry.url!.rest ? 1 : 0),
            )
          : mode === "other"
            ? width <= 4
              ? width
              : 1
            : 1
      const limit = Math.max(min, width - overflow)
      if (limit >= width) return
      const next = entry.url ? shortenUrl(entry.url, limit) : Locale.truncateWidth(values[index]!, limit)
      values[index] = next
      overflow -= width - stringWidth(next)
    })
  }
  trim("url-path")
  trim("other")
  const urlWidth = entries.reduce((sum, entry, index) => sum + (entry.url ? stringWidth(values[index]!) : 0), 0)
  if (overflow > 0 && overflow < urlWidth) trim("url-host")

  return `${call.tool} [${entries.map((entry, index) => `${entry.label}=${values[index]!}`).join(", ")}]`
}

function parseHttpUrl(value: string): HttpUrl | undefined {
  const trimmed = value.trim()
  const match = trimmed.match(/^(https?:\/\/)([^/?#\\]+)/i)
  if (!match) return
  const parsed = URL.parse(trimmed)
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return
  const authority = match[2]!
  const at = authority.lastIndexOf("@")
  const head = at === -1 ? `${match[1]!}${authority}` : `${match[1]!}…@${authority.slice(at + 1)}`
  return { head, rest: trimmed.slice(match[0].length) }
}

function shortenUrl(url: HttpUrl, maxWidth: number) {
  const base = `${url.head}${url.rest}`
  if (stringWidth(base) <= maxWidth) return base
  if (!url.rest.startsWith("/")) return Locale.truncateWidth(base, maxWidth)
  const cut = url.rest.search(/[?#]/)
  const pathname = cut === -1 ? url.rest : url.rest.slice(0, cut)
  const segments = pathname.split("/").filter(Boolean)
  if (segments.length < 2) return Locale.truncateWidth(base, maxWidth)
  const compact = `${url.head}/…/${segments.at(-1)!}${pathname.endsWith("/") ? "/" : ""}${cut === -1 ? "" : url.rest.slice(cut)}`
  return stringWidth(compact) <= maxWidth ? compact : Locale.truncateWidth(base, maxWidth)
}

export function webSearchProviderName(provider: unknown) {
  if (typeof provider !== "string" || !provider) return ""
  if (provider === "opencode") return "OpenCode"
  return `${provider[0].toUpperCase()}${provider.slice(1)}`
}

export function webSearchProviderLabel(provider: unknown) {
  const name = webSearchProviderName(provider)
  return name ? `Web Search via ${name}` : "Web Search"
}

export function toolDisplayMetadata(state: unknown): Record<string, unknown> {
  if (!state || typeof state !== "object" || Array.isArray(state)) return {}
  if (!("status" in state) || state.status === "streaming") return {}
  if (!("metadata" in state) || !state.metadata || typeof state.metadata !== "object") return {}
  if (Array.isArray(state.metadata)) return {}
  return state.metadata as Record<string, unknown>
}

export function toolDisplayContent(state: SessionMessageAssistantTool["state"]) {
  if (state.status === "streaming" || state.status === "running") return []
  return state.content ?? []
}

/**
 * A shell call that acts on a handle rather than running a command: `{ action: "check", id }` checks it,
 * `{ action: "wait", id }` waits on it, `{ action: "kill", id }` stops it, `{ action: "list" }` lists the
 * session's shells. Its row's words. Older transcripts' flag forms (`{ id }`, `{ id, wait }`,
 * `{ id, kill: true }`, `{ list: true }`) read the same.
 */
export function shellActionSummary(input: Record<string, unknown>) {
  const action = input.action
  if (action === "run" || (action === undefined && typeof input.command === "string")) return undefined
  if (action === "list" || (action === undefined && input.list === true)) return "Listed shells"
  if (typeof input.id !== "string") return undefined
  if (action === "kill" || (action === undefined && input.kill === true)) return `Killed ${input.id}`
  if (action === "wait" || (action === undefined && input.wait !== undefined)) return `Waited on ${input.id}`
  return `Checked ${input.id}`
}

/**
 * The output text of a shell call: its content's text, less the handle's header line (`sh_… · exited 0 · 1.2 s`),
 * which a call that returns a handle (`metadata.id`) puts first as its own part.
 */
export function shellOutputText(state: SessionMessageAssistantTool["state"], metadata: Record<string, unknown>) {
  if (state.status === "streaming") return undefined
  const texts = toolDisplayContent(state).flatMap((content) =>
    content.type === "text" ? [content.text] : [content.name ?? content.uri],
  )
  return (typeof metadata.id === "string" && metadata.id.startsWith("sh_") ? texts.slice(1) : texts).join("\n")
}

export function nonEmptyToolContent<T>(content: ReadonlyArray<T> | undefined): [T, ...T[]] | undefined {
  if (!content) return undefined
  const [first, ...rest] = content
  return first === undefined ? undefined : [first, ...rest]
}
import type { SessionMessageAssistantTool } from "@opencode/client/promise"
import { Locale } from "./locale"
import { isRecord } from "./record"
import { stringWidth } from "./string-width"
