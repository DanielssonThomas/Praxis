import type { DatabaseSync } from "node:sqlite";
import type { EventId, WorkspaceId } from "@praxis/contracts";

export type CollaborationPreferences = { enabled: boolean; capacity: number };
export type CollaborationRole = { id: string; name: string; objective: string; ownedPaths: string[] };
export type CollaborationPlan = {
  id: string;
  workspaceId: WorkspaceId;
  inputDigest: string;
  repositoryId: string;
  checkoutId: string;
  checkoutIdentity: string;
  base: string;
  revision: string;
  objective: string;
  acceptance: string[];
  coordinator: CollaborationRole;
  workers: CollaborationRole[];
};
export type CollaborationEntryKind = "fact" | "decision" | "message" | "evidence";
export type CollaborationEntry = { kind: CollaborationEntryKind; text: string; recordedAt: string };
export type CollaborationChange = { path: string; mode: string | null; object: string | null };
export type CollaborationHandoff = {
  runId: string;
  nativeTaskId: string;
  commit: string;
  sourceIdentity: string;
  changes: CollaborationChange[];
  entries: CollaborationEntry[];
};
export type CollaborationAttemptScope = {
  planId: string;
  roleId: string;
  number: number;
  shared: CollaborationEntry[];
  integration?: { requestId: EventId; handoff: CollaborationHandoff }[];
};
export type CollaborationAttempt = {
  requestId: EventId;
  planId: string;
  roleId: string;
  number: number;
  phase: "requested" | "reserved" | "failed" | "settled";
  handoff?: CollaborationHandoff;
  detail?: string;
};

export class ManagerCollaborationError extends Error {
  constructor(readonly code: "collaboration_disabled" | "collaboration_scope" | "collaboration_capacity", message: string) {
    super(message);
  }
}

