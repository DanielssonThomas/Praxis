import type { TicketForecast } from '@praxis/contracts';
import { planResourceScope, type PlanResourceScope } from '@praxis/state';
export { planResourceConflict as conflict } from '@praxis/state';

/** IDs are stable keys, not labels. Use board:cardId for native tickets. */
export interface PlanTicket {
  id: string; repo: string; priority: number; deadline?: number;
  approved: boolean; requires: readonly string[]; dependencies: readonly string[];
  /** Unlike ordinary finish dependencies, these require observed integration evidence. */
  integrationGates?: readonly string[];
  scope?: PlanResourceScope;
  forecast?: { ranges: TicketForecast['ranges']; cost:
    Exclude<TicketForecast['cost'], { kind: 'priced' }> |
    Pick<Extract<TicketForecast['cost'], { kind: 'priced' }>, 'kind' | 'currency' | 'range'> };
}
export interface PlanWorker { id: string; capabilities: readonly string[]; available: number }
export interface DayInput {
  /** Minutes on one caller-resolved local working day; one worker is one lane. */
  now: number; open: number; close: number; workers: readonly PlanWorker[]; tickets: readonly PlanTicket[];
  /** Already verified tickets, external to today's candidate set. */
  verified: readonly string[]; budget: { currency: string; remaining: number };
}
export type ReasonCode = 'ready' | 'working-hours' | 'capacity' | 'capability' | 'approval' | 'dependency' |
  'cycle' | 'integration' | 'missing-scope' | 'missing-duration' | 'unpriced' | 'budget' | 'path' |
  'contract-verification' | 'lockfile' | 'migration' | 'exclusive-test';
export interface Reason { code: ReasonCode; resource?: string; blocker?: string }
export interface PlanRow {
  ticketId: string; repo: string; workerId: string | null; earliestStart: number | null; finish: number | null;
  finishBasis: 'elapsedMinutes.high' | 'activeMinutes.high' | null; reason: Reason;
}

export function scopeOf(ticket: PlanTicket) {
  return planResourceScope(ticket.scope);
}

export function cycleMembers(tickets: readonly PlanTicket[]) {
  const byId = new Map(tickets.map(t => [t.id, t])), seen = new Set<string>(), cycles = new Set<string>();
  // Walk from each candidate: a node is cyclic only if reachable from itself (not merely downstream).
  for (const t of tickets) {
    seen.clear(); const pending = [...t.dependencies, ...t.integrationGates ?? []];
    while (pending.length) {
      const id = pending.pop()!;
      if (id === t.id) { cycles.add(id); break; }
      if (seen.has(id)) continue;
      seen.add(id); const parent = byId.get(id);
      if (parent) pending.push(...parent.dependencies, ...parent.integrationGates ?? []);
    }
  }
  return cycles;
}

/** Augment the current instant's matching without displacing any higher-ranked ticket. */
export function matchLane(ticket: PlanTicket, workers: readonly PlanWorker[], assigned: Map<string, PlanTicket>, seen = new Set<string>()): boolean {
  const choices = workers.filter(w => ticket.requires.every(c => w.capabilities.includes(c)) && !seen.has(w.id));
  choices.sort((a,b) => Number(assigned.has(a.id)) - Number(assigned.has(b.id)));
  for (const w of choices) {
    if (seen.has(w.id)) continue;
    seen.add(w.id); const other = assigned.get(w.id);
    if (!other || matchLane(other, workers, assigned, seen)) { assigned.set(w.id, ticket); return true; }
  }
  return false;
}
