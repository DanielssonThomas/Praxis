import type { DatabaseSync } from "node:sqlite";
import type { EventId, TaskId, WorkspaceId } from "@praxis/contracts";
import type { PreparedWorkerProfile, ManagedDelegation } from "./models/manager-delegations.model.js";
export type {
  PreparedWorkerProfile,
  ManagedWorkflowAdoption,
  HeldJiraAdmission,
  ManagedDelegation,
} from "./models/manager-delegations.model.js";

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

  individualForTask(workspaceId: WorkspaceId, taskId: TaskId): ManagedDelegation[] {
    const row = this.database.prepare(`SELECT payload FROM manager_delegation
      WHERE task_id=? AND workspace_id=? AND json_extract(payload,'$.collaboration') IS NULL
        AND workspace_id=json_extract(payload,'$.workspaceId') AND task_id=json_extract(payload,'$.taskId')
        AND request_id=json_extract(payload,'$.requestId')`).get(taskId, workspaceId);
    return row ? [JSON.parse(String(row.payload)) as ManagedDelegation] : [];
  }

  forWorkspace(workspaceId: WorkspaceId, individualOnly = false): ManagedDelegation[] {
    return this.database.prepare(`SELECT payload FROM manager_delegation WHERE workspace_id = ?
      AND (? = 0 OR json_extract(payload, '$.collaboration') IS NULL) ORDER BY rowid DESC LIMIT 30`)
      .all(workspaceId, Number(individualOnly)).map(({ payload }) => JSON.parse(String(payload)) as ManagedDelegation);
  }

  // Page by request creation, including the interval before a worker reserves its checkout.
  // A row identifies a candidate only. The reader must still verify the approval and scope.
  discoveryPage(workspaceId: WorkspaceId, offset: number, limit: number): EventId[] {
    return this.database.prepare(`SELECT request_id FROM manager_delegation
      WHERE workspace_id = ? AND workspace_id = json_extract(payload,'$.workspaceId')
        AND request_id = json_extract(payload,'$.requestId') AND task_id = json_extract(payload,'$.taskId')
      ORDER BY rowid DESC LIMIT ? OFFSET ?`).all(workspaceId, limit, offset)
      .map(({ request_id }) => String(request_id) as EventId);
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