export function initializeManagerCollaborations(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS manager_collaboration_preferences (
      workspace_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
      capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 4)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS manager_collaboration (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      payload TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS manager_collaboration_workspace ON manager_collaboration(workspace_id);
    CREATE TABLE IF NOT EXISTS manager_collaboration_attempt (
      request_id TEXT PRIMARY KEY REFERENCES manager_delegation(request_id),
      plan_id TEXT NOT NULL REFERENCES manager_collaboration(id),
      role_id TEXT NOT NULL,
      number INTEGER NOT NULL CHECK(number BETWEEN 1 AND 3),
      phase TEXT NOT NULL CHECK(phase IN ('requested', 'reserved', 'failed', 'settled')),
      handoff TEXT,
      detail TEXT,
      UNIQUE(plan_id, role_id, number)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS manager_collaboration_entry (
      plan_id TEXT NOT NULL REFERENCES manager_collaboration(id),
      sequence INTEGER PRIMARY KEY,
      payload TEXT NOT NULL
    ) STRICT;
  `);
}

type AttemptRow = Omit<CollaborationAttempt, "handoff" | "detail"> & { handoff: string | null; detail: string | null };
const attemptFields = "request_id AS requestId, plan_id AS planId, role_id AS roleId, number, phase, handoff, detail";
function decodeAttempt({ handoff, detail, ...row }: AttemptRow): CollaborationAttempt {
  return { ...row, ...(handoff && { handoff: JSON.parse(handoff) as CollaborationHandoff }), ...(detail && { detail }) };
}

export class ManagerCollaborations {
  constructor(private readonly database: DatabaseSync) {}

  preferences(workspaceId: WorkspaceId): CollaborationPreferences {
    const row = this.database.prepare("SELECT enabled, capacity FROM manager_collaboration_preferences WHERE workspace_id = ?")
      .get(workspaceId);
    return row ? { enabled: row.enabled === 1, capacity: Number(row.capacity) } : { enabled: false, capacity: 2 };
  }

  savePreferences(workspaceId: WorkspaceId, { enabled, capacity }: CollaborationPreferences): void {
    this.database.prepare(`INSERT INTO manager_collaboration_preferences VALUES (?, ?, ?)
      ON CONFLICT(workspace_id) DO UPDATE SET enabled = excluded.enabled, capacity = excluded.capacity`)
      .run(workspaceId, Number(enabled), capacity);
  }

  requireEnabled(workspaceId: WorkspaceId): CollaborationPreferences {
    const preferences = this.preferences(workspaceId);
    if (!preferences.enabled) throw new ManagerCollaborationError("collaboration_disabled", "Enable collaborative tasks in Workspace Settings.");
    return preferences;
  }

  plan(workspaceId: WorkspaceId, id: string): CollaborationPlan | undefined {
    const row = this.database.prepare("SELECT payload FROM manager_collaboration WHERE id = ? AND workspace_id = ?").get(id, workspaceId);
    return row && JSON.parse(String(row.payload)) as CollaborationPlan;
  }

  plans(workspaceId: WorkspaceId, preferred?: string): CollaborationPlan[] {
    return this.database.prepare(`SELECT plan.payload FROM manager_collaboration AS plan
      WHERE plan.workspace_id = ? ORDER BY (plan.id = ?) DESC,
        COALESCE((SELECT max(CASE phase WHEN 'reserved' THEN 2 WHEN 'requested' THEN 1 ELSE 0 END)
          FROM manager_collaboration_attempt WHERE plan_id = plan.id), 0) DESC, plan.rowid DESC LIMIT 20`)
      .all(workspaceId, preferred ?? "").map(({ payload }) => JSON.parse(String(payload)) as CollaborationPlan);
  }

  insert(plan: CollaborationPlan): CollaborationPlan {
    const existing = this.plan(plan.workspaceId, plan.id);
    if (existing) {
      if (existing.inputDigest === plan.inputDigest) return existing;
      throw new ManagerCollaborationError("collaboration_scope", "This submission already has a different collaboration plan.");
    }
    this.database.prepare("INSERT INTO manager_collaboration VALUES (?, ?, ?)").run(plan.id, plan.workspaceId, JSON.stringify(plan));
    return plan;
  }

  attempts(planId: string): CollaborationAttempt[] {
    return (this.database.prepare(`SELECT ${attemptFields} FROM manager_collaboration_attempt
      WHERE plan_id = ? ORDER BY role_id, number DESC`).all(planId) as AttemptRow[]).map(decodeAttempt);
  }

  integrationInputs(plan: Pick<CollaborationPlan, "id" | "workers">): CollaborationAttemptScope["integration"] {
    const attempts = this.attempts(plan.id);
    const inputs = [];
    for (const role of plan.workers) {
      const last = attempts.find(({ roleId }) => roleId === role.id);
      if (last?.phase !== "settled" || !last.handoff) return;
      inputs.push({ requestId: last.requestId, handoff: last.handoff });
    }
    return inputs;
  }

  reservedRequests(workspaceId: WorkspaceId): EventId[] {
    return this.database.prepare(`SELECT attempt.request_id AS requestId FROM manager_collaboration_attempt AS attempt
      JOIN manager_collaboration AS plan ON plan.id = attempt.plan_id WHERE plan.workspace_id = ? AND attempt.phase = 'reserved'`)
      .all(workspaceId).map(({ requestId }) => requestId as EventId);
  }

  releasedAttempts(workspaceId: WorkspaceId): Pick<CollaborationAttempt, "requestId" | "planId" | "roleId">[] {
    const rows = this.database.prepare(`SELECT attempt.request_id AS requestId, attempt.plan_id AS planId, attempt.role_id AS roleId
      FROM manager_collaboration_attempt AS attempt JOIN manager_collaboration AS plan ON plan.id = attempt.plan_id
      WHERE plan.workspace_id = ? AND attempt.phase IN ('failed', 'settled')`).all(workspaceId);
    return rows as Pick<CollaborationAttempt, "requestId" | "planId" | "roleId">[];
  }

  requireAttempt(workspaceId: WorkspaceId, scope: CollaborationAttemptScope, requestId: EventId): CollaborationPlan {
    this.requireEnabled(workspaceId);
    const plan = this.plan(workspaceId, scope.planId);
    const current = this.attempts(scope.planId).find(({ roleId }) => roleId === scope.roleId);
    if (!plan || !current || current.requestId !== requestId || current.number !== scope.number ||
        !["requested", "reserved"].includes(current.phase) ||
        (scope.roleId === plan.coordinator.id && (!scope.integration ||
          JSON.stringify(this.integrationInputs(plan)) !== JSON.stringify(scope.integration)))) {
      throw new ManagerCollaborationError("collaboration_scope", "The reviewed collaboration attempt is no longer current.");
    }
    return plan;
  }

  attempt(requestId: EventId): CollaborationAttempt | undefined {
    const row = this.database.prepare(`SELECT ${attemptFields} FROM manager_collaboration_attempt WHERE request_id = ?`)
      .get(requestId) as AttemptRow | undefined;
    return row && decodeAttempt(row);
  }

  attachAttempt(scope: CollaborationAttemptScope, requestId: EventId): void {
    this.database.prepare("INSERT INTO manager_collaboration_attempt VALUES (?, ?, ?, ?, 'requested', NULL, NULL)")
      .run(requestId, scope.planId, scope.roleId, scope.number);
  }

  requireCapacity(workspaceId: WorkspaceId, additional: number): void {
    const { capacity } = this.requireEnabled(workspaceId);
    const active = this.database.prepare(`SELECT count(*) AS count FROM manager_collaboration_attempt AS attempt
      JOIN manager_collaboration AS plan ON plan.id = attempt.plan_id WHERE plan.workspace_id = ? AND attempt.phase = 'reserved'`)
      .get(workspaceId);
    if (Number(active?.count) + additional > capacity) {
      throw new ManagerCollaborationError("collaboration_capacity", "All collaboration slots are in use. Request a new attempt after a worker settles.");
    }
  }

  reserve(workspaceId: WorkspaceId, requestId: EventId, outsideReservations: number): void {
    this.requireCapacity(workspaceId, outsideReservations + 1);
    if (this.database.prepare("UPDATE manager_collaboration_attempt SET phase = 'reserved' WHERE request_id = ? AND phase = 'requested'")
      .run(requestId).changes !== 1) throw new ManagerCollaborationError("collaboration_scope", "The collaboration attempt is already claimed.");
  }

  settle(requestId: EventId, phase: "failed" | "settled", detail: string, handoff?: CollaborationHandoff): void {
    this.database.prepare(`UPDATE manager_collaboration_attempt SET phase = ?, detail = ?, handoff = ?
      WHERE request_id = ? AND phase = 'reserved'`).run(phase, detail, handoff ? JSON.stringify(handoff) : null, requestId);
  }

  retainReservation(requestId: EventId, detail: string): void {
    this.database.prepare(`UPDATE manager_collaboration_attempt SET detail = ?
      WHERE request_id = ? AND phase = 'reserved' AND detail IS NOT ?`).run(detail, requestId, detail);
  }

  entries(planId: string): CollaborationEntry[] {
    return this.database.prepare("SELECT payload FROM manager_collaboration_entry WHERE plan_id = ? ORDER BY sequence DESC LIMIT 40")
      .all(planId).map(({ payload }) => JSON.parse(String(payload)) as CollaborationEntry);
  }

  addEntry(planId: string, entry: CollaborationEntry): void {
    this.database.prepare("INSERT INTO manager_collaboration_entry (plan_id, payload) VALUES (?, ?)").run(planId, JSON.stringify(entry));
  }
}
