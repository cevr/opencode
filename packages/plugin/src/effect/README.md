# OpenCode V2 Effect Plugin API

The Effect plugin API grants plugins two in-process capabilities:

- `hook` installs behavior at an OpenCode extension point.
- `reload` reruns every transform hook for a stateful domain.

## Defining A Plugin

```ts
import { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"

export default Plugin.define({
  id: "example",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.provider.transform((editor) => {
      editor.update("example", (provider) => {
        provider.name = "Example"
      })
    })
  }),
})
```

Plugin setup registers hooks imperatively through each domain's `hook` method.

Configuration supplied for the plugin is available as `ctx.options`.

Registrations are owned by the plugin scope. Closing the scope removes them automatically; a registration may also be removed early through `dispose`.

## Transform Hooks

Transform hooks contribute to stateful domains. Their editor callbacks are
synchronous, so load effectful data before registering a transform or reloading
its domain:

```ts
yield *
  ctx.agent.transform((agent) => {
    agent.update("reviewer", (item) => {
      item.description = "Reviews code for regressions"
      item.mode = "subagent"
    })
  })
```

Registry reads rebuild synchronously when registrations changed, applying every transform in registration order to a fresh value; unchanged registries return the previous value. Values read earlier are never mutated. Notifications and resource reconciliation run separately from that materialization.

Available transform hooks are namespaced by domain:

```ts
ctx.agent.transform
ctx.command.transform
ctx.integration.transform
ctx.mcp.transform
ctx.model.transform
ctx.provider.transform
ctx.reference.transform
ctx.skill.transform
ctx.tool.transform
ctx.vcs.transform
ctx.websearch.transform
```

Provider transforms contribute provider settings and immutable model definitions. After provider availability is resolved,
model transforms edit the complete active-provider candidate collection in order. Use `ctx.model.transform` for runtime
model restrictions; `editor.provider.get()` reads source templates even when their provider is inactive.

```ts
Effect.gen(function* () {
  yield* ctx.model.transform((editor) => {
    editor
      .list()
      .filter((model) => model.cost.some((tier) => tier.output > 20))
      .forEach((model) => {
        editor.remove(model.providerID, model.id)
      })
  })
})
```

## Runtime Hooks

Runtime hooks intercept live operations rather than rebuilding domain state:

```ts
yield *
  ctx.aisdk.hook(
    "sdk",
    Effect.fn(function* (event) {
      if (event.package !== "@ai-sdk/xai") return
      const mod = yield* Effect.promise(() => import("@ai-sdk/xai"))
      event.sdk = mod.createXai(event.options)
    }),
  )

yield *
  ctx.aisdk.hook("language", (event) =>
    Effect.sync(() => {
      if (event.model.providerID !== "xai") return
      event.language = event.sdk.responses(event.model.modelID)
    }),
  )
```

Hooks run sequentially in registration order. Later hooks observe mutations made by earlier hooks.

Session context is mutable immediately before provider dispatch. `context`, `compaction`, and `generate` (including
prompt-cache warming) are dispatched separately.

> **Prompt-cache warning:** Editing `system`, `tools`, shared `messages`, or cache-affecting `options` (such as
> `reasoningEffort`) on `context` alone, putting request-varying text in `event.system`, or rewriting earlier
> `event.messages` can invalidate the provider prompt cache on follow-up, compaction, and warming requests.

When you want to preserve the prompt cache, prefer registering the same deterministic edits on `context`, `compaction`,
and `generate` unless a request kind intentionally differs (options like `temperature` or `maxTokens` can usually stay
on `context`, and `title` is usually omitted because it uses a separate prompt). For instructions that change during a
session, prefer `ctx.session.instructions.entry` over mutating `event.system`:

```ts
for (const kind of ["context", "compaction", "generate"] as const) {
  yield* ctx.session.hook(kind, (event) =>
    Effect.sync(() => {
      if (event.tools.read) event.tools.read.description = "Read a file using narrow line ranges."
      delete event.tools.write
    }),
  )
}

yield *
  ctx.session.hook("retry", (event) =>
    Effect.sync(() => {
      if (event.attempt >= 3) event.decision = { retry: false }
    }),
  )
```

When a Session finishes model work with no pending input, the `experimental.idle` hook runs just before it goes idle.
It is experimental: its name and shape may still change. It does not run after interruption, failure, or control-only
work such as a manual compaction. Input the hook admits runs in the same execution instead of the Session going idle,
so a plugin that always admits input must bound its own loop.

`event.background` lists background shells and subagents still running for the Session or its descendants. When one of
the Session's own shells or subagents finishes, its notice wakes the Session and the hook runs again, so a plugin that
waits for that work can return. Work a descendant owns, such as a shell a subagent left running, wakes that
descendant instead, so it is listed for information only. Notices admitted with `resume: false`, such as those
recovered after a restart, wait for the next wake instead:

```ts
yield *
  ctx.session.hook("experimental.idle", (event) =>
    event.background.some((work) => work.kind === "subagent" && work.sessionID === event.sessionID)
      ? Effect.void
      : ctx.session
          .synthetic({ sessionID: event.sessionID, text: "Run the tests and fix any failures." })
          .pipe(Effect.ignore),
  )
```

A continuation runs inside the same execution, so a loop that is still going when the server restarts is resumed by
restart recovery and the hook keeps running. Persist your own state if the loop should come back paused. A hook that
fails, fails the execution like any other session hook, so handle errors from slow or remote work such as a judge model
call.

