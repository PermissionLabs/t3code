import { isListedThreadLineage } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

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
