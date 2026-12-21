import type {
  WorkspaceId, WorkspaceMilestone, WorkspaceRecord, WorkspaceStatus,
} from "@praxis/contracts";
import {
  createWorkspaceSchema, workspaceIdSchema, workspaceMilestoneSchema, workspaceRecordSchema, workspaceStatusSchema,
} from "@praxis/contracts";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { initializeWorkspaceRepositories, WorkspaceRepositories, WorkspaceRepositoryConflict } from "./workspace-repositories.js";
import type { RepositoryChoice } from "./models/workspace-repositories.model.js";
import { initializeWorkspaceRelocations, WorkspaceRelocations } from "./workspace-relocations.js";
import { initializeWorkspaceStorage, WorkspaceStorage } from "./workspace-storage.js";
import { WorkspaceHealth } from "./workspace-health.js";

export class WorkspaceRegistryError extends Error {
  constructor(readonly code: "not_found" | "conflict" | "busy", message: string) {
    super(message);
    this.name = "WorkspaceRegistryError";
  }
}

export function initializeWorkspaces(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS workspace_registry (
      sequence INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      root_key TEXT NOT NULL UNIQUE,
      payload TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS workspace_selection (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      workspace_id TEXT NOT NULL REFERENCES workspace_registry(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS workspace_selection_revision (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      revision TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS workspace_preparation (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      token TEXT NOT NULL,
      owner_pid INTEGER NOT NULL CHECK (owner_pid > 0),
      root_key TEXT NOT NULL
    ) STRICT;
  `);
  initializeWorkspaceRepositories(database);
  initializeWorkspaceRelocations(database);
  initializeWorkspaceStorage(database);
}

function rootKey(root: string): string {
  return process.platform === "win32" ? root.toLowerCase() : root;
}

function contains(parent: string, path: string): boolean {
  const offset = relative(parent, path);
  return !isAbsolute(offset) && offset !== ".." && !offset.startsWith(".." + sep);
}

function decode(row: { payload: string }): WorkspaceRecord {
  return workspaceRecordSchema.parse(JSON.parse(row.payload));
}

function ownerExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export class WorkspaceRegistry {
  private readonly repositories: WorkspaceRepositories;
  readonly relocations: WorkspaceRelocations;
  readonly storage: WorkspaceStorage;
  readonly health: WorkspaceHealth;

  constructor(
    private readonly database: DatabaseSync,
    private readonly transaction: <T>(write: () => T) => T,
  ) {
    this.repositories = new WorkspaceRepositories(database);
    this.relocations = new WorkspaceRelocations(database, transaction, (id) => this.requireSelected(id));
    this.storage = new WorkspaceStorage(database, transaction, (id) => this.requireSelected(id));
    this.health = new WorkspaceHealth(database, transaction, (id) => this.requireSelected(id));
  }

  enrollmentPending(): boolean { return this.repositories.enrollmentPending(); }

  requireSelected(id: WorkspaceId): WorkspaceRecord {
    const record = this.get(id);
    if (this.snapshot().selected?.id !== id) {
      throw new WorkspaceRegistryError("conflict", "Select this workspace before managing its repositories.");
    }
    return record;
  }

  repositoriesFor(id: WorkspaceId) {
    this.requireSelected(id);
    return this.repositories.snapshot(id);
  }

  registeredCheckout(id: WorkspaceId, repositoryId: string, checkoutId: string) {
    this.requireSelected(id);
    return this.database.prepare(`
      SELECT c.id, c.repository_id AS repositoryId, r.name, r.alias, c.path,
        c.repository_anchor AS repositoryAnchor, c.checkout_anchor AS checkoutAnchor,
        c.checkout_root_anchor AS checkoutRootAnchor
      FROM workspace_checkout AS c
      JOIN workspace_repository AS r ON r.workspace_id = c.workspace_id AND r.id = c.repository_id
      JOIN workspace_selection AS s ON s.singleton = 1 AND s.workspace_id = c.workspace_id
      WHERE c.workspace_id = ? AND c.repository_id = ? AND c.id = ?
    `).get(id, repositoryId, checkoutId) as {
      id: string;
      repositoryId: string;
      name: string;
      alias: string;
      path: string;
      repositoryAnchor: string | null;
      checkoutAnchor: string | null;
      checkoutRootAnchor: string;
    } | undefined;
  }

  knownRepository(id: WorkspaceId, candidate: Omit<RepositoryChoice, "alias">) {
    return this.repositories.lookup(id, candidate).repository;
  }

  registerRepositories(id: WorkspaceId, entries: RepositoryChoice[]): void {
    this.transaction(() => {
      const record = this.requireSelected(id);
      if (!["waiting", "ready"].includes(record.onboarding.discovery)) {
        throw new WorkspaceRegistryError("conflict", "Resume repository discovery before registering checkouts.");
      }
      try { this.repositories.register(id, entries); }
      catch (error) {
        if (error instanceof WorkspaceRepositoryConflict) throw new WorkspaceRegistryError("conflict", error.message);
        throw error;
      }
      this.writeMilestone(record, "discovery", "ready");
      if (record.mode === "new") this.repositories.finishEnrollment();
    });
  }

  snapshot(): { records: WorkspaceRecord[]; selected: WorkspaceRecord | null } {
    // One statement observes the list and selection from the same SQLite snapshot.
    const rows = this.database.prepare(`
      SELECT payload, id = workspace_id AS selected
      FROM workspace_registry LEFT JOIN workspace_selection ON singleton = 1
      ORDER BY sequence
    `).all() as { payload: string; selected: 0 | 1 | null }[];
    const records = rows.map(decode);
    return { records, selected: records[rows.findIndex(({ selected }) => selected === 1)] ?? null };
  }

  beginPreparation(value: unknown): string {
    const requested = createWorkspaceSchema.parse(value);
    return this.transaction(() => {
      this.checkPlacement(requested);
      const prior = this.preparation();
      // Hold a durable reservation across filesystem awaits, without holding a SQLite write lock.
      if (prior && !ownerExited(prior.owner_pid)) {
        throw new WorkspaceRegistryError("busy", "Another workspace is being prepared. Retry when it finishes.");
      }
      const token = randomUUID();
      this.database.prepare(`
        INSERT INTO workspace_preparation (singleton, token, owner_pid, root_key) VALUES (1, ?, ?, ?)
        ON CONFLICT (singleton) DO UPDATE SET
          token = excluded.token, owner_pid = excluded.owner_pid, root_key = excluded.root_key
      `).run(token, process.pid, rootKey(requested.root));
      return token;
    });
  }

  register(token: string, value: unknown): WorkspaceId {
    const record = workspaceRecordSchema.parse(value);
    return this.transaction(() => {
      const claim = this.preparation();
      if (claim?.token !== token || claim.owner_pid !== process.pid || claim.root_key !== rootKey(record.root)) {
        throw new WorkspaceRegistryError("conflict", "The workspace preparation changed. Start this registration again.");
      }
      const sameRoot = this.checkPlacement(record);
      if (!sameRoot) {
        this.database.prepare("INSERT INTO workspace_registry (id, root_key, payload) VALUES (?, ?, ?)")
          .run(record.id, rootKey(record.root), JSON.stringify(record));
      }
      const id = sameRoot?.id ?? record.id;
      this.writeSelection(id);
      this.releasePreparation(token);
      return id;
    });
  }

  releasePreparation(token: string): void {
    this.database.prepare("DELETE FROM workspace_preparation WHERE token = ? AND owner_pid = ?").run(token, process.pid);
  }

  private preparation() {
    return this.database.prepare("SELECT token, owner_pid, root_key FROM workspace_preparation WHERE singleton = 1").get() as
      { token: string; owner_pid: number; root_key: string } | undefined;
  }

  private checkPlacement(requested: Pick<WorkspaceRecord, "root" | "name" | "kind">): WorkspaceRecord | undefined {
    const existing = this.snapshot().records;
    const sameRoot = existing.find(({ root }) => rootKey(root) === rootKey(requested.root));
    if (sameRoot && (sameRoot.name !== requested.name || sameRoot.kind !== requested.kind)) {
      throw new WorkspaceRegistryError("conflict", "This folder is already registered to another workspace.");
    }
    if (existing.some(({ root }) =>
      contains(join(root, "praxis"), requested.root) || contains(join(requested.root, "praxis"), root))) {
      throw new WorkspaceRegistryError("conflict", "Choose a root outside another workspace’s managed locations.");
    }
    return sameRoot;
  }

  select(value: unknown): void {
    const id = workspaceIdSchema.parse(value);
    this.transaction(() => {
      this.get(id);
      this.writeSelection(id);
    });
  }

  chooseDiscovery(value: unknown, decision: "defer" | "resume"): void {
    const id = workspaceIdSchema.parse(value);
    this.transaction(() => {
      const record = this.get(id);
      if (this.snapshot().selected?.id !== id) {
        throw new WorkspaceRegistryError("conflict", "Select this workspace before changing its onboarding choices.");
      }
      const status = decision === "defer" ? "skipped" : "waiting";
      if (record.onboarding.discovery === status) return;
      if (record.onboarding.discovery !== (decision === "defer" ? "waiting" : "skipped")) {
        throw new WorkspaceRegistryError("conflict", "Discovery has already advanced. Reload the workspace to see its current state.");
      }
      this.writeMilestone(record, "discovery", status);
      if (decision === "defer" && record.mode === "new") this.repositories.finishEnrollment();
    });
  }

  recordMilestone(id: WorkspaceId, step: WorkspaceMilestone, expected: WorkspaceStatus, status: WorkspaceStatus,
    requireSelection = false): boolean {
    workspaceIdSchema.parse(id);
    workspaceMilestoneSchema.parse(step);
    workspaceStatusSchema.parse(expected);
    workspaceStatusSchema.parse(status);
    return this.transaction(() => {
      const record = requireSelection ? this.requireSelected(id) : this.get(id);
      if (record.onboarding[step] !== expected) return false;
      this.writeMilestone(record, step, status);
      return true;
    });
  }

  private get(id: WorkspaceId): WorkspaceRecord {
    const row = this.database.prepare("SELECT payload FROM workspace_registry WHERE id = ?").get(id) as
      { payload: string } | undefined;
    if (!row) throw new WorkspaceRegistryError("not_found", "This workspace is no longer registered.");
    return decode(row);
  }

  selectionRevision(): string {
    const row = this.database.prepare("SELECT revision FROM workspace_selection_revision WHERE singleton = 1").get();
    return String(row?.revision ?? "initial");
  }

  private writeSelection(id: WorkspaceId): void {
    // All selection writes share this transaction. A switch away and back between
    // Overview reads must still invalidate a guidance draft held by another host.
    const current = this.database.prepare("SELECT workspace_id FROM workspace_selection WHERE singleton = 1").get();
    if (current?.workspace_id === id) return;
    this.database.prepare(`
      INSERT INTO workspace_selection_revision (singleton, revision) VALUES (1, ?)
      ON CONFLICT (singleton) DO UPDATE SET revision = excluded.revision
    `).run(randomUUID());
    this.database.prepare(`
      INSERT INTO workspace_selection (singleton, workspace_id) VALUES (1, ?)
      ON CONFLICT (singleton) DO UPDATE SET workspace_id = excluded.workspace_id
    `).run(id);
  }

  private writeMilestone(record: WorkspaceRecord, step: WorkspaceMilestone, status: WorkspaceStatus): void {
    const updated = { ...record, onboarding: { ...record.onboarding, [step]: status } };
    this.database.prepare("UPDATE workspace_registry SET payload = ? WHERE id = ?")
      .run(JSON.stringify(updated), record.id);
  }
}
