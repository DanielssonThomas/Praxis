import { conflict, cycleMembers, matchLane, scopeOf } from '../schedule-planner.js';
import type { DayInput, PlanRow, PlanTicket, Reason } from "../models/schedule-planner.model.js";
export type { DayInput, PlanRow, PlanTicket, PlanWorker, Reason } from "../models/schedule-planner.model.js";

const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function distinct(ids: readonly string[]) { return ids.every(id => id.trim()) && new Set(ids).size === ids.length; }

/** Read-only projection. No clock, adapters, reservations or synthetic verification events.
 * Order: higher priority, sooner deadline, stable ID. A deadline is a ranking hint, not a hard stop.
 * Use the elapsed upper bound (active upper bound if absent), rounded up to at least one minute.
 * Work must fit contiguously today. Only local execution has assumed zero marginal spend;
 * subscription/unknown prices need a priced commitment. Null start means no supported start today.
 */
export function planDay(day: DayInput): PlanRow[] {
  const { open, close, now } = day;
  if (![open, close, now, day.budget.remaining].every(Number.isFinite) || open >= close || day.budget.remaining < 0 ||
    !distinct(day.tickets.map(t => t.id)) || !distinct(day.workers.map(w => w.id)) ||
    day.workers.some(w => !Number.isFinite(w.available)) || day.tickets.some(t => !t.repo.trim() || day.verified.includes(t.id) ||
      !Number.isFinite(t.priority) || (t.deadline !== undefined && !Number.isFinite(t.deadline)))) throw new RangeError('Invalid day snapshot');
  const tickets = [...day.tickets].sort((a,b) => b.priority - a.priority || (a.deadline ?? Infinity) - (b.deadline ?? Infinity) || cmp(a.id,b.id));
  const workers = [...day.workers].sort((a,b) => cmp(a.id,b.id));
  const available = new Map(workers.map(w => [w.id, w.available]));
  const verified = new Set(day.verified), cycles = cycleMembers(tickets);
  const scopes = new Map(tickets.map(t => [t.id, scopeOf(t)]));
  const rows = new Map<string, PlanRow>(), waits = new Map<string, Reason>();
  let remaining = day.budget.remaining, at = Math.max(now, open);
  function assess(t: PlanTicket): Reason | undefined {
    const scope = scopes.get(t.id);
    if (!scope) return { code: 'missing-scope' };
    if (cycles.has(t.id)) return { code: 'cycle' };
    if (!t.approved) return { code: 'approval' };
    for (const id of t.integrationGates ?? []) if (!verified.has(id)) return { code: 'integration', blocker: id };
    for (const id of t.dependencies) if (!verified.has(id) && (rows.get(id)?.finish ?? Infinity) > at) return { code: 'dependency', blocker: id };
    for (const row of rows.values()) {
      const reason = conflict(scope, scopes.get(row.ticketId)!, t.repo === row.repo, row.finish! > at);
      if (reason) return { ...reason, blocker: row.ticketId };
    }
    if (!workers.some(w => t.requires.every(c => w.capabilities.includes(c)))) return { code: 'capability' };
    const cost = t.forecast?.cost;
    if (cost?.kind !== 'local' && !(cost?.kind === 'priced' && cost.currency === day.budget.currency && Number.isFinite(cost.range.high) && cost.range.high >= 0)) return { code: 'unpriced' };
    if (cost.kind === 'priced' && cost.range.high > remaining) return { code: 'budget' };
  }
  while (true) {
    const free = workers.filter(w => available.get(w.id)! <= at), assigned = new Map<string, PlanTicket>();
    for (const t of tickets) {
      if (rows.has(t.id)) continue;
      let reason = assess(t);
      const ranges = t.forecast?.ranges, estimate = ranges?.elapsedMinutes ?? ranges?.activeMinutes;
      const duration = Math.max(1, Math.ceil(estimate?.high ?? NaN));
      if (!reason && (!Number.isFinite(duration) || estimate!.high < 0)) reason = { code: 'missing-duration' };
      if (!reason && at + duration > close) reason = { code: 'working-hours' };
      if (!reason && !matchLane(t, free, assigned)) reason = { code: 'capacity' };
      if (reason) { waits.set(t.id, reason); continue; }
      const cost = t.forecast!.cost;
      if (cost.kind === 'priced') remaining -= cost.range.high;
      rows.set(t.id, { ticketId: t.id, repo: t.repo, workerId: null, earliestStart: at, finish: at + duration,
        finishBasis: ranges?.elapsedMinutes ? 'elapsedMinutes.high' : 'activeMinutes.high',
        reason: waits.get(t.id) ?? { code: now < open ? 'working-hours' : 'ready' } });
    }
    for (const [worker, t] of assigned) {
      const row = rows.get(t.id)!; row.workerId = worker; available.set(worker, row.finish!);
    }
    const next = Math.min(...[...available.values()].filter(n => n > at));
    if (next >= close || rows.size === tickets.length) break;
    at = next;
  }
  return [...rows.values(), ...tickets.filter(t => !rows.has(t.id)).map(t => ({ ticketId: t.id, repo: t.repo,
    workerId: null, earliestStart: null, finish: null, finishBasis: null, reason: waits.get(t.id)! }))];
}
