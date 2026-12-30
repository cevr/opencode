import { Plugin } from "@opencode/plugin/tui"

// Hands the app's session data to the test that runs it.
export default Plugin.define({
  id: "fixture.session-data",
  setup(context) {
    ;(globalThis as { fixtureSessionData?: unknown }).fixtureSessionData = context.data
  },
})
