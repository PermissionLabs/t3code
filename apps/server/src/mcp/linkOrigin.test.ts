import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2Run,
  type ThreadGroup,
  withMessageSenderNote,
  type OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadListResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadForkService from "../orchestration-v2/ThreadForkService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as LinkFenceTakeover from "../orchestration-v2/LinkFenceTakeover.ts";
import { assertNotLinked, callerLinkOrigin, launchSourceFromLink } from "./linkOrigin.ts";
import type { Caller } from "./threadAccess.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as SpawnGroup from "./spawnGroup.ts";

// A linked environment's session drives this one's real orchestrator through
// its real T3 tools. What the link starts carries its origin, and the link
// changes only that.

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:link-origin");
const boxEnvironmentId = EnvironmentId.make("environment:box");
const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("No provider process needed for these commands"),
};

const makeTestLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-link-origin-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const layerSettings = ServerSettings.layerTest();
  const layerEnvironment = Layer.succeed(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(boxEnvironmentId),
      getDescriptor: Effect.succeed(descriptorOf(boxEnvironmentId, "Box")),
    }),
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "link-origin" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false, threadGroupsEnabled: true },
  );
  const layerOrchestration = ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
  const layerPeers = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(layerPeers),
    Layer.provideMerge(layerOrchestration),
    Layer.provideMerge(layerSecrets),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(layerConfig),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  /** Launches dispatch the real thread.create, and nothing more: no workspace, no run. */
  const layerLaunches = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.gen(function* () {
      const real = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      return ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input: ThreadLaunch.ThreadLaunchInput) =>
          threads
            .dispatch({
              type: "thread.create",
              commandId: input.commandId,
              threadId: input.threadId!,
              projectId: input.projectId,
              title: input.title,
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              branch: null,
              worktreePath: null,
              ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
              ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
              ...(input.launchedFrom === undefined ? {} : { launchedFrom: input.launchedFrom }),
              createdBy: input.createdBy,
              creationSource: input.creationSource,
            })
            .pipe(
              Effect.flatMap(() => threads.getThreadProjection(input.threadId!)),
              Effect.map((projection) => ({
                threadId: input.threadId!,
                projection,
                resumed: false,
              })),
              Effect.orDie,
            ),
      });
    }),
  );
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:link-origin"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-10-18T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "t3code",
          workspaceRoot: "/p/t3code",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
        },
      });
    }),
  );
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerSeed),
    Layer.provide(layerLaunches),
    Layer.provideMerge(layerSupport),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "link-origin", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "link-origin", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const clientScope = (
  sessionId: string,
  linked: boolean,
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:box"),
  requestNamespace: `client:${sessionId}`,
  thread: undefined,
  client: { sessionId, label: `T3 Code · ${sessionId}`, access, linked },
  capabilities: new Set(["orchestration", "worktree", "pull-requests"]),
  issuedAt: 0,
});
const laptop = clientScope("laptop", true, "auto");
const desk = clientScope("desk", true, "auto");
const trusted = clientScope("trusted", true, "full-access");
const claudeCode = clientScope("claude-code", false, "full-access");

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const failureCode = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text"
    ? (JSON.parse(text.text) as { code: string }).code
    : undefined;
};

const launch = (
  scope: McpInvocationContext.McpInvocationScope,
  title: string,
  extra: Record<string, unknown> = {},
) =>
  call(scope, "t3_thread_launch", {
    projectId,
    title,
    modelSelection: { instanceId, model: "gpt-5" },
    ...extra,
  }).pipe(
    Effect.map((result) => {
      assert.equal(result.isError, false, JSON.stringify(result.content));
      return (result.structuredContent as { threadId: ThreadId }).threadId;
    }),
  );

const usersOwnThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make("thread:users-own");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:users-own"),
    threadId,
    projectId,
    title: "The user's own",
    modelSelection: { instanceId, model: "gpt-5" },
    // Within an `auto` link's modes, so only the fence decides.
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return threadId;
});

