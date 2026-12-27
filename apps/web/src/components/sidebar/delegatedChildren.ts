import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import {
  delegatedChildIsWorking,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";

type DelegatedChildStatus = "approval" | "input" | "working" | "done" | "settled";

export interface DelegatedChildItem {
  readonly thread: EnvironmentThreadShell;
  readonly status: DelegatedChildStatus;
}

export interface PartitionedDelegatedChildren {
  readonly active: readonly DelegatedChildItem[];
  readonly settled: readonly DelegatedChildItem[];
  readonly needsInputCount: number;
  readonly workingCount: number;
  readonly doneCount: number;
}

const ACTIVE_STATUS_PRIORITY: Record<Exclude<DelegatedChildStatus, "settled">, number> = {
  approval: 0,
  input: 1,
  working: 2,
  done: 3,
};

function isDelegatedChildSettled(thread: EnvironmentThreadShell): boolean {
  return (
    thread.settledOverride === "settled" ||
    (thread.settledOverride !== "active" && thread.settledAt !== null)
  );
}

function classifyDelegatedChild(thread: EnvironmentThreadShell): DelegatedChildStatus {
  if (isDelegatedChildSettled(thread)) return "settled";
  if (thread.hasPendingApprovals) return "approval";
  if (thread.hasPendingUserInput) return "input";
  const isRemoteListed = thread.delegatedFrom != null && isListedThreadLineage(thread.lineage);
  const working =
    (!isRemoteListed || thread.connectionPhase === "connected") &&
    delegatedChildIsWorking(thread.source);
  return working ? "working" : "done";
}

function compareRecency(a: EnvironmentThreadShell, b: EnvironmentThreadShell): number {
  const aMs = Date.parse(a.updatedAt);
  const bMs = Date.parse(b.updatedAt);
  if (Number.isNaN(aMs) || Number.isNaN(bMs)) return 0;
  return bMs - aMs;
}

export function partitionDelegatedChildren(
  threads: readonly EnvironmentThreadShell[],
): PartitionedDelegatedChildren {
  const active: Array<DelegatedChildItem & { status: Exclude<DelegatedChildStatus, "settled"> }> =
    [];
  const settled: DelegatedChildItem[] = [];
  let needsInputCount = 0;
  let workingCount = 0;
  let doneCount = 0;

  for (const thread of threads) {
    const status = classifyDelegatedChild(thread);
    if (status === "settled") {
      settled.push({ thread, status });
      continue;
    }
    active.push({ thread, status });
    if (status === "approval" || status === "input") needsInputCount += 1;
    else if (status === "working") workingCount += 1;
    else doneCount += 1;
  }

  active.sort((a, b) => {
    const rankDiff = ACTIVE_STATUS_PRIORITY[a.status] - ACTIVE_STATUS_PRIORITY[b.status];
    if (rankDiff !== 0) return rankDiff;
    return compareRecency(a.thread, b.thread);
  });
  settled.sort((a, b) => compareRecency(a.thread, b.thread));

  return {
    active,
    settled,
    needsInputCount,
    workingCount,
    doneCount,
  };
}

// Only delegated tasks and provider subagents belong under the orchestrator.
// A separately launched top-level thread keeps its own place on the shelf.
export function groupDelegatedChildren(
  threads: readonly EnvironmentThreadShell[],
  delegatedUnderParent: ReadonlySet<string>,
) {
  const byKey = new Map(
    threads.map(
      (thread) =>
        [
          scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id }),
          thread,
        ] as const,
    ),
  );
  const groups = new Map<string, EnvironmentThreadShell[]>();
  for (const [key, child] of byKey) {
    if (
      child.archivedAt !== null ||
      child.lineage.sideChat === true ||
      child.lineage.workflowStep === true ||
      !isShownUnderParent(
        { environmentId: child.environmentId, threadId: child.id },
        child.lineage,
        delegatedUnderParent,
      )
    ) {
      continue;
    }
    let current = child;
    let currentKey = key;
    const seen = new Set<string>();
    while (!seen.has(currentKey)) {
      seen.add(currentKey);
      const parent =
        current.delegatedFrom &&
        delegatedUnderParent.has(
          threadKey({ environmentId: current.environmentId, threadId: current.id }),
        )
          ? current.delegatedFrom
          : !isListedThreadLineage(current.lineage) && current.lineage.parentThreadId
            ? { environmentId: current.environmentId, threadId: current.lineage.parentThreadId }
            : null;
      if (!parent) {
        if (current !== child) {
          const children = groups.get(currentKey);
          if (children) children.push(child);
          else groups.set(currentKey, [child]);
        }
        break;
      }
      currentKey = scopedThreadKey(parent);
      const next = byKey.get(currentKey);
      if (!next || next.archivedAt !== null) break;
      current = next;
    }
  }
  return groups;
}
