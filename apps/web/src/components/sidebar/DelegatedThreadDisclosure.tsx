import { useState } from "react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveThreadProviderStack } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { ChevronRightIcon, CircleCheckIcon, CircleDashedIcon, GitForkIcon } from "lucide-react";
import { useGT } from "gt-react";
import { cn } from "~/lib/utils";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { type SidebarProviderEntry } from "./SidebarThreadRow";
import { type DelegatedChildItem, type PartitionedDelegatedChildren } from "./delegatedChildren";

export function useDelegatedExpansion() {
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const toggleKey = (key: string) => {
    setExpandedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  return { expandedKeys, toggleKey };
}

export function DelegatedThreadToggle({
  partitioned,
  expanded,
  onToggle,
}: {
  partitioned: PartitionedDelegatedChildren;
  expanded: boolean;
  onToggle: () => void;
}) {
  const gt = useGT();
  const count = partitioned.active.length;
  if (count === 0) return null;

  const ariaParts = [gt`Subagents and delegated threads`];
  if (partitioned.workingCount > 0) {
    ariaParts.push(gt`Delegated work in progress: ${{ count: partitioned.workingCount }}`);
  }
  if (partitioned.needsInputCount > 0) {
    ariaParts.push(gt`Attention needed: ${{ count: partitioned.needsInputCount }}`);
  }

  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-label={ariaParts.join(" · ")}
      data-testid="delegated-thread-toggle"
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-xs tabular-nums transition-colors outline-none",
        "text-secondary-label hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
        expanded && "text-sidebar-foreground",
      )}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
    >
      {partitioned.workingCount > 0 ? (
        <CircleDashedIcon
          aria-hidden
          className="size-3 shrink-0 animate-spin text-info-foreground"
        />
      ) : null}
      <GitForkIcon aria-hidden className="size-3 shrink-0 opacity-75" />
      <span>{count}</span>
      <ChevronRightIcon
        aria-hidden
        className={cn(
          "size-3 shrink-0 opacity-70 transition-transform duration-150",
          expanded && "rotate-90",
        )}
      />
    </button>
  );
}

function ChildProviderLogo({
  item,
  providerEntriesByEnvironment,
}: {
  item: DelegatedChildItem;
  providerEntriesByEnvironment: ReadonlyMap<string, ReadonlyMap<string, SidebarProviderEntry>>;
}) {
  const entries = providerEntriesByEnvironment.get(item.thread.environmentId);
  if (!entries) return null;
  const stack = resolveThreadProviderStack(item.thread);
  const currentInstanceId = stack[stack.length - 1];
  const entry = currentInstanceId ? (entries.get(currentInstanceId) ?? null) : null;
  if (entry === null) return null;
  return (
    <span aria-hidden className="inline-flex shrink-0 items-center">
      <ProviderInstanceIcon
        driverKind={entry.driverKind}
        displayName={entry.displayName}
        accentColor={entry.accentColor}
        acpRegistryAgentId={entry.acpRegistryAgentId}
        acpRegistryIconUrl={entry.acpRegistryIconUrl}
        size="compact"
        iconClassName="size-3.5 opacity-80"
      />
    </span>
  );
}

function ChildStatusIndicator({ status }: { status: DelegatedChildItem["status"] }) {
  const gt = useGT();
  switch (status) {
    case "approval":
      return (
        <span className="shrink-0 font-semibold text-2xs text-warning-foreground">
          {gt({ context: "thread status: needs approval" })`Approval`}
        </span>
      );
    case "input":
      return (
        <span className="shrink-0 font-semibold text-2xs text-warning-foreground">
          {gt({ context: "thread status: needs user input" })`Input`}
        </span>
      );
    case "working":
      return (
        <CircleDashedIcon
          aria-label={gt({ context: "thread status" })`Working`}
          className="size-3.5 shrink-0 animate-spin text-info-foreground"
        />
      );
    case "done":
      return (
        <CircleCheckIcon
          aria-label={gt({ context: "thread status" })`Done`}
          className="size-3.5 shrink-0 text-success-foreground"
        />
      );
    case "settled":
      return <span className="shrink-0 text-2xs text-muted-foreground">{gt`Settled`}</span>;
  }
}

export function DelegatedThreadTree({
  partitioned,
  activeThreadKey,
  environmentLabelById,
  providerEntriesByEnvironment,
  onThreadActivate,
}: {
  partitioned: PartitionedDelegatedChildren;
  activeThreadKey: string | null;
  environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  providerEntriesByEnvironment: ReadonlyMap<string, ReadonlyMap<string, SidebarProviderEntry>>;
  onThreadActivate: (thread: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const [showSettled, setShowSettled] = useState(false);

  if (partitioned.active.length === 0) return null;

  const renderChild = (item: DelegatedChildItem) => {
    const ref = scopeThreadRef(item.thread.environmentId, item.thread.id);
    const key = scopedThreadKey(ref);
    const environment = environmentLabelById.get(item.thread.environmentId);
    const isNeedsInput = item.status === "approval" || item.status === "input";
    const isSettled = item.status === "settled";

    return (
      <li
        key={key}
        className={cn(
          "relative before:pointer-events-none before:absolute before:top-1/2 before:-left-2.5 before:h-px before:w-2 before:bg-border/70",
          isSettled && "opacity-55",
        )}
      >
        <button
          type="button"
          aria-current={activeThreadKey === key ? "page" : undefined}
          className={cn(
            "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors outline-none",
            "hover:bg-sidebar-row-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-sidebar-row-active aria-[current=page]:text-sidebar-foreground",
          )}
          onClick={() => onThreadActivate(ref)}
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <ChildProviderLogo
              item={item}
              providerEntriesByEnvironment={providerEntriesByEnvironment}
            />
            <span
              className={cn(
                "min-w-0 truncate",
                isNeedsInput ? "font-medium text-sidebar-foreground" : "text-sidebar-foreground/90",
              )}
            >
              {item.thread.title}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {environment ? (
              <span className="max-w-20 truncate text-2xs text-secondary-label/80">
                {environment}
              </span>
            ) : null}
            <ChildStatusIndicator status={item.status} />
          </span>
        </button>
      </li>
    );
  };

  return (
    <ul
      data-testid="delegated-thread-tree"
      className="relative mt-0.5 mb-1 ml-4 list-none space-y-0.5 pl-2.5 before:pointer-events-none before:absolute before:top-0 before:bottom-3 before:left-0 before:w-px before:bg-border/70"
      onPointerDown={(event) => event.stopPropagation()}
    >
      {partitioned.active.map(renderChild)}
      {showSettled ? partitioned.settled.map(renderChild) : null}
      {partitioned.settled.length > 0 ? (
        <li className="relative before:pointer-events-none before:absolute before:top-1/2 before:-left-2.5 before:h-px before:w-2 before:bg-border/50">
          <button
            type="button"
            data-testid="delegated-settled-toggle"
            className="cursor-pointer rounded px-2 py-0.5 text-2xs text-muted-foreground/75 transition-colors hover:text-sidebar-foreground"
            onClick={() => setShowSettled((prev) => !prev)}
          >
            {showSettled ? `− ${gt`Settled`}` : `+${partitioned.settled.length} ${gt`Settled`}`}
          </button>
        </li>
      ) : null}
    </ul>
  );
}
