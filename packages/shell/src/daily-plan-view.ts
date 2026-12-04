import type { DailyPlanRevision, OperationalStore } from '@praxis/state';
import { planDay, type DayInput, type PlanTicket, type Reason } from './daily-plan.js';
import { confirmedTaskApproval } from './task-approval.js';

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
const missing = 'Not supplied';
function clock(instant: number, zone: string) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' }).format(instant);
}
export function formatPlanForecast(value: PlanTicket['forecast']) {
  if (!value) return missing;
  const { ranges, cost } = value;
  const parts = Object.entries(ranges).map(([key, range]) => `${key}: ${range.low}–${range.high}`);
  return [...parts, cost.kind === 'priced' ? `${cost.currency} ${cost.range.low}–${cost.range.high}` : cost.kind].join(' · ');
}
const reasons: Record<Reason['code'], string> = {
  ready: 'Inputs support starting when the assigned lane is available.', 'working-hours': 'Work must fit within local working hours.', capacity: 'Wait for a free worker lane.',
  capability: 'No matching worker capability.', approval: 'Approval required.', dependency: 'Wait for the prerequisite to finish.',
  cycle: 'Dependencies form a cycle.', integration: 'Integration evidence required.', 'missing-scope': 'Approved scope missing.',
  'missing-duration': 'Duration estimate missing.', unpriced: 'No supported price.', budget: 'Insufficient remaining budget.',
  path: 'Overlapping paths.', 'contract-verification': 'Wait for contract verification.', lockfile: 'Shared lockfile.',
  migration: 'Shared migration.', 'exclusive-test': 'Exclusive test is occupied.',
};

/** Complete caller-approved snapshot; offsets are elapsed minutes from an explicit instant, never wall-clock arithmetic. */
export function previewDay(workspace: string, origin: number, zone: string, day: DayInput,
  revisions: ReadonlyMap<string, NonNullable<PlanTicket['forecast']>> = new Map()): DailyPlanView {
  const original = new Map(day.tickets.map(t => [t.id, t]));
  const time = (minute: number | null) => minute === null ? null : clock(origin + minute * 60_000, zone);
  const baseline = new Map(planDay(day).map(r => [r.ticketId, r]));
  const rows = planDay({ ...day, tickets: day.tickets.map(t => revisions.has(t.id) ? { ...t, forecast: revisions.get(t.id)! } : t) });
  return { workspace, day: clock(origin + day.open * 60_000, zone), zone, budget: `${day.budget.currency} ${day.budget.remaining}`, tickets: rows.map(r => ({
    id: r.ticketId, title: r.ticketId, lane: r.workerId ?? 'Unassigned', baseline: `${formatPlanForecast(original.get(r.ticketId)?.forecast)} · ${baseline.get(r.ticketId)?.workerId ?? 'Unassigned'} · finish ${time(baseline.get(r.ticketId)?.finish ?? null) ?? 'not established'}`,
    revised: formatPlanForecast(revisions.get(r.ticketId)), start: time(r.earliestStart), finish: time(r.finish), decision: r.finish === null ? 'Wait' : 'Projected start',
    blocker: r.reason.blocker ?? null, reason: [r.reason.code === 'working-hours' && r.earliestStart === day.open && day.now < day.open
      ? `Starts at the configured opening, ${time(day.open)}.` : reasons[r.reason.code], r.reason.resource, r.finishBasis].filter(Boolean).join(' · '),
    carry: r.finish === null ? 'Reassess next working day; no start reserved.' : 'None projected.',
  })) };
}

/** Durable workspace observations only. A previous dispatch is not approval for another start. */
export function readDailyPlan(store: OperationalStore, now = Date.now()): DailyPlanView {
  const workspace = store.workspaces.snapshot().selected;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const result: DailyPlanView = { workspace: workspace?.name ?? 'No selected workspace', day: clock(now, zone), zone, budget: missing, tickets: [] };
  if (!workspace) return result;
  for (const d of store.managerDelegations.forWorkspace(workspace.id)) {
    const record = store.workerWorktrees.findRequest(d.requestId)?.record;
    const bound = record?.source.workspaceId === workspace.id && record.taskId === d.taskId && record.sessionId === d.sessionId ? record : undefined;
    const identities = store.completionActuals.history(d.taskId).filter(a => a.sessionId === d.sessionId && a.ticket && a.ticket.cardId === bound?.native?.taskId).map(a => a.ticket!);
    const identity = identities[0];
    const history = identity && identities.every(i => i.board === identity.board) ? store.ticketForecasts.history(identity) : [];
    const approved = bound && confirmedTaskApproval(store, d.requestId, bound.scopeDigest, now);
    result.tickets.push({ id: d.taskId, title: d.title, lane: d.profile.name, baseline: formatPlanForecast(history[0]), revised: formatPlanForecast(history.length > 1 ? history.at(-1) : undefined),
      start: null, finish: null, decision: 'No supported start', blocker: null, reason: `${approved ? 'Current approval observed' : 'Current approval not established'}; dependencies, working hours, available capacity and remaining budget not supplied.`, carry: 'Unknown until planning inputs are supplied.' });
  }
  result.tickets.sort((a,b) => a.lane.localeCompare(b.lane) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  return result;
}
