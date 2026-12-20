import { Plugin } from "@opencode/plugin/tui"

// Reports the transcript overlay's open folds over the transcript's top row, and folds the first one when clicked:
// left of column 50 with toggle(), from it on with toggle(3), as an overlay three rows tall would.
// With none listed it draws nothing, so the transcript's top row shows.
export default Plugin.define({
  id: "fixture.transcript-folds",
  setup(context) {
    context.ui.slot({
      append: "session.transcript.overlay",
      render: (input) => {
        const folds = () => input.folds ?? []
        return (
          <box
            height={folds().length > 0 ? 1 : 0}
            backgroundColor={context.theme.background.base}
            onMouseUp={(event) => (event.x >= 50 ? folds()[0]?.toggle(3) : folds()[0]?.toggle())}
          >
            <text>
              Folds {folds().length}:{" "}
              {folds()
                .map((fold) => `header=${fold.header} last=${fold.last} ${fold.words}|${fold.narrow}`)
                .join("; ")}
            </text>
          </box>
        )
      },
    })
  },
})
