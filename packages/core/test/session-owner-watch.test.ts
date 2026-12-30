// A server that is already up takes the turn of one that dies beside it on the same store, and never a live one's.
import { expect } from "bun:test"
import path from "node:path"
import { AI } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "../../ai/test/lib/testing"
import { languageModel } from "../../ai/test/lib/model"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Environment } from "@opencode/core/environment/index"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Model } from "@opencode/core/model"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Shell } from "@opencode/core/shell"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Context, Effect, Exit, Layer, Scope, Stream } from "effect"
import { recordingEnvironmentLayer } from "./fixture/environment"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { fakeDaemon } from "./fixture/persistent-pty-daemon"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(tempGlobalLayer)

const model = SessionRunnerModel.node.replace(
  Layer.succeed(SessionRunnerModel.Service, {
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    resolve: () =>
      Effect.succeed(
        SessionRunnerModel.resolved(
          languageModel({
            id: "owner",
            provider: "test",
            api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
          }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
          },
        ),
      ),
  }),
)

it.live(
  "a running server leaves a live server's session alone, and takes it once that server is gone",
  () =>
    Effect.gen(function* () {
      const { path: root } = yield* tmpdirScoped()
      const daemon = yield* fakeDaemon()
      const start = Effect.gen(function* () {
        const llm = yield* Layer.build(TestLLM.layer({ fallback: TestLLM.text("ok", "ok") }))
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const context = yield* Layer.buildWithScope(
          AppNodeBuilder.build(
            LayerNode.group([Database.node, PersistentPty.node, Shell.daemonNode, Session.node, SessionRestart.node]),
            [
              Global.node.replace(tempGlobalLayer),
              Database.node.replace(Database.configured({ path: path.join(root, "owner.db") })),
              LayerNodePlatform.aiClient.replace(Layer.succeedContext(Context.pick(AI.Service)(llm))),
              PersistentPty.node.replace(PersistentPty.configured(daemon.options)),
              Environment.node.replace(recordingEnvironmentLayer([])),
              Watcher.node.replace(Watcher.configured({ enabled: false })),
              offlineModels,
              model,
            ],
          ),
          scope,
        )
        return {
          scope,
          sessions: Context.get(context, Session.Service),
          llm: Context.get(llm, TestLLM.Test),
          sweep: Context.get(context, SessionRestart.Service).resumeSuspendedSessions,
        }
      })

      const running = yield* start
      yield* running.sweep
      const owner = yield* start
      yield* owner.llm.always(Stream.never)
      const { id: sessionID } = yield* owner.sessions.create({
        title: "owner",
        location: { directory: AbsolutePath.make(root) },
        agent: Agent.ID.make("build"),
        model: Model.Ref.make({ id: Model.ID.make("owner"), providerID: Provider.ID.make("test") }),
      })
      yield* owner.sessions.prompt({ sessionID, text: "the prompt" })
      yield* owner.llm.wait(1)

      // Longer than it takes the running server to look: the owner says nothing all the while.
      yield* Effect.sleep("6 seconds")
      expect(yield* running.llm.requests()).toEqual([])

      yield* Scope.close(owner.scope, Exit.void)
      yield* running.llm.wait(1)
      yield* running.sessions.wait(sessionID)
      expect(JSON.stringify((yield* running.llm.requests())[0]!.messages)).toContain("the prompt")
    }),
  30_000,
)
