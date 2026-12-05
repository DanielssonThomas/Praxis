import { realpath } from "node:fs/promises";
import type { WorkspaceId } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";
import { readDailyPlan, type DailyPlanView } from "./daily-plan-view.js";
import { gitDirectoryAnchor } from "./git-layout.js";

type ReadPreview = () => Promise<{ workspaceId: WorkspaceId; view: DailyPlanView } | undefined>;
const rowLimit = 40;

async function selectedAnchor(store: OperationalStore, workspaceId: WorkspaceId) {
  const { selected } = store.workspaces.snapshot();
  if (selected?.id !== workspaceId || await realpath(selected.root) !== selected.root) return;
  const anchor = await gitDirectoryAnchor(selected.root);
  if (anchor && store.workspaces.requireSelected(workspaceId).root === selected.root) {
    return { root: selected.root, anchor };
  }
}

/** Project the planner's display facts after verifying the same registered physical workspace. */
export async function readDailyPlanInsight(store: OperationalStore, workspaceId: WorkspaceId, preview?: ReadPreview) {
  const before = await selectedAnchor(store, workspaceId).catch(() => undefined);
  if (!before) return;
  const configured = await preview?.();
  if (configured && configured.workspaceId !== workspaceId) return;
  const view = configured?.view ?? readDailyPlan(store);
  const current = await selectedAnchor(store, workspaceId).catch(() => undefined);
  if (current?.root !== before.root || current.anchor !== before.anchor) return;
  const runs = view.timeline ?? [];
  return {
    workspaceId, workspace: view.workspace, day: view.day, zone: view.zone,
    availability: configured ? "configured" : "no_plan",
    tickets: view.tickets.slice(0, rowLimit).map(({ id, title, lane, decision, baseline, revised, start, finish }) => ({
      id, title, lane, decision, forecast: { baseline, revised, start, finish },
    })),
    observedRuns: runs.slice(-rowLimit).map(({ title, lane, startedAt, endedAt }) => ({
      title, lane, startedAt, ...(endedAt && { endedAt }),
    })),
    truncated: view.tickets.length > rowLimit || runs.length > rowLimit,
  };
}