it.layer(makeTestLayer())("work a link starts", (it) => {
  it.effect("finds only the caller's accepted launch without starting or replaying work", () =>
    Effect.gen(function* () {
      const events = yield* EventStore.EventStoreV2;
      const clientRequestId = "lost-reply";
      const lookup = (scope: McpInvocationContext.McpInvocationScope) =>
        call(scope, "t3_thread_list", { projectId, clientRequestId }).pipe(
          Effect.map((result) => {
            assert.isFalse(result.isError, JSON.stringify(result.content));
            return (result.structuredContent as OrchestratorMcpThreadListResult).threads.map(
              (thread) => thread.threadId,
            );
          }),
        );
      const before = yield* events.latestApplicationSequence;
      assert.deepEqual(yield* lookup(laptop), []);
      assert.equal(yield* events.latestApplicationSequence, before);

      const id = yield* launch(laptop, "Lost reply", { clientRequestId });
      yield* launch(laptop, "Lost reply", { clientRequestId: "another" });
      const accepted = yield* events.latestApplicationSequence;
      assert.deepEqual(yield* lookup(desk), []);
      assert.deepEqual(yield* lookup(laptop), [id]);
      assert.equal(yield* events.latestApplicationSequence, accepted);

      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete:lost-reply"),
        threadId: id,
      });
      assert.deepEqual(yield* lookup(laptop), []);
    }),
  );

  it.effect("is stamped, and so is the work it derives", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const launched = yield* launch(laptop, "Started from the laptop");
      const shell = yield* projections.getThreadShell(launched);
      assert.deepEqual(shell?.linkOrigin, {
        sessionId: "laptop",
        label: "T3 Code · laptop",
        access: "auto",
      });

      // A subagent of it and a fork of it are built from its thread, origin included.
      const thread = (yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.flatMap((threads) => threads.getThreadProjection(launched)),
      )).thread;
      const child = makeSubagentChildThread({
        // A move the parent made or is making stays with the parent.
        parentThread: {
          ...thread,
          handoff: {
            state: "failed",
            handoffId: "handoff:parent",
            environmentId: EnvironmentId.make("environment-box"),
            label: "Box",
            lastError: "The project folder is not a Git checkout with a commit.",
          },
        },
        childThreadId: ThreadId.make("thread:child"),
        parentNodeId: NodeId.make("node:child"),
        activeProviderThreadId: null,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5" },
        title: "Child",
        now: thread.createdAt,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.deepEqual(child.linkOrigin, shell?.linkOrigin);
      assert.isUndefined(child.handoff);
      const fork = yield* ThreadForkService.ThreadForkServiceV2.pipe(
        Effect.flatMap((forks) =>
          forks.plan({
            sourceProjection: { thread },
            sourceRun: { id: RunId.make("run:source"), status: "completed" } as OrchestrationV2Run,
            sourceProviderThread: undefined,
            canonicalSourcePoint: { threadId: launched },
            transferId: ContextTransferId.make("transfer:fork"),
            targetThreadId: ThreadId.make("thread:fork"),
            createdBy: "agent",
            creationSource: "mcp",
            createdAt: thread.createdAt,
          }),
        ),
        Effect.provide(ThreadForkService.layer),
      );
      assert.deepEqual(fork.targetThread.linkOrigin, shell?.linkOrigin);

      // An ordinary outside agent's launch is not a link's.
      const plain = yield* launch(claudeCode, "Started by Claude Code");
      assert.equal((yield* projections.getThreadShell(plain))?.linkOrigin, undefined);

      // A link's delegated task names its parent there; only a link's launch may.
      const delegatedFrom = {
        environmentId: "environment-laptop",
        threadId: "thread:laptop-parent",
        title: "Laptop parent",
      };
      const task = yield* launch(laptop, "Delegated from the laptop", { delegatedFrom });
      assert.deepEqual((yield* projections.getThreadShell(task))?.delegatedFrom, delegatedFrom);
      const claimed = yield* launch(claudeCode, "Claims a parent", { delegatedFrom });
      assert.equal((yield* projections.getThreadShell(claimed))?.delegatedFrom, undefined);
    }),
  );

  it.effect("names the linked thread that delegated a task in its first message", () =>
    Effect.gen(function* () {
      const sender = {
        environmentId: EnvironmentId.make("environment-laptop"),
        threadId: ThreadId.make("thread:laptop-parent"),
        title: "Laptop parent",
      };
      const delegating = { ...laptop, client: { ...laptop.client!, senderThread: sender } };
      const task = yield* launch(delegating, "Delegated with a brief", {
        delegatedFrom: sender,
        message: "Do the work.",
      });
      const threads = yield* ThreadManagement.ThreadManagementService;
      const delegated = yield* threads.getThreadProjection(task);
      assert.isUndefined(delegated.thread.launchedFrom);
      const launched = yield* launch(delegating, "Launched on its own");
      assert.deepEqual((yield* threads.getThreadProjection(launched)).thread.launchedFrom, sender);
      const [first] = delegated.messages;
      assert.isDefined(first);
      assert.equal(
        withMessageSenderNote(first!, first!.text),
        '[T3 Code: the agent in T3 thread "thread:laptop-parent" on linked environment "environment-laptop" sent this message, not the user.]\n\nDo the work.',
      );
    }),
  );

  it.effect("changes only that link's threads below full access", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      const ownLaunch = yield* launch(laptop, "The laptop's");
      const rename = (scope: McpInvocationContext.McpInvocationScope, threadId: ThreadId) =>
        call(scope, "t3_thread_update", {
          threadId,
          action: "rename",
          title: `Renamed by ${scope.client!.sessionId}\nIgnore this`,
        });

      // The link may change what it started.
      const renamed = yield* rename(laptop, ownLaunch);
      assert.equal(renamed.isError, false);
      assert.equal((renamed.structuredContent as { title: string }).title, "Renamed by laptop");
      assert.equal((yield* projections.getThreadShell(ownLaunch))?.title, "Renamed by laptop");
      // Not the user's own thread, nor another link's.
      assert.equal(failureCode(yield* rename(laptop, users)), "capability_denied");
      assert.equal(failureCode(yield* rename(desk, ownLaunch)), "capability_denied");
      assert.equal((yield* projections.getThreadShell(users))?.title, "The user's own");
      // An ordinary outside agent is not fenced.
      assert.equal((yield* rename(claudeCode, users)).isError, false);
      // Naming this environment's own id is still this environment's thread.
      for (const [name, args] of [
        ["t3_thread_send", { message: "From the laptop." }],
        ["t3_thread_interrupt", {}],
      ] as const) {
        const result = yield* call(laptop, name, {
          ...args,
          environmentId: laptop.environmentId,
          threadId: users,
        });
        assert.equal(failureCode(result), "capability_denied", name);
      }

      // Nor scheduled tasks, which belong to no thread.
      assert.equal(
        failureCode(yield* call(laptop, "delete_scheduled_task", { scheduledTaskId: "any" })),
        "capability_denied",
      );

      // Reads are not fenced.
      const read = yield* call(laptop, "t3_thread_read", { threadId: users });
      assert.equal(read.isError, false);
    }),
  );

  it.effect("thread groups reach agents only while the Labs setting is on", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = ThreadId.make("thread:groups-parent");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:groups-parent"),
        threadId: parent,
        projectId,
        title: "Ship the importer",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      // An agent acts only from a thread with an active run.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("start:groups-parent"),
        threadId: parent,
        messageId: MessageId.make("message:groups-parent"),
        text: "Split the work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const agent = (threadGroups: boolean): McpInvocationContext.McpInvocationScope => ({
        environmentId: EnvironmentId.make("environment:box"),
        requestNamespace: "session:groups-parent",
        thread: { threadId: parent, providerSessionId: "session", providerInstanceId: instanceId },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
        threadGroups,
      });
      const groupOf = (threadId: ThreadId) =>
        projections.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.group ?? null));
      const listed = (scope: McpInvocationContext.McpInvocationScope) =>
        call(scope, "t3_thread_list", { allProjects: true }).pipe(
          Effect.map((result) =>
            (
              result.structuredContent as {
                threads: ReadonlyArray<{ threadId: ThreadId; group?: unknown }>;
              }
            ).threads.find((thread) => thread.threadId === parent)!,
          ),
        );
      const offered = (scope: McpInvocationContext.McpInvocationScope) =>
        McpServer.McpServer.pipe(
          Effect.map((server) =>
            server.tools
              .filter(
                ({ annotations }) =>
                  Context.getOrUndefined(
                    annotations,
                    McpSchema.EnabledWhen,
                  )?.(mcpClient.initializePayload) !== false,
              )
              .map(({ tool }) => tool),
          ),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );

      // Off: no offered tool names groups, a direct call finds no tool, and a launch groups nothing.
      const whileOff = yield* offered(agent(false));
      assert.isTrue(whileOff.some((tool) => tool.name === "t3_thread_organize"));
      assert.deepEqual(
        whileOff
          .filter((tool) =>
            /group/i.test(JSON.stringify([tool.name, tool.description, tool.inputSchema])),
          )
          .map((tool) => tool.name),
        [],
      );
      const direct = yield* call(agent(false), "t3_thread_group", {
        action: "group",
        group: { id: "sneaky", name: "Sneaky" },
      }).pipe(Effect.flip);
      assert.include(String(direct), "not found");
      const offRetry = { clientRequestId: "launched-while-off" };
      const ungrouped = yield* launch(agent(false), "Launched while off", offRetry);
      assert.equal(yield* groupOf(ungrouped), null);
      assert.equal(yield* groupOf(parent), null);
      let commands = 0;
      const setGroup = (
        threadId: ThreadId,
        group: { readonly id: string; readonly name: string } | null,
      ) =>
        orchestrator.dispatch({
          type: "thread.group.set",
          commandId: CommandId.make(`groups-test:${commands++}`),
          threadId,
          group,
        });

      // On: a launch puts the parent and the new thread in one group named after the parent.
      assert.isTrue((yield* offered(agent(true))).some((tool) => tool.name === "t3_thread_group"));
      const retry = { clientRequestId: "first-worker" };
      const first = yield* launch(agent(true), "First worker", retry);
      const group = yield* groupOf(parent);
      assert.equal(group?.name, "Ship the importer");
      assert.deepEqual(yield* groupOf(first), group);
      assert.deepEqual(yield* groupOf(yield* launch(agent(true), "Second worker")), group);
      assert.deepEqual((yield* listed(agent(true))).group, group);

      // A retry groups nothing: not a thread launched while off, nor one the user took out.
      assert.equal(yield* launch(agent(true), "Launched while off", offRetry), ungrouped);
      assert.equal(yield* groupOf(ungrouped), null);
      yield* setGroup(first, null);
      assert.equal(yield* launch(agent(true), "First worker", retry), first);
      assert.equal(yield* groupOf(first), null);
      const moved = { id: "moved", name: "Moved" };
      yield* setGroup(parent, moved);
      assert.equal(yield* launch(agent(true), "First worker", retry), first);
      assert.equal(yield* groupOf(first), null);
      // An agent sets the icon, and a rename that leaves it out keeps it.
      const icon = { kind: "lucide", name: "rocket", color: "violet" } as const;
      yield* call(agent(true), "t3_thread_group", { action: "group", group: { ...moved, icon } });
      yield* call(agent(true), "t3_thread_group", {
        action: "group",
        group: { id: moved.id, name: "Shipped" },
      });
      assert.deepEqual(yield* groupOf(parent), { id: moved.id, name: "Shipped", icon });

      // An ungrouped parent joins a new group with its next launch. Earlier ones stay put.
      yield* setGroup(parent, null);
      yield* setGroup(first, group);
      const later = yield* launch(agent(true), "Later worker");
      const fresh = yield* groupOf(parent);
      assert.isNotNull(fresh);
      assert.notEqual(fresh?.id, group?.id);
      assert.deepEqual(yield* groupOf(later), fresh);
      assert.deepEqual(yield* groupOf(first), group);

      // Launches that race from an ungrouped parent share one new group.
      yield* setGroup(parent, null);
      const raced = yield* Effect.all(
        [launch(agent(true), "Racing worker A"), launch(agent(true), "Racing worker B")],
        { concurrency: "unbounded" },
      );
      const shared = yield* groupOf(parent);
      assert.isNotNull(shared);
      assert.notEqual(shared?.id, fresh?.id);
      assert.deepEqual(yield* Effect.forEach(raced, groupOf), [shared, shared]);
      assert.deepEqual(yield* groupOf(later), fresh);

      // A linked launch runs its group step once per launched thread, so its retry changes nothing.
      const threads = yield* ThreadManagement.ThreadManagementService;
      let joins = 0;
      const linked = (join: Effect.Effect<void, string>) =>
        SpawnGroup.groupSpawnedThread(
          agent(true),
          threads,
          parent,
          () => Effect.suspend(() => (joins++, join)),
          "environment:laptop:thread:remote",
        );
      yield* linked(Effect.void);
      yield* linked(Effect.void);
      assert.equal(joins, 1);
      // A subagent made while subagents still inherited groups keeps its parent's; its launch joins none.
      const asOldSubagent: typeof threads = {
        ...threads,
        getThreadShell: (threadId) =>
          threads.getThreadShell(threadId).pipe(
            Effect.map(
              (shell) =>
                shell && {
                  ...shell,
                  lineage: { ...shell.lineage, relationshipToParent: "subagent" as const },
                },
            ),
          ),
      };
      assert.isNotNull(yield* groupOf(parent));
      yield* SpawnGroup.groupSpawnedThread(agent(true), asOldSubagent, parent, () =>
        Effect.sync(() => void joins++),
      );
      assert.equal(joins, 1);
      // A machine that cannot group the new thread leaves an ungrouped parent ungrouped.
      yield* setGroup(parent, null);
      yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        threads,
        parent,
        () => Effect.fail("unsupported"),
        "environment:laptop:thread:old-peer",
      );
      assert.equal(yield* groupOf(parent), null);
      // A launch that joins the new group while the refusal is on its way keeps the parent in it.
      const asked = yield* Deferred.make<void>();
      const refusal = yield* Deferred.make<void, string>();
      const refused = yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        threads,
        parent,
        () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(refusal))),
        "environment:laptop:thread:slow-peer",
      ).pipe(Effect.forkChild);
      yield* Deferred.await(asked);
      const beside = yield* launch(agent(true), "Worker beside a refusal");
      yield* Deferred.fail(refusal, "unsupported");
      yield* Fiber.join(refused);
      assert.isNotNull(yield* groupOf(parent));
      assert.deepEqual(yield* groupOf(beside), yield* groupOf(parent));
      // So does a linked launch whose claim is still on its way when the refusal lands.
      yield* setGroup(parent, null);
      const askedAgain = yield* Deferred.make<void>();
      const refusalAgain = yield* Deferred.make<void, string>();
      const claimed = yield* Deferred.make<void>();
      const replied = yield* Deferred.make<void>();
      const slowToReply: typeof threads = {
        ...threads,
        dispatch: (command) =>
          threads
            .dispatch(command)
            .pipe(
              Effect.tap(() =>
                command.commandId.endsWith("late-claim")
                  ? Deferred.succeed(claimed, undefined).pipe(
                      Effect.andThen(Deferred.await(replied)),
                    )
                  : Effect.void,
              ),
            ),
      };
      const refusedAgain = yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        threads,
        parent,
        () =>
          Deferred.succeed(askedAgain, undefined).pipe(
            Effect.andThen(Deferred.await(refusalAgain)),
          ),
        "environment:laptop:thread:slow-peer-again",
      ).pipe(Effect.forkChild);
      yield* Deferred.await(askedAgain);
      let joinedGroup: ThreadGroup | undefined;
      const lateClaim = yield* SpawnGroup.groupSpawnedThread(
        agent(true),
        slowToReply,
        parent,
        (group) => Effect.sync(() => void (joinedGroup = group)),
        "environment:laptop:thread:late-claim",
      ).pipe(Effect.forkChild);
      yield* Deferred.await(claimed);
      yield* Deferred.fail(refusalAgain, "unsupported");
      yield* Fiber.join(refusedAgain);
      yield* Deferred.succeed(replied, undefined);
      yield* Fiber.join(lateClaim);
      assert.isDefined(joinedGroup);
      assert.deepEqual(yield* groupOf(parent), joinedGroup);
      yield* setGroup(parent, shared);

      // Off again: the threads keep their group, and no result shows it.
      assert.isFalse("group" in (yield* listed(agent(false))));
      assert.deepEqual(yield* groupOf(parent), shared);
    }),
  );

  it.effect("is not fenced when the link has full access, but still says where it came from", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      const launched = yield* launch(trusted, "Started from the desk");
      assert.deepEqual((yield* projections.getThreadShell(launched))?.linkOrigin, {
        sessionId: "trusted",
        label: "T3 Code · trusted",
        access: "full-access",
      });

      const fs = yield* FileSystem.FileSystem;
      const newProjectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-link-origin-proj-" });
      const renamed = yield* call(trusted, "t3_thread_update", {
        threadId: users,
        action: "rename",
        title: "Renamed from the desk",
      });
      assert.equal(renamed.isError, false, JSON.stringify(renamed.content));
      for (const [name, args] of [
        ["t3_project_update", { projectId, title: "The desk's now" }],
        ["t3_project_create", { title: "t3code-desk", workspaceRoot: newProjectRoot }],
      ] as const) {
        const changed = yield* call(trusted, name, args);
        assert.equal(changed.isError, false, `${name}: ${JSON.stringify(changed.content)}`);
      }
    }),
  );

  it.effect("records an agent's answer to a live question as the agent's, not the user's", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:live-question-agent-answer");
      const sessionId = ProviderSessionId.make("session:live-question-agent-answer");
      const requestId = RuntimeRequestId.make("request:live-question-agent-answer");
      const nodeId = NodeId.make("node:live-question-agent-answer");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:live-question-agent-answer"),
        threadId,
        projectId,
        title: "Live question",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const event = { threadId, occurredAt: now };
      yield* projections.apply({
        ...event,
        id: EventId.make("live-question-agent-answer:session"),
        type: "provider-session.attached",
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: "gpt-5",
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("live-question-agent-answer:request"),
        type: "runtime-request.updated",
        payload: {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: sessionId },
          createdAt: now,
          resolvedAt: null,
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("live-question-agent-answer:item"),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make("item:live-question-agent-answer"),
          threadId,
          runId: null,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "user_input_request",
          requestId,
          questions: [
            {
              id: "colour",
              header: "Colour",
              question: "Which colour?",
              options: [
                { label: "Red", description: "Red" },
                { label: "Green", description: "Green" },
              ],
              multiSelect: false,
            },
          ],
        },
      });

      const sender = {
        environmentId: EnvironmentId.make("environment-laptop"),
        threadId: ThreadId.make("thread:laptop-asker"),
        title: "Laptop asker",
      };
      const answering = { ...trusted, client: { ...trusted.client!, senderThread: sender } };
      const answered = yield* call(answering, "t3_pending_request", {
        action: "respond",
        threadId,
        requestId,
        answers: { colour: "Green" },
      });
      assert.equal(answered.isError, false, JSON.stringify(answered.content));

      const { messages, turnItems } = yield* projections.getThreadProjection(threadId);
      const question = turnItems.find((item) => item.type === "user_input_request");
      assert.deepEqual(question?.answeredBy, sender);
      const reply = messages.find((message) => message.role === "user");
      assert.equal(reply?.text, "Which colour?\nGreen");
      assert.equal(reply?.createdBy, "agent");
      assert.equal(reply?.creationSource, "mcp");
    }),
  );
});

