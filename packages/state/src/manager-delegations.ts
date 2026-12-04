import type { DatabaseSync } from "node:sqlite";
import type { EventId, SessionId, TaskId, WorkspaceId } from "@praxis/contracts";
import type { CollaborationAttemptScope } from "./manager-collaborations.js";
import type { ReservationRequest } from "./daily-plan-reservations.js";

export type PreparedWorkerProfile = {
  name: string;
  provider: string;
  model: string;
  identity: string;
  terminalGit?: boolean;
};

export type ManagedWorkflowAdoption = {
  findingKey: string;
  revision: number;
  skill: { skillId: string; version: number; digest: string };
  evidenceDigest: string;
  explicitSelectors: string[];
  explicitCount: number;
  inferredCount: number;
};

export type HeldJiraAdmission = {
  scope: { cloudId: string; site: string; issueId: string; board: string; cardId: string };
  boardIdentity: string;
  held: { workspaceId: string; intakeKey: string; sourceRevision: string };
  updatedAt: string;
  statusId: string;
  statusName: string;
};

export type ManagedDelegation = {
  workspaceId: WorkspaceId;
  taskId: TaskId;
  sessionId: SessionId;
  requestId: EventId;
  inputDigest: string;
  title: string;
  repositoryId: string;
  checkoutId: string;
  base: string;
  revision: string;
  checkoutIdentity: string;
  ownedPaths: string[];
  profile: PreparedWorkerProfile;
  brief: string;
  heldCard?: { board: string; card: string; intakeKey: string; jira?: HeldJiraAdmission };
  dailyPlan?: { previewId: string; hold: Omit<ReservationRequest, "requestId">; allowance: number;
    version?: 2; profileIdentity?: string };
  knowledgeDigest?: string;
  workflow?: ManagedWorkflowAdoption;
  collaboration?: CollaborationAttemptScope;
};

export function initializeManagerDelegations(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS manager_worker_profile (
      workspace_id TEXT PRIMARY KEY,
      profile TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS manager_delegation (
      request_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL UNIQUE,
      workspace_id TEXT NOT NULL,
      payload TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS manager_delegation_workspace ON manager_delegation(workspace_id);
  `);
}

export class ManagerDelegations {
  constructor(private readonly database: DatabaseSync) {}

  profile(workspaceId: WorkspaceId): PreparedWorkerProfile | undefined {
    const row = this.database.prepare("SELECT profile FROM manager_worker_profile WHERE workspace_id = ?").get(workspaceId);
    if (row) return JSON.parse(String(row.profile)) as PreparedWorkerProfile;
  }

  selectProfile(workspaceId: WorkspaceId, profile: PreparedWorkerProfile | undefined): void {
    if (profile) {
      this.database.prepare(`INSERT INTO manager_worker_profile VALUES (?, ?) ON CONFLICT(workspace_id) DO UPDATE SET profile = excluded.profile`)
        .run(workspaceId, JSON.stringify(profile));
    } else {
      this.database.prepare("DELETE FROM manager_worker_profile WHERE workspace_id = ?").run(workspaceId);
    }
  }

  request(requestId: EventId): ManagedDelegation | undefined {
    const row = this.database.prepare("SELECT payload FROM manager_delegation WHERE request_id = ?").get(requestId);
    if (row) return JSON.parse(String(row.payload)) as ManagedDelegation;
  }

  forWorkspace(workspaceId: WorkspaceId, individualOnly = false): ManagedDelegation[] {
    return this.database.prepare(`SELECT payload FROM manager_delegation WHERE workspace_id = ?
      AND (? = 0 OR json_extract(payload, '$.collaboration') IS NULL) ORDER BY rowid DESC LIMIT 30`)
      .all(workspaceId, Number(individualOnly)).map(({ payload }) => JSON.parse(String(payload)) as ManagedDelegation);
  }

  latestHeld(workspaceId: WorkspaceId, board: string, card: string): ManagedDelegation | undefined {
    const row = this.database.prepare(`SELECT payload FROM manager_delegation WHERE workspace_id=?
      AND json_extract(payload,'$.heldCard.board')=? AND json_extract(payload,'$.heldCard.card')=?
      ORDER BY rowid DESC LIMIT 1`).get(workspaceId, board, card);
    if (row) return JSON.parse(String(row.payload)) as ManagedDelegation;
  }

  insert(delegation: ManagedDelegation): void {
    this.database.prepare("INSERT INTO manager_delegation VALUES (?, ?, ?, ?)")
      .run(delegation.requestId, delegation.taskId, delegation.workspaceId, JSON.stringify(delegation));
  }
}
