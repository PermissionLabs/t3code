import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as DelegatedTaskLifecycleReactor from "./DelegatedTaskLifecycleReactor.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for lifecycle records"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = DelegatedTaskLifecycleReactor.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "delegated-task-lifecycle" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provide(
    Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
      offer: () => Effect.void,
      take: Effect.never,
    }),
  ),
  Layer.provideMerge(ServerSettings.layerTest({ delegatedTaskLifecycle: true })),
);

const createThread = (threadId: ThreadId, title: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:delegated-task-lifecycle"),
      title,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    return (yield* orchestrator.getThreadProjection(threadId)).thread;
  });

it.layer(layerTest)("a delegated task's thread here", (it) => {
  it.effect("records each task but wakes only once for a manual close", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const reactor = yield* DelegatedTaskLifecycleReactor.DelegatedTaskLifecycleReactor;
      const now = yield* DateTime.now;
      const parent = yield* createThread(ThreadId.make("thread:lifecycle-parent"), "Parent");
      const created = yield* createThread(ThreadId.make("thread:lifecycle-child"), "Child");
      const taskId = NodeId.make("node:lifecycle-task");
      yield* sink.write({
        commandId: CommandId.make("command:seed:lifecycle"),
        events: [
          {
            id: EventId.make("event:seed-child-lineage:lifecycle"),
            type: "thread.metadata-updated",
            threadId: created.id,
            occurredAt: now,
            payload: {
              ...created,
              createdBy: "agent",
              creationSource: "mcp",
              lineage: {
                parentThreadId: parent.id,
                relationshipToParent: "subagent",
                rootThreadId: parent.id,
              },
            },
          },
          {
            id: EventId.make("event:seed-task:lifecycle"),
            type: "subagent.updated",
            threadId: parent.id,
            nodeId: taskId,
            driver,
            occurredAt: now,
            payload: {
              id: taskId,
              threadId: parent.id,
              runId: null,
              parentNodeId: NodeId.make("node:lifecycle-parent-root"),
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: created.id,
              nativeTaskRef: null,
              prompt: "Check the build.",
              title: "Build check",
              model: null,
              status: "completed",
              result: "Green.",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      const first = (yield* orchestrator.getThreadProjection(parent.id)).subagents[0]!;
      const followUp = NodeId.make("node:lifecycle-follow-up");
      yield* sink.write({
        commandId: CommandId.make("command:seed:follow-up"),
        events: [
          {
            id: EventId.make("event:seed:follow-up"),
            type: "subagent.updated",
            threadId: parent.id,
            nodeId: followUp,
            driver,
            occurredAt: now,
            payload: { ...first, id: followUp },
          },
        ],
      });
      const changeChild = (type: "thread.settle" | "thread.unsettle", name: string) =>
        orchestrator
          .dispatch(
            type === "thread.settle"
              ? { type, commandId: CommandId.make(`command:${name}`), threadId: created.id }
              : {
                  type,
                  commandId: CommandId.make(`command:${name}`),
                  threadId: created.id,
                  reason: "user",
                },
          )
          .pipe(
            Effect.map((result) => result.storedEvents.map((stored) => stored.event)),
            Effect.tap((events) => Effect.forEach(events, reactor.handle, { discard: true })),
          );
      const read = orchestrator.getThreadProjection(parent.id).pipe(
        Effect.map((projection) => ({
          states: projection.subagents.map((task) => task.childLifecycle?.state),
          notices: projection.messages
            .filter((message) => message.notification?.source.kind === "delegated_task")
            .map((message) => message.text),
        })),
      );

      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ delegatedTaskLifecycle: false });
      const automatic = yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("command:auto"),
        threadId: created.id,
        snapshotAt: now,
      });
      yield* Effect.forEach(automatic.storedEvents, ({ event }) => reactor.handle(event));
      assert.deepEqual(yield* read, { states: [undefined, undefined], notices: [] });
      yield* settings.updateSettings({ delegatedTaskLifecycle: true });
      yield* Effect.forEach(automatic.storedEvents, ({ event }) => reactor.handle(event));
      assert.deepEqual(yield* read, { states: ["settled", "settled"], notices: [] });
      const resumed = yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:follow-up"),
        threadId: created.id,
        messageId: MessageId.make("message:follow-up"),
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
        text: "One more check",
        attachments: [],
      });
      yield* Effect.forEach(resumed.storedEvents, ({ event }) => reactor.handle(event));
      assert.deepEqual(yield* read, { states: ["active", "active"], notices: [] });
      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId: created.id,
        commandId: CommandId.make("command:stop"),
      });
      const settled = yield* changeChild("thread.settle", "settle-child");
      // The same event seen again, as after a replay, tells the parent nothing more.
      yield* Effect.forEach(settled, reactor.handle, { discard: true });
      const afterSettle = yield* read;
      assert.deepEqual(afterSettle.states, ["settled", "settled"]);
      assert.equal(afterSettle.notices.length, 1);
      yield* changeChild("thread.unsettle", "unsettle-child");
      yield* Effect.forEach(settled, reactor.handle, { discard: true });
      const afterUnsettle = yield* read;
      assert.deepEqual(afterUnsettle.states, ["active", "active"]);
      assert.equal(afterUnsettle.notices.length, 1);
      yield* changeChild("thread.settle", "settle-again");
      assert.equal((yield* read).notices.length, 2);
      yield* changeChild("thread.unsettle", "reopen");
      const agentClose = yield* orchestrator.dispatch({
        type: "thread.settle",
        byAgent: true,
        commandId: CommandId.make("command:self-settle"),
        threadId: created.id,
      });
      yield* Effect.forEach(agentClose.storedEvents, ({ event }) => reactor.handle(event));
      assert.deepEqual((yield* read).states, ["settled", "settled"]);
      assert.equal((yield* read).notices.length, 2);
      const archive = yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive"),
        threadId: created.id,
      });
      yield* Effect.forEach(archive.storedEvents, ({ event }) => reactor.handle(event));
      assert.equal((yield* read).notices.length, 3);
      // Stop between commits. A fresh subscription must reconcile both tasks before going live.
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:delete"),
        threadId: created.id,
      });
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      assert.deepEqual(yield* projections.pendingLocalChildLifecycles, [created.id]);
      const afterSequence = yield* orchestrator.latestEventSequence;
      yield* reactor.start();
      yield* orchestrator
        .streamStoredEventsFrom({
          threadId: parent.id,
          afterSequence,
          eventType: "subagent.updated",
        })
        .pipe(Stream.runHead);
      assert.deepEqual(yield* projections.pendingLocalChildLifecycles, []);
      assert.deepEqual((yield* read).states, ["deleted", "deleted"]);
      assert.equal((yield* read).notices.length, 4);
    }),
  );
});
