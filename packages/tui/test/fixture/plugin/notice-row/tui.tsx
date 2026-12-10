import { Plugin } from "@opencode/plugin/tui"

// Claims the notices that are no completion; completions keep the host's own row.
export default Plugin.define({
  id: "fixture.notice-row",
  setup(context) {
    context.ui.slot({
      replace: "session.message.notice",
      render: (input) => <text>Notice claimed: {input.messageID}</text>,
    })
  },
})
