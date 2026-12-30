import { CommandId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DelegatedTaskChildState,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** What a delegated task's thread is now, as `delegated_task.child-lifecycle` records it. */
const delegatedChildState = (
  thread: Pick<OrchestrationV2AppThread, "deletedAt" | "archivedAt" | "settledOverride">,
): OrchestrationV2DelegatedTaskChildState =>
  thread.deletedAt !== null
    ? "deleted"
    : thread.archivedAt !== null
      ? "archived"
      : thread.settledOverride === "settled"
        ? "settled"
        : "active";

/** The thread an event changed the settled, archived or deleted state of; pinning unsettles. */
const lifecycleThread = (event: OrchestrationV2DomainEvent) => {
  switch (event.type) {
    case "thread.settled":
    case "thread.unsettled":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.pinned":
      return event.payload;
    default:
      return undefined;
  }
};

/** Records local child transitions. RemoteDelegation follows children on linked machines. */
export class DelegatedTaskLifecycleReactor extends Context.Service<
  DelegatedTaskLifecycleReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegatedTaskLifecycleReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;

  const record = Effect.fn("DelegatedTaskLifecycleReactor.record")(
    function* (child: OrchestrationV2AppThread, key: string) {
      const parentThreadId = child.lineage.parentThreadId;
      if (parentThreadId === null || child.lineage.relationshipToParent !== "subagent") return;
      if (!(yield* settings.getSettings).delegatedTaskLifecycle) return;
      const { subagents } = yield* projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentChildThreadIds: [child.id],
      });
      const state = delegatedChildState(child);
      if (
        !subagents.some(
          (task) =>
            task.origin === "app_owned" &&
            ((task.childLifecycle?.state ?? "active") !== state ||
              (child.lifecycleChange?.revision ?? 0) > (task.childLifecycle?.revision ?? 0)),
        )
      )
        return;
      yield* engine.dispatch({
        type: "delegated_task.child-lifecycle",
        commandId: CommandId.make(`server:delegated-task-lifecycle:${key}`),
        parentThreadId,
        childThreadId: child.id,
        change: child.lifecycleChange,
        state,
      });
    },
    (effect, child) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("telling a parent about its delegated task's thread failed", {
            threadId: child.id,
            cause,
          }),
        ),
      ),
  );

  const handle: DelegatedTaskLifecycleReactor["Service"]["handle"] = (event) => {
    const child = lifecycleThread(event);
    return child === undefined ? Effect.void : record(child, event.id);
  };

  const start: DelegatedTaskLifecycleReactor["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        const afterSequence = yield* engine.latestEventSequence;
        if ((yield* settings.getSettings).delegatedTaskLifecycle) {
          yield* projections.pendingLocalChildLifecycles.pipe(
            Effect.flatMap((ids) =>
              Effect.forEach(
                ids,
                (id) =>
                  projections
                    .getThread(id)
                    .pipe(
                      Effect.flatMap((child) => record(child, `recover:${afterSequence}:${id}`)),
                    ),
                { discard: true },
              ),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("recovering delegated child states failed", { cause }),
            ),
          );
        }
        yield* Stream.runForEach(engine.streamReactorEvents("lifecycle", afterSequence), handle);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated task lifecycle event stream failed", { cause }),
        ),
      ),
    );

  return { start, handle } satisfies DelegatedTaskLifecycleReactor["Service"];
});

export const layer = Layer.effect(DelegatedTaskLifecycleReactor, make);