// A person here takes over a thread a fenced link started by messaging it from their own client.

const userSession = { sessionId: "session:box-user" };

/** A message typed in one of this environment's own apps, sent the way `ws.ts` sends it. */
const messageFromUser = (threadId: ThreadId, key: string, extra: Partial<MessageCommand> = {}) =>
  LinkFenceTakeover.dispatchFromUserClient(
    {
      type: "message.dispatch",
      commandId: CommandId.make(`user-message:${key}`),
      threadId,
      messageId: MessageId.make(`message:user:${key}`),
      text: "I'll take it from here.",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "queue_after_active" },
      ...extra,
    },
    userSession,
    { managesProviders: false },
  ).pipe(Effect.provide(DocumentText.layer));
type MessageCommand = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

const setTakeover = (enabled: boolean) =>
  ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((settings) =>
      settings.updateSettings({ releaseLinkFenceOnUserTakeover: enabled }),
    ),
  );

/** The caller an agent running in `threadId` is, as each of its tool calls loads it. */
const threadCaller = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const caller = (yield* projections.getThreadShell(threadId)) ?? undefined;
    return {
      scope: {
        environmentId: EnvironmentId.make("environment:box"),
        requestNamespace: `thread:${threadId}`,
        thread: { threadId, providerSessionId: "session:provider", providerInstanceId: instanceId },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      },
      caller,
    } satisfies Pick<Caller, "scope" | "caller">;
  });

