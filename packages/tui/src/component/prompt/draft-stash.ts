import type { WidthMethod } from "@opentui/core"
import { appendPrompt, removePrompt, type PromptInfo } from "../../prompt/history"
import type { PromptRef } from "./index"

// Holds one in-progress draft per tab across Prompt remounts. A draft is
// consumed on take: restoring it moves it out of the stash, so a stale copy
// never shadows newer input.
export type DraftEntry = { prompt: PromptInfo; cursor: number }

const byTab = new Map<string | undefined, DraftEntry>()

export function takeDraft(sessionID: string | undefined) {
  const entry = byTab.get(sessionID)
  byTab.delete(sessionID)
  return entry
}

export function saveDraft(sessionID: string | undefined, entry: DraftEntry) {
  byTab.set(sessionID, entry)
}

/**
 * Every draft this process holds, by tab: each mounted composer's current prompt and cursor, and each stashed one. A
 * restart onto a new build (context/update-restart.tsx) carries them to the next process, and watches them for edits.
 */
export function allDrafts(): Array<[string | undefined, DraftEntry]> {
  const drafts = new Map(byTab)
  for (const [sessionID, composer] of composers) {
    const prompt = composer.current
    // Through JSON: the composer's prompt is a store proxy, which structuredClone refuses.
    if (prompt.text) drafts.set(sessionID, { prompt: JSON.parse(JSON.stringify(prompt)), cursor: composer.cursor })
  }
  return [...drafts]
}

// Prompts an undo or revert appended, oldest first, so redo can take them back while keeping
// whatever was typed after them.
const restored = new Map<string, { prompt: PromptInfo; at: number }[]>()

const composers = new Map<string | undefined, PromptRef>()

/** Marks a tab's mounted composer as the one {@link appendToSessionPrompt} writes to; returns its unregister. */
export function registerComposer(sessionID: string | undefined, composer: PromptRef) {
  composers.set(sessionID, composer)
  return () => {
    if (composers.get(sessionID) === composer) composers.delete(sessionID)
  }
}

/**
 * Appends a prompt that comes back after an await (an undo or revert) to a session's composer if one is mounted, else
 * to its stashed draft, after anything already typed there. A session view remounts with its tab, so the composer it
 * started with may be gone by then. Records where it went so a redo can take it back, unless the restore commits
 * its revert or never staged one and passes `{ redoable: false }`. `separator` goes between what was there and the
 * prompt (a blank line by default). Returns the composer it wrote to.
 */
export function appendToSessionPrompt(
  sessionID: string,
  prompt: PromptInfo,
  widthMethod: WidthMethod,
  options?: { redoable?: boolean; separator?: string },
) {
  const composer = composers.get(sessionID)
  if (!composer) {
    const draft = takeDraft(sessionID)?.prompt
    const separator = options?.separator ?? "\n\n"
    const at = draft?.text.length ? draft.text.length + separator.length : 0
    saveDraft(sessionID, {
      prompt: draft ? appendPrompt(draft, prompt, widthMethod, separator) : prompt,
      cursor: Infinity,
    })
    if (options?.redoable !== false) record(sessionID, prompt, at)
    return
  }
  composer.setMode("normal")
  const before = composer.current
  const separator = options?.separator ?? "\n\n"
  // The store write merges into the object this proxy reads, so measure before it changes.
  const at = before.text.length ? before.text.length + separator.length : 0
  composer.set(appendPrompt(before, prompt, widthMethod, separator))
  if (options?.redoable !== false) record(sessionID, prompt, at)
  return composer
}

function record(sessionID: string, prompt: PromptInfo, at: number) {
  const entries = restored.get(sessionID) ?? []
  restored.set(sessionID, entries)
  entries.push({ prompt, at })
}

/** Drops the redo record after a submit or clear, which already took the restored text back. */
export function forgetRestoredSessionPrompt(sessionID: string | undefined) {
  if (sessionID) restored.delete(sessionID)
}

/** Takes back the prompts a redo restored, leaving text typed after them. A remounted view reads its stashed draft. */
export function clearRestoredSessionPrompt(sessionID: string, widthMethod: WidthMethod) {
  const entries = restored.get(sessionID)
  if (!entries) return
  restored.delete(sessionID)
  const clear = (current: PromptInfo) =>
    entries.reduceRight((prompt, entry) => removePrompt(prompt, entry.prompt, entry.at, widthMethod), current)
  const composer = composers.get(sessionID)
  if (composer) {
    const next = clear(composer.current)
    if (next !== composer.current) composer.set(next)
    return
  }
  const draft = takeDraft(sessionID)
  if (!draft) return
  saveDraft(sessionID, { prompt: clear(draft.prompt), cursor: draft.cursor })
}
