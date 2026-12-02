import type { TicketForecast } from '@praxis/contracts';

/** IDs are stable keys, not labels. Use board:cardId for native tickets. */
export interface PlanTicket {
  id: string; repo: string; priority: number; deadline?: number;
  approved: boolean; requires: readonly string[]; dependencies: readonly string[];
  /** Unlike ordinary finish dependencies, these require observed integration evidence. */
  integrationGates?: readonly string[];
  scope?: { paths: readonly string[]; contracts?: readonly string[]; lockfiles?: readonly string[];
    migrations?: readonly string[]; exclusiveTests?: readonly string[] };
  forecast?: Pick<TicketForecast, 'ranges' | 'cost'>;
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

// Conservative, case-folded repository-relative scopes. Resolve dot components but never escape the root.
function canonical(raw: string): string | undefined {
  const path = raw.replaceAll('\\', '/').toLowerCase();
  if (!path.trim() || path.startsWith('/') || /[:*?\[\]{}\x00]/.test(path)) return;
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { if (!parts.pop()) return; } else parts.push(part);
  }
  return parts.join('/') || '.';
}
const lockName = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|cargo\.lock|poetry\.lock|uv\.lock|composer\.lock)$/;
export function scopeOf(ticket: PlanTicket) {
  const scope = ticket.scope;
  if (!scope?.paths.length) return;
  const paths = scope.paths.map(canonical), locks = (scope.lockfiles ?? []).map(canonical);
  if (paths.some(p => !p) || locks.some(p => !p)) return;
  return { paths: (paths as string[]).sort(), locks: [...locks as string[], ...(paths as string[]).filter(p => lockName.test(p))].sort(),
    contracts: [...scope.contracts ?? []].sort(), migrations: [...scope.migrations ?? []].sort(), tests: [...scope.exclusiveTests ?? []].sort() };
}
type Scope = NonNullable<ReturnType<typeof scopeOf>>;
const overlap = (a: string, b: string) => a === '.' || b === '.' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
/** Named contract, migration and test IDs are globally qualified by the caller. Path claims are repo-local. */
export function conflict(a: Scope, b: Scope, sameRepo: boolean, active: boolean): Reason | undefined {
  const common = (x: string[], y: string[]) => x.find(v => y.includes(v));
  let resource = common(a.contracts, b.contracts);
  if (resource) return { code: 'contract-verification', resource };
  if (!active) return;
  if ((resource = common(a.tests, b.tests))) return { code: 'exclusive-test', resource };
  if ((resource = common(a.migrations, b.migrations))) return { code: 'migration', resource };
  if (!sameRepo) return;
  resource = a.locks.find(p => [...b.locks, ...b.paths].some(q => overlap(p, q))) ?? b.locks.find(p => a.paths.some(q => overlap(p, q)));
  if (resource) return { code: 'lockfile', resource };
  if ((resource = a.paths.find(p => b.paths.some(q => overlap(p, q))))) return { code: 'path', resource };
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