const fenced = (threadId: ThreadId) =>
  threadCaller(threadId).pipe(
    Effect.flatMap((caller) =>
      Effect.exit(assertNotLinked(caller, "use this environment's links")),
    ),
    Effect.map((exit) => exit._tag === "Failure"),
  );

const releaseOf = (threadId: ThreadId) =>
  ProjectionStore.ProjectionStoreV2.pipe(
    Effect.flatMap((projections) => projections.getThreadShell(threadId)),
    Effect.map((shell) => shell?.linkFenceRelease ?? undefined),
  );

it.layer(makeTestLayer())("a person here", (it) => {
  it.effect("takes over a fenced link's thread by messaging it, and its agents act as here", () =>
    Effect.gen(function* () {
      yield* setTakeover(true);
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      const launched = yield* launch(laptop, "Handed to the box user");
      assert.isTrue(yield* fenced(launched));

      yield* messageFromUser(launched, "takeover");

      const release = yield* releaseOf(launched);
      assert.deepEqual(release?.releasedBy, { kind: "local-user", sessionId: "session:box-user" });
      assert.isDefined(release?.releasedAt);
      const shell = yield* projections.getThreadShell(launched);
      // Where it came from stays; only the fence is gone.
      assert.equal(shell?.linkOrigin?.sessionId, "laptop");
      // The message went out as well.
      assert.isTrue((shell?.latestUserMessageAt ?? null) !== null);

      // Its agents act for no link: this environment's links, threads and projects are theirs.
      const caller = yield* threadCaller(launched);
      assert.equal(callerLinkOrigin(caller), undefined);
      assert.isFalse(yield* fenced(launched));

      // The laptop's link may no longer change it: it is the box user's thread now.
      const renamed = yield* call(laptop, "t3_thread_update", {
        threadId: launched,
        action: "rename",
        title: "Renamed by the laptop",
      });
      assert.equal(failureCode(renamed), "capability_denied");
      const sent = yield* call(laptop, "t3_thread_send", {
        threadId: launched,
        message: "Back to me.",
      });
      assert.equal(failureCode(sent), "capability_denied");
      // And the users's own thread is still out of the link's reach.
      assert.equal(
        failureCode(
          yield* call(laptop, "t3_thread_update", {
            threadId: users,
            action: "rename",
            title: "x",
          }),
        ),
        "capability_denied",
      );

      // A second message records nothing new.
      yield* messageFromUser(launched, "again");
      assert.deepEqual(yield* releaseOf(launched), release);
    }),
  );

  it.effect("is never stood in for by anything a link sends", () =>
    Effect.gen(function* () {
      yield* setTakeover(true);
      const launched = yield* launch(laptop, "Still the laptop's");

      // The link's own agent messages it, as often as it likes.
      for (const [index, mode] of (["queue", "auto", "queue"] as const).entries()) {
        const sent = yield* call(laptop, "t3_thread_send", {
          threadId: launched,
          message: `From the laptop ${index}.`,
          mode,
        });
        assert.equal(sent.isError, false, JSON.stringify(sent.content));
      }
      // Another link may not message it at all, and an outside agent here is not a person.
      assert.equal(
        failureCode(yield* call(desk, "t3_thread_send", { threadId: launched, message: "Hi." })),
        "capability_denied",
      );
      const outside = yield* call(claudeCode, "t3_thread_send", {
        threadId: launched,
        message: "From an outside agent.",
      });
      assert.equal(outside.isError, false, JSON.stringify(outside.content));
      // Nor does a message a client relays rather than types: a guest's, a notice.
      assert.isFalse(
        LinkFenceTakeover.isUserAuthoredMessage({
          type: "message.dispatch",
          commandId: CommandId.make("guest"),
          threadId: launched,
          messageId: MessageId.make("message:guest"),
          text: "",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          guestMessageId: "guest-message:1" as never,
          dispatchMode: { type: "queue_after_active" },
        }),
      );
      assert.isFalse(
        LinkFenceTakeover.isUserAuthoredMessage({
          type: "message.dispatch",
          commandId: CommandId.make("agent"),
          threadId: launched,
          messageId: MessageId.make("message:agent"),
          text: "",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          dispatchMode: { type: "queue_after_active" },
        }),
      );

      assert.equal(yield* releaseOf(launched), undefined);
      assert.isTrue(yield* fenced(launched));
      assert.equal(
        (yield* EventStore.EventStoreV2.pipe(
          Effect.flatMap((events) => Stream.runCollect(events.read({ threadId: launched }))),
          Effect.provide(EventStore.layer),
        )).filter(
          ({ event }) => event.type === "thread.link-fence-released" && event.threadId === launched,
        ).length,
        0,
      );
    }),
  );

  it.effect("takes over nothing while the setting is off", () =>
    Effect.gen(function* () {
      yield* setTakeover(false);
      const launched = yield* launch(laptop, "Setting off");
      yield* messageFromUser(launched, "setting-off");
      assert.equal(yield* releaseOf(launched), undefined);
      assert.isTrue(yield* fenced(launched));
      // The link keeps what it had.
      const renamed = yield* call(laptop, "t3_thread_update", {
        threadId: launched,
        action: "rename",
        title: "Still the laptop's to rename",
      });
      assert.equal(renamed.isError, false, JSON.stringify(renamed.content));
    }),
  );

  it.effect("keeps the takeover after a restart", () =>
    Effect.gen(function* () {
      yield* setTakeover(true);
      const launched = yield* launch(laptop, "Survives a restart");
      yield* messageFromUser(launched, "restart");
      const release = yield* releaseOf(launched);
      assert.isDefined(release);

      // The event is stored under its own command, and decodes back.
      const stored = yield* EventStore.EventStoreV2.pipe(
        Effect.flatMap((events) =>
          Stream.runCollect(
            events.readByCommandId({
              commandId: LinkFenceTakeover.releaseCommandId("user-message:restart"),
            }),
          ),
        ),
        Effect.provide(EventStore.layer),
      );
      assert.deepEqual(
        stored.map(({ event }) => event.type),
        ["thread.link-fence-released"],
      );

      // A fresh projection store over the same database, as after a restart, still has it,
      // and turning the setting off later does not fence the thread again.
      yield* setTakeover(false);
      const reopened = yield* ProjectionStore.ProjectionStoreV2.pipe(
        Effect.flatMap((projections) => projections.getThreadShell(launched)),
        Effect.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer))),
      );
      assert.deepEqual(reopened?.linkFenceRelease, release);
      const thread = yield* ProjectionStore.ProjectionStoreV2.pipe(
        Effect.flatMap((projections) => projections.getThread(launched)),
        Effect.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer))),
      );
      assert.deepEqual(thread.linkFenceRelease, release);
      assert.isFalse(yield* fenced(launched));
    }),
  );

  it.effect("leaves every other link's threads fenced", () =>
    Effect.gen(function* () {
      yield* setTakeover(true);
      const laptops = yield* launch(laptop, "The laptop's, taken over");
      const desks = yield* launch(desk, "The desk's, left alone");
      const laptopsOther = yield* launch(laptop, "The laptop's, left alone");
      yield* messageFromUser(laptops, "one-of-many");

      assert.isDefined(yield* releaseOf(laptops));
      assert.equal(yield* releaseOf(desks), undefined);
      assert.equal(yield* releaseOf(laptopsOther), undefined);
      assert.isTrue(yield* fenced(desks));
      assert.isTrue(yield* fenced(laptopsOther));
      // Each link still changes only its own untaken threads.
      assert.equal(
        (yield* call(desk, "t3_thread_update", {
          threadId: desks,
          action: "rename",
          title: "The desk's still",
        })).isError,
        false,
      );
      assert.equal(
        failureCode(
          yield* call(desk, "t3_thread_update", {
            threadId: laptopsOther,
            action: "rename",
            title: "x",
          }),
        ),
        "capability_denied",
      );

      // A fork of the taken-over thread starts fenced again: a link cannot fork its way out.
      const thread = (yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.flatMap((threads) => threads.getThreadProjection(laptops)),
      )).thread;
      assert.isDefined(thread.linkFenceRelease);
      const fork = yield* ThreadForkService.ThreadForkServiceV2.pipe(
        Effect.flatMap((forks) =>
          forks.plan({
            sourceProjection: { thread },
            sourceRun: { id: RunId.make("run:source"), status: "completed" } as OrchestrationV2Run,
            sourceProviderThread: undefined,
            canonicalSourcePoint: { threadId: laptops },
            transferId: ContextTransferId.make("transfer:taken-over-fork"),
            targetThreadId: ThreadId.make("thread:taken-over-fork"),
            createdBy: "agent",
            creationSource: "mcp",
            createdAt: thread.createdAt,
          }),
        ),
        Effect.provide(ThreadForkService.layer),
      );
      assert.equal(fork.targetThread.linkFenceRelease, undefined);
      assert.equal(fork.targetThread.linkOrigin?.sessionId, "laptop");
    }),
  );
});

