import type { DatabaseSync } from 'node:sqlite';
import { eventIdSchema } from '@praxis/contracts';
import { z } from 'zod';

const name = z.string().min(1).refine(s => s.trim() === s && !s.includes('\0'));
const scopeSchema = z.strictObject({ paths: z.array(name).min(1), contracts: z.array(name).optional(),
  lockfiles: z.array(name).optional(), migrations: z.array(name).optional(), exclusiveTests: z.array(name).optional() });
export type PlanResourceScope = { [K in keyof z.infer<typeof scopeSchema>]: readonly string[] };
const amount = z.int().nonnegative();
const requestSchema = z.strictObject({ requestId: eventIdSchema, ticketId: name, repo: name, workerId: name,
  scope: scopeSchema, budget: z.strictObject({ period: name, currency: z.string().regex(/^[A-Z]{3}$/), micros: amount }) });
export type ReservationRequest = z.infer<typeof requestSchema>;

// F1 repository-relative scope identity. Named resources are globally qualified by the caller.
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
export function planResourceScope(scope?: PlanResourceScope) {
  if (!scope?.paths.length) return;
  const paths = scope.paths.map(canonical), locks = (scope.lockfiles ?? []).map(canonical);
  if (paths.some(p => !p) || locks.some(p => !p)) return;
  return { paths: (paths as string[]).sort(), locks: [...locks as string[], ...(paths as string[]).filter(p => lockName.test(p))].sort(),
    contracts: [...scope.contracts ?? []].sort(), migrations: [...scope.migrations ?? []].sort(), tests: [...scope.exclusiveTests ?? []].sort() };
}
type Scope = NonNullable<ReturnType<typeof planResourceScope>>;
const overlap = (a: string, b: string) => a === '.' || b === '.' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
type ResourceReason = { code: 'contract-verification' | 'exclusive-test' | 'migration' | 'lockfile' | 'path'; resource: string };
export function planResourceConflict(a: Scope, b: Scope, sameRepo: boolean, active: boolean): ResourceReason | undefined {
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

export function initializeDailyPlanReservations(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS daily_plan_reservation (
    request_id TEXT PRIMARY KEY, payload TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('reserved','uncertain'))
  ) STRICT`);
}
type Reservation = { request: ReservationRequest; phase: 'reserved' | 'uncertain' };
type Row = { payload: string; phase: Reservation['phase'] };
function decode(row: Row): Reservation { return { request: JSON.parse(row.payload), phase: row.phase }; }
type WaitReason = ResourceReason['code'] | 'capacity' | 'budget' | 'identity-conflict' | 'ticket';
type Decision = { status: 'reserved'; reservation: Reservation } | { status: 'waiting'; reason: { code: WaitReason; resource: string; blocker?: string } };
const waiting = (code: WaitReason, resource: string, blocker?: string): Decision => ({ status: 'waiting', reason: { code, resource, ...(blocker && { blocker }) } });

/** Host ledger only. A reservation is not approval or a native start. No timeout releases uncertain work. */
export class DailyPlanReservations {
  constructor(private readonly db: DatabaseSync, private readonly transaction: <T>(fn: () => T) => T) {}

  get(requestId: string): Reservation | undefined {
    const row = this.db.prepare('SELECT payload, phase FROM daily_plan_reservation WHERE request_id=?').get(eventIdSchema.parse(requestId)) as Row | undefined;
    return row && decode(row);
  }

  /** The trusted caller supplies the total allowance (integer millionths of currency) for this period. */
  reserve(input: ReservationRequest, allowanceMicros: number): Decision {
    const request = requestSchema.parse(input), payload = JSON.stringify(request);
    const scope = planResourceScope(request.scope);
    if (!scope) throw new RangeError('Invalid repository-relative reservation scope');
    const limit = BigInt(amount.parse(allowanceMicros));
    return this.transaction(() => {
      const existing = this.get(request.requestId);
      if (existing) return JSON.stringify(existing.request) === payload ? { status: 'reserved', reservation: existing } : waiting('identity-conflict', request.requestId);
      let held = 0n;
      for (const row of this.db.prepare('SELECT payload, phase FROM daily_plan_reservation ORDER BY request_id').iterate()) {
        const other = decode(row as Row).request;
        if (other.ticketId === request.ticketId) return waiting('ticket', request.ticketId, other.ticketId);
        if (other.workerId === request.workerId) return waiting('capacity', request.workerId, other.ticketId);
        const conflict = planResourceConflict(scope, planResourceScope(other.scope)!, request.repo === other.repo, true);
        if (conflict) return waiting(conflict.code, conflict.resource, other.ticketId);
        if (other.budget.currency === request.budget.currency && other.budget.period === request.budget.period) held += BigInt(other.budget.micros);
      }
      if (held + BigInt(request.budget.micros) > limit) return waiting('budget', `${request.budget.currency}:${request.budget.period}`);
      // All three claims are the same row: no claim can be published or recovered independently.
      this.db.prepare("INSERT INTO daily_plan_reservation VALUES (?, ?, 'reserved')").run(request.requestId, payload);
      return { status: 'reserved', reservation: { request, phase: 'reserved' } };
    });
  }

  markUncertain(requestId: string): Reservation {
    return this.transaction(() => {
      const current = this.get(requestId);
      if (!current) throw new Error('Unknown reservation request');
      this.db.prepare("UPDATE daily_plan_reservation SET phase='uncertain' WHERE request_id=?").run(requestId);
      return { ...current, phase: 'uncertain' };
    });
  }
}
