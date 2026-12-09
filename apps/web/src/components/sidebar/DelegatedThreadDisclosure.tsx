import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  delegatedChildIsWorking,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { childThreadInputsTitle } from "@t3tools/client-runtime/state/threads";
import {
  isListedThreadLineage,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";

const needsInput = (child: EnvironmentThreadShell) =>
  child.hasPendingApprovals || child.hasPendingUserInput;

export function DelegatedThreadDisclosure({
  threads,
  projectDisplayName,
  activeThreadKey,
  environmentLabelById,
  onThreadActivate,
}: {
  threads: readonly EnvironmentThreadShell[];
  projectDisplayName: string | null;
  activeThreadKey: string | null;
  environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  onThreadActivate: (thread: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const waiting = threads.filter(needsInput).length;
  // The row's runningSubagentCount already covers provider subagents.
  const working = threads.filter(
    (child) =>
      child.delegatedFrom != null &&
      isListedThreadLineage(child.lineage) &&
      child.connectionPhase === "connected" &&
      !needsInput(child) &&
      delegatedChildIsWorking(child.source),
  ).length;

  return (
    <details
      className="ml-4 text-xs text-muted-foreground"
      onPointerDown={(event) => event.stopPropagation()}
    >
      <summary className="cursor-pointer rounded px-2 py-1 hover:bg-sidebar-row-hover">
        {projectDisplayName && <>{projectDisplayName} · </>}
        <T>Subagents and delegated threads</T>
        {working > 0 && <> · {gt`Delegated work in progress: ${{ count: working }}`}</>}
        {waiting > 0 && (
          <span className="text-warning-foreground">
            {" "}
            · {gt`Attention needed: ${{ count: waiting }}`}
          </span>
        )}
      </summary>
      <ul className="ml-3">
        {threads.map((child) => {
          const ref = scopeThreadRef(child.environmentId, child.id);
          const key = scopedThreadKey(ref);
          const environment = environmentLabelById.get(child.environmentId);
          return (
            <li key={key}>
              <button
                type="button"
                aria-current={activeThreadKey === key ? "page" : undefined}
                className="block w-full truncate rounded px-2 py-1 text-left hover:bg-sidebar-row-hover aria-[current=page]:text-sidebar-foreground"
                onClick={() => onThreadActivate(ref)}
              >
                {child.title}
                {environment && <> · {environment}</>}
                {needsInput(child) && <> · {childThreadInputsTitle([child], messages)}</>}
              </button>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
