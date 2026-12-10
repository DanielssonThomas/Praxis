import type { DailyPlanRevision } from '@praxis/state';

export interface DailyTicketView {
  id: string; title: string; lane: string; baseline: string; revised: string; start: string | null;
  finish: string | null; decision: string; blocker: string | null; reason: string; carry: string;
  dispatch?: { previewId: string };
  dispatchReceipt?: { requestId: string; card: string; runId?: string; state: string };
}

export interface DailyNativeRun {
  id: string; card: string; runId: string; title: string; lane: string; startedAt: string; endedAt?: string;
}

export interface DailyPlanView {
  workspace: string; day: string; zone: string; budget: string; tickets: DailyTicketView[];
  journal?: DailyPlanRevision[]; timeline?: DailyNativeRun[];
}
