import { planResourceScope } from '@praxis/state';
import type { PlanTicket, PlanWorker } from "./models/schedule-planner.model.js";
export type {
  PlanTicket,
  PlanWorker,
  DayInput,
  ReasonCode,
  Reason,
  PlanRow,
} from "./models/schedule-planner.model.js";

export { planResourceConflict as conflict } from '@praxis/state';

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
