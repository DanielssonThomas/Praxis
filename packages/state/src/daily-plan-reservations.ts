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
  ) STRICT;
  CREATE TABLE IF NOT EXISTS daily_plan_reconciliation (
    request_id TEXT PRIMARY KEY REFERENCES daily_plan_reservation(request_id),
    disposition TEXT NOT NULL CHECK(disposition IN ('no-start','completed')), evidence_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS daily_plan_native_result (
    request_id TEXT PRIMARY KEY REFERENCES daily_plan_reconciliation(request_id), receipt TEXT NOT NULL
  ) STRICT`);
}
const nativeRun = z.string().regex(/^[1-9][0-9]{0,30}$/);
const nativeInterval = z.strictObject({ runId: nativeRun, startedAt: z.iso.datetime(), endedAt: z.iso.datetime() })
  .refine(value => value.endedAt >= value.startedAt);
const nativeSchema = z.strictObject({ card: z.string().regex(/^t_[a-f0-9]{8,64}$/),
  runId: nativeRun, workerId: z.string().regex(/^worker_[a-f0-9]{64}$/), outcome: z.literal("failed").optional(),
  startedAt: z.iso.datetime().optional(), endedAt: z.iso.datetime().optional(),
  priorAttempts: z.array(nativeInterval).max(63).optional(),
}).refine(value => !value.endedAt || Boolean(value.startedAt && value.endedAt >= value.startedAt));
const proofSchema = z.strictObject({ disposition: z.enum(['no-start', 'completed']), evidenceId: eventIdSchema, native: nativeSchema.optional() })
  .refine(proof => !proof.native || proof.disposition === 'completed');
type Proof = z.infer<typeof proofSchema>;
type Holding = { request: ReservationRequest; phase: 'reserved' | 'uncertain' };
type Reconciled = { request: ReservationRequest; phase: 'reconciled'; proof: Proof };
type Reservation = Holding | Reconciled;
const rows = `SELECT payload, phase, disposition, evidence_id, receipt FROM daily_plan_reservation
  LEFT JOIN daily_plan_reconciliation USING(request_id) LEFT JOIN daily_plan_native_result USING(request_id)`;
type Row = { payload: string; phase: Holding['phase']; disposition: Proof['disposition'] | null; evidence_id: string | null; receipt: string | null };
function decode(row: Row): Reservation {
  const request: ReservationRequest = JSON.parse(row.payload);
  return row.disposition ? { request, phase: 'reconciled', proof: proofSchema.parse({
    disposition: row.disposition, evidenceId: row.evidence_id, ...(row.receipt && { native: JSON.parse(row.receipt) }),
  }) } : { request, phase: row.phase };
}
type WaitReason = ResourceReason['code'] | 'capacity' | 'budget' | 'identity-conflict' | 'ticket';
type Decision = { status: 'reserved' | 'uncertain'; reservation: Holding } | { status: 'reconciled'; reservation: Reconciled }
  | { status: 'waiting'; reason: { code: WaitReason; resource: string; blocker?: string } };
const waiting = (code: WaitReason, resource: string, blocker?: string): Decision => ({ status: 'waiting', reason: { code, resource, ...(blocker && { blocker }) } });

/** Host ledger only. A reservation is not approval or a native start. No timeout releases uncertain work. */
export class DailyPlanReservations {
  constructor(private readonly db: DatabaseSync, private readonly transaction: <T>(fn: () => T) => T) {}

  get(requestId: string): Reservation | undefined {
    const row = this.db.prepare(`${rows} WHERE request_id=?`).get(eventIdSchema.parse(requestId)) as Row | undefined;
    return row && decode(row);
  }

  occupancy(period: string, currency: string, excludeRequestId?: string) {
    const active: ReservationRequest[] = [];
    let spent = 0n;
    for (const row of this.db.prepare(`${rows} WHERE (disposition IS NULL OR (disposition='completed'
        AND json_extract(payload,'$.budget.period')=? AND json_extract(payload,'$.budget.currency')=?))
        AND (? IS NULL OR request_id <> ?) ORDER BY request_id`).iterate(period, currency, excludeRequestId ?? null, excludeRequestId ?? null)) {
      const { request, phase } = decode(row as Row);
      if (request.budget.currency === currency && request.budget.period === period) spent += BigInt(request.budget.micros);
      if (phase !== 'reconciled') active.push(request);
    }
    return { active, spent };
  }

  /** The trusted caller supplies the total allowance (integer millionths of currency) for this period. */
  reserve(input: ReservationRequest, allowanceMicros: number): Decision {
    return this.transaction(() => this.reserveCurrent(input, allowanceMicros));
  }

  /** Called inside the same transaction that commits the exact prepared-native dispatch claim. */
  reserveForDispatch(input: ReservationRequest, allowanceMicros: number): boolean {
    if (this.get(input.requestId) || this.reserveCurrent(input, allowanceMicros).status !== 'reserved') return false;
    this.db.prepare("UPDATE daily_plan_reservation SET phase='uncertain' WHERE request_id=?").run(input.requestId);
    return true;
  }

  private reserveCurrent(input: ReservationRequest, allowanceMicros: number): Decision {
    const request = requestSchema.parse(input), payload = JSON.stringify(request);
    const scope = planResourceScope(request.scope);
    if (!scope) throw new RangeError('Invalid repository-relative reservation scope');
    const limit = BigInt(amount.parse(allowanceMicros));
    const existing = this.get(request.requestId);
    if (existing) {
      if (JSON.stringify(existing.request) !== payload) return waiting('identity-conflict', request.requestId);
      return existing.phase === 'reconciled' ? { status: 'reconciled', reservation: existing } : { status: existing.phase, reservation: existing };
    }
    const { active, spent } = this.occupancy(request.budget.period, request.budget.currency);
    for (const other of active) {
      if (other.ticketId === request.ticketId) return waiting('ticket', request.ticketId, other.ticketId);
      if (other.workerId === request.workerId) return waiting('capacity', request.workerId, other.ticketId);
      const conflict = planResourceConflict(scope, planResourceScope(other.scope)!, request.repo === other.repo, true);
      if (conflict) return waiting(conflict.code, conflict.resource, other.ticketId);
    }
    if (spent + BigInt(request.budget.micros) > limit) return waiting('budget', `${request.budget.currency}:${request.budget.period}`);
    // All three claims are the same row: no claim can be published or recovered independently.
    this.db.prepare("INSERT INTO daily_plan_reservation VALUES (?, ?, 'reserved')").run(request.requestId, payload);
    return { status: 'reserved', reservation: { request, phase: 'reserved' } };
  }

  markUncertain(requestId: string): Reservation {
    return this.transaction(() => {
      const current = this.get(requestId);
      if (!current) throw new Error('Unknown reservation request');
      if (current.phase === 'reconciled') throw new Error('Reservation is already reconciled');
      this.db.prepare("UPDATE daily_plan_reservation SET phase='uncertain' WHERE request_id=?").run(requestId);
      return { ...current, phase: 'uncertain' };
    });
  }

  /** Internal host boundary. The reconciliation owner verifies the external outcome before recording its evidence here. */
  reconcile(requestId: string, verified: Proof): Reconciled {
    return this.transaction(() => this.reconcileCurrent(requestId, verified));
  }

  /** Called by the host inside an existing worktree transaction. */
  reconcileCurrent(requestId: string, verified: Proof): Reconciled {
    const proof = proofSchema.parse(verified);
    const current = this.get(requestId);
    if (!current) throw new Error('Unknown reservation request');
    if (current.phase === 'reconciled') {
      if (JSON.stringify(current.proof) === JSON.stringify(proof)) return current;
      throw new Error('Conflicting terminal reservation evidence');
    }
    this.db.prepare('INSERT INTO daily_plan_reconciliation (request_id, disposition, evidence_id) VALUES (?, ?, ?)')
      .run(requestId, proof.disposition, proof.evidenceId);
    if (proof.native) this.db.prepare('INSERT INTO daily_plan_native_result VALUES (?, ?)')
      .run(requestId, JSON.stringify(proof.native));
    return { request: current.request, phase: 'reconciled', proof };
  }
}
