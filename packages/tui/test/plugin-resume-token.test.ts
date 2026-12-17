import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createPluginContext, type Registry, type usePluginHost } from "../src/plugin/api"

type Host = ReturnType<typeof usePluginHost>

const contextOf = (resumeToken?: string) =>
  createRoot(() => {
    const registry: Registry = { has: () => false, set: () => {}, remove: () => {}, active: () => true }
    const host = {
      app: { version: "test", channel: "test" },
      client: { api: {} },
      keymap: {},
      shortcuts: {},
      keymapState: {},
      sessionTabs: { claimProgramStatus: () => ({ release() {} }) },
    } as unknown as Host
    const owned: Array<() => Promise<void>> = []
    const context = createPluginContext({
      host,
      id: "test",
      options: undefined,
      owned,
      registry,
      ...(resumeToken === undefined ? {} : { resumeToken }),
    })
    return { context, dispose: () => Promise.all(owned.map((run) => run())) }
  })

test("a plugin context hands the terminal's resume token to TUI plugins, and none when the terminal gave none", () => {
  const withToken = contextOf("resume-token-test")
  expect(withToken.context.resumeToken).toBe("resume-token-test")
  void withToken.dispose()
  const without = contextOf()
  expect(without.context.resumeToken).toBeUndefined()
  void without.dispose()
})