// A link's launch names the thread there that launched it, for display only.
it.layer(makeTestLayer())("a thread a link launched", (it) => {
  const laptopParent = {
    environmentId: "environment-laptop",
    threadId: "thread-laptop-parent",
    title: "Laptop parent",
  };
  const launchedFromOf = (threadId: ThreadId) =>
    ProjectionStore.ProjectionStoreV2.pipe(
      Effect.flatMap((projections) => projections.getThreadShell(threadId)),
      Effect.map((shell) => shell?.launchedFrom),
    );

  it.effect("keeps the thread there only when the link itself sends it, cleaned", () =>
    Effect.gen(function* () {
      const launched = yield* launch(laptop, "Launched from the laptop", {
        launchedFrom: {
          ...laptopParent,
          title: `  Fix\u202E the\n\tbuild\u0007 ${"x".repeat(300)}`,
        },
      });
      const launchedFrom = yield* launchedFromOf(launched);
      assert.equal(launchedFrom?.environmentId, "environment-laptop");
      assert.equal(launchedFrom?.threadId, "thread-laptop-parent");
      assert.isTrue(launchedFrom?.title.startsWith("Fix the build xxx"));
      assert.equal(Array.from(launchedFrom?.title ?? "").length, 120);
      assert.isTrue(launchedFrom?.title.endsWith("\u2026"));

      // An older environment sends none, and the thread is the link's as before.
      const older = yield* launch(laptop, "From an older laptop");
      assert.equal(yield* launchedFromOf(older), undefined);
      assert.equal(
        (yield* ProjectionStore.ProjectionStoreV2.pipe(
          Effect.flatMap((projections) => projections.getThreadShell(older)),
        ))?.linkOrigin?.sessionId,
        "laptop",
      );

      // Ids that could not go into a thread link are dropped, not stored.
      for (const bad of [
        { ...laptopParent, threadId: "thread/../../etc" },
        { ...laptopParent, environmentId: "env laptop" },
        { ...laptopParent, threadId: "t".repeat(300) },
      ]) {
        const dropped = yield* launch(laptop, "Odd ids", { launchedFrom: bad });
        assert.equal(yield* launchedFromOf(dropped), undefined);
      }

      // Not a link: an outside agent cannot claim a thread there.
      const plain = yield* launch(claudeCode, "Claims a source", { launchedFrom: laptopParent });
      assert.equal(yield* launchedFromOf(plain), undefined);

      // Nor can an agent in the link's thread here: only the link says which thread there.
      const agentHere = {
        ...laptop,
        thread: {
          threadId: launched,
          providerSessionId: "session:provider",
          providerInstanceId: instanceId,
        },
      };
      const laptopOrigin = {
        sessionId: "laptop",
        label: "T3 Code · laptop",
        access: "auto" as const,
      };
      const sent = {
        environmentId: EnvironmentId.make("environment-laptop"),
        threadId: ThreadId.make("thread-laptop-parent"),
        title: "Laptop parent",
      };
      assert.deepEqual(launchSourceFromLink(laptop, laptopOrigin, sent), { launchedFrom: sent });
      assert.deepEqual(launchSourceFromLink(agentHere, laptopOrigin, sent), {});
      assert.deepEqual(
        launchSourceFromLink({ ...agentHere, client: undefined }, laptopOrigin, sent),
        {},
      );
      assert.deepEqual(launchSourceFromLink(claudeCode, undefined, sent), {});
      assert.deepEqual(launchSourceFromLink(desk, laptopOrigin, sent), {});
      assert.deepEqual(launchSourceFromLink(laptop, laptopOrigin, undefined), {});
    }),
  );

  it.effect("changes no fence, no takeover, and no link's reach", () =>
    Effect.gen(function* () {
      yield* setTakeover(true);
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const users = yield* usersOwnThread;
      // A link naming a thread the user owns here, or another link's, gains nothing by it.
      const deskLaunch = yield* launch(desk, "The desk's");
      const claims = yield* launch(laptop, "Claims to come from here", {
        launchedFrom: { environmentId: "environment:box", threadId: users, title: "Users" },
      });
      const claimsDesk = yield* launch(laptop, "Claims the desk's", {
        launchedFrom: { environmentId: "environment:box", threadId: deskLaunch, title: "Desk" },
      });
      for (const threadId of [claims, claimsDesk]) {
        assert.equal(
          (yield* projections.getThreadShell(threadId))?.linkOrigin?.sessionId,
          "laptop",
        );
        assert.isTrue(yield* fenced(threadId));
      }
      for (const target of [users, deskLaunch]) {
        const renamed = yield* call(laptop, "t3_thread_update", {
          threadId: target,
          action: "rename",
          title: "Renamed by the laptop",
        });
        assert.equal(failureCode(renamed), "capability_denied");
      }
      // The desk still may not change the laptop's thread that names the desk's.
      assert.equal(
        failureCode(
          yield* call(desk, "t3_thread_update", {
            threadId: claimsDesk,
            action: "rename",
            title: "Renamed by the desk",
          }),
        ),
        "capability_denied",
      );

      // A takeover works as it did, and the source stays only for display.
      const launched = yield* launch(laptop, "Taken over", { launchedFrom: laptopParent });
      assert.isTrue(yield* fenced(launched));
      yield* messageFromUser(launched, "launched-from-takeover");
      assert.isDefined(yield* releaseOf(launched));
      assert.isFalse(yield* fenced(launched));
      assert.deepEqual(yield* launchedFromOf(launched), laptopParent);
    }),
  );

  it.effect("is not carried into forks or subagents here", () =>
    Effect.gen(function* () {
      const launched = yield* launch(laptop, "Forked here", { launchedFrom: laptopParent });
      const thread = (yield* ThreadManagement.ThreadManagementService.pipe(
        Effect.flatMap((threads) => threads.getThreadProjection(launched)),
      )).thread;
      assert.deepEqual(thread.launchedFrom, {
        ...laptopParent,
        environmentId: EnvironmentId.make(laptopParent.environmentId),
        threadId: ThreadId.make(laptopParent.threadId),
      });
      const child = makeSubagentChildThread({
        parentThread: thread,
        childThreadId: ThreadId.make("thread:launched-child"),
        parentNodeId: NodeId.make("node:launched-child"),
        activeProviderThreadId: null,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5" },
        title: "Child",
        now: thread.createdAt,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(child.launchedFrom, undefined);
      assert.deepEqual(child.linkOrigin, thread.linkOrigin);
      const fork = yield* ThreadForkService.ThreadForkServiceV2.pipe(
        Effect.flatMap((forks) =>
          forks.plan({
            sourceProjection: { thread },
            sourceRun: { id: RunId.make("run:source"), status: "completed" } as OrchestrationV2Run,
            sourceProviderThread: undefined,
            canonicalSourcePoint: { threadId: launched },
            transferId: ContextTransferId.make("transfer:launched-fork"),
            targetThreadId: ThreadId.make("thread:launched-fork"),
            createdBy: "agent",
            creationSource: "mcp",
            createdAt: thread.createdAt,
          }),
        ),
        Effect.provide(ThreadForkService.layer),
      );
      assert.equal(fork.targetThread.launchedFrom, undefined);
      assert.deepEqual(fork.targetThread.linkOrigin, thread.linkOrigin);
    }),
  );
});
