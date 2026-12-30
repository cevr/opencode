// Holds a store's owner lock as a server process does, and prints its instance ID. Ends when killed or told to exit.
import { DatabaseOwner } from "@opencode/core/database/owner"
import { Effect } from "effect"

await Effect.runPromise(
  Effect.gen(function* () {
    const owner = yield* DatabaseOwner.make(process.argv[2]!)
    console.log(owner.id)
    yield* Effect.promise(() => new Promise((resolve) => process.stdin.once("data", resolve)))
  }).pipe(Effect.scoped),
)
process.exit(0)