After a restart, `ctx.session.awaited({ sessionID })` (experimental) answers whether a Session's work is still waited on,
by the rows the host itself decides by: `owner` is `"root"`, `"owing"` (a subagent whose parent is due a report) or
`"reported"`, `askedAt` is the time of its newest user message, `claimed` says the host resumes its cut turn, and
`notices` names the shells whose end notice waits for its next turn. Use it to choose between waking a Session and
leaving a message for its next turn. On an older host the method is undefined.

Two experimental hooks mark where the Session goes on, and the host waits for both before it builds the next request,
so what they change (the Session's model, through `ctx.session.switchModel`) serves that request: `experimental.wake`
(`{ sessionID }`) runs once as an execution starts on input (a prompt, a synthetic message, a requested compaction or
move), before that input is delivered, and not for a steer into a running turn or a continuation after a move, reload
or restart; `experimental.compaction.ended` (`{ sessionID, agent, reason, model }`) runs after a compaction completes and
is recorded, before the Session continues, and not for one that fails or is interrupted. A failure in either is logged
and changes nothing else.

An `experimental.search.index` hook decides what the session search index holds, and so all that a search can match,
rank, count, quote or page by. It gets the texts about to be indexed, many at a time: a session's title, a user's message,
an assistant's text, a compaction's summary, a tool call, and a user's own shell turn, whose `input` and `output` come
apart and whole. Each part's `index` is what will be indexed. Change it, to `""` for nothing or to pieces in classes of
your own, or set `withhold` to keep the whole part out:

```ts
yield *
  ctx.session.hook(
    "experimental.search.index",
    ({ parts }) =>
      Effect.sync(() => {
        for (const part of parts) {
          if (part.type === "tool" || part.type === "shell") {
            const secret = part.input.includes(".env")
            part.index.output = secret ? "" : [{ class: "output", text: part.output }]
            part.index.input = [{ class: "said", text: part.input }]
            if (part.type === "tool") part.index.name = [{ class: "said", text: part.name }]
          } else part.index.text = [{ class: "said", text: part.text }]
        }
      }),
    { version: "1", classes: ["said", "output"] },
  )
```

A class says who may find a text. A search that names `classes` answers as if the index held only those: text in another
class, or in none, changes no match, rank, count, snippet, title or page. A search that names none finds all that is not
withheld. Cut a text between words, since a word or a phrase is not found across two classes. Each class is a full-text
table of its own, so keep them few.

There is one index for every session of the database, so the hook decides for all of them, whichever location registered
it. Decide by the text; who searches is settled at the search. To narrow the host's own search tool, wrap it, which is also
how a plugin reads what the index was built by. The fork has no other way to search: no HTTP route does.

```ts
yield *
  ctx.tool.transform((editor) =>
    editor.update("opencode_session_search", (tool) => {
      const { execute } = tool
      tool.execute = (input, call) =>
        execute({ ...input, classes: isRoot(call.sessionID) ? undefined : ["said"] }, call)
    }),
  )
```

When who may read a text depends on the session it is in, name in `extra` the classes that count only there: in listed
`sessions`, or in the sessions in `under` and all below them, looked up as the search runs. `under` on the search itself
leaves every session but one and those below it out:

```ts
search.execute({ query, classes: ["said"], extra: [{ under: [call.sessionID], classes: ["output"] }] }, call)
search.execute({ query, under: call.sessionID }, call)
```

Rows that do not count change nothing in the answer, the order included. For that, such a search does not rank by bm25,
which weighs every row of a table: a phrase adds more the rarer it is among the rows that count, and less in a long text,
while how often a text repeats it adds nothing. A page with a `next` also gives `among`. Send it back with the `offset`, and
later pages run over the rows the first one did: what is written meanwhile neither repeats nor hides a result. An edit, a
deletion or, in a listing, a session that moved up can still shift the pages. `extra` needs `classes` beside it (`[]` for
none) and names at most 1,000 IDs in all, whatever is below them; a search that names more, or has a wrong shape, fails.

None of these inputs is in the tool's schema, so a model that sends one has it dropped. The answer's `decided` (typed
`SessionSearchDecided` in `@opencode/plugin/search-index`, and not shown to a model) is there once any plugin's hook
decides, and only then: `rules` holds each deciding plugin's hook version, and `pending` is true until the index is built
by the rules now registered. While it is, answers are `partial`.

A hook that fails, returns a value or takes over five seconds is asked about each part alone; what it fails on then, or
leaves with a wrong type or an unregistered class, stays out, and the host logs the first such failure. Change `version`
whenever the same text could be decided otherwise, its class included. Another `version` or `classes` empties the index,
overwrites what it held in the database file, and builds it again. The index remembers which plugins decide. While one is
missing, new and changed text stays out and searches stay `partial`, since it may only have failed to load; register the
hook every time the plugin starts, because a start without it makes the index forget the plugin and take all text again.

## Reloading A Domain

When data captured by a transform changes, reload the affected domain:

```ts
Effect.gen(function* () {
  const source = { providers: yield* loadProviders() }

  yield* ctx.provider.transform((editor) => {
    source.providers.forEach((provider) => editor.add(provider))
  })

  source.providers = yield* loadProviders()
  yield* ctx.provider.reload()
})
```

`loadProviders()` returns entries shaped as `{ info: Provider.Info, models: readonly Model.Info[] }`. Provider reloads
also invalidate the active model result, so every model transform runs again with the refreshed definitions. Model
callbacks edit raw overrides; provider defaults are merged once when the result is committed.

Available reload operations are:

```ts
ctx.agent.reload()
ctx.command.reload()
ctx.integration.reload()
ctx.mcp.reload()
ctx.model.reload()
ctx.provider.reload()
ctx.reference.reload()
ctx.skill.reload()
ctx.tool.reload()
ctx.vcs.reload()
ctx.websearch.reload()
```
