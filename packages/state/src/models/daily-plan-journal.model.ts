import type { WorkspaceId } from "@praxis/contracts";

export type PlanScope = { workspaceId: WorkspaceId; board: string; period: string; opensAt: string };

export type DailyDecision = {
  id: string;
  title: string;
  lane: string;
  decision: string;
  reason: string;
  finish: string | null;
  carry: string;
};

export type DailyDecisionObservation = DailyDecision & {
  scopeDigest: string;
  forecastRevision: number | null;
  outcome: string;
};

export type Change = { id: string; title: string; causes: string[]; before?: DailyDecision; after?: DailyDecision };

export type DailyPlanRevision = { revision: number; observedAt: string; changes: Change[] };

export type Entry = { revision: number; snapshot: string; change: string };
