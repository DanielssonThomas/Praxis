import type { DatabaseSync } from "node:sqlite";
import type { WorkspaceId } from "@praxis/contracts";

type PlanScope = { workspaceId: WorkspaceId; board: string; period: string; opensAt: string };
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
type Change = { id: string; title: string; causes: string[]; before?: DailyDecision; after?: DailyDecision };
export type DailyPlanRevision = { revision: number; observedAt: string; changes: Change[] };
type Entry = { revision: number; snapshot: string; change: string };

export function initializeDailyPlanJournal(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS daily_plan_journal (
    scope TEXT NOT NULL, revision INTEGER NOT NULL, snapshot TEXT NOT NULL, change TEXT NOT NULL,
    PRIMARY KEY (scope,revision)
  ) STRICT`);
}

function decision({ id, title, lane, decision, reason, finish, carry }: DailyDecisionObservation): DailyDecision {
  return { id, title, lane, decision, reason, finish, carry };
}

function observeChanges(previous: DailyDecisionObservation[], current: DailyDecisionObservation[]): Change[] {
  const prior = new Map(previous.map(row => [row.id, row]));
  const next = new Map(current.map(row => [row.id, row]));
  return [...new Set([...prior.keys(), ...next.keys()])].sort().flatMap<Change>(id => {
    const before = prior.get(id);
    const after = next.get(id);
    if (!before && after) return [{ id, title: after.title, causes: ["Ticket entered the plan"], after: decision(after) }];
    if (!after && before) return [{ id, title: before.title, causes: ["Ticket left the plan"], before: decision(before) }];
    if (!before || !after) return [];
    const causes: string[] = [];
    if (before.scopeDigest !== after.scopeDigest) causes.push("Proposed scope changed");
    if (before.forecastRevision !== after.forecastRevision) causes.push("Ticket estimate changed");
    if (before.outcome !== after.outcome) causes.push("Native run or verification changed");
    if (before.lane !== after.lane) causes.push("Worker lane changed");
    if (before.reason !== after.reason || before.decision !== after.decision || before.carry !== after.carry) {
      causes.push("Dispatch decision changed");
    }
    return causes.length ? [{ id, title: after.title, causes, before: decision(before), after: decision(after) }] : [];
  });
}

/** Repeated reads and elapsed clock time alone cannot append a new plan revision. */
export class DailyPlanJournal {
  constructor(private readonly db: DatabaseSync, private readonly transaction: <T>(fn: () => T) => T) {}

  observe(scope: PlanScope, entries: DailyDecisionObservation[], authorize: () => void): DailyPlanRevision[] {
    const key = JSON.stringify(scope);
    return this.transaction(() => {
      authorize();
      const current = this.db.prepare("SELECT revision,snapshot,change FROM daily_plan_journal WHERE scope=? ORDER BY revision DESC LIMIT 1")
        .get(key) as Entry | undefined;
      const previous: DailyDecisionObservation[] = current ? JSON.parse(current.snapshot) : [];
      const changes = observeChanges(previous, entries);
      if (changes.length) {
        const revision = (current?.revision ?? 0) + 1;
        const change: DailyPlanRevision = { revision, observedAt: new Date().toISOString(), changes };
        this.db.prepare("INSERT INTO daily_plan_journal VALUES (?,?,?,?)")
          .run(key, revision, JSON.stringify(entries), JSON.stringify(change));
      }
      return this.db.prepare("SELECT change FROM daily_plan_journal WHERE scope=? ORDER BY revision DESC LIMIT 12")
        .all(key).reverse().map(({ change }) => JSON.parse(String(change)) as DailyPlanRevision);
    });
  }
}
